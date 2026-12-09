// __tests__/lib/request-fulfilment.test.ts
//
// beta.009: a request closes once its issue is in the library, whichever way the file got there. The
// Smart Matcher asks for the series it just matched; the Series Monitor asks for every parked request
// before it re-searches any of them.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { notifierSendAlert } from '../helpers/setup-global';
import { prisma } from '@/lib/db';
import { requestKind, closeRequestsFulfilledBySeries, closeFulfilledParkedRequests, markRequestsCompleted, pickableRequests } from '@/lib/request-fulfilment';
import { dropQueuedSearches } from '@/lib/request-search-jobs';

type Row = Record<string, unknown>;

// An in-memory library the mocked Prisma answers from, honouring each query's `where` (OR / AND,
// in / notIn / not, nested relation filters) - so a status, a provider or an id the module doesn't
// ask for is never returned, and dropping one from its query fails these tests.
const db = vi.hoisted(() => ({
    requests: [] as Record<string, unknown>[],
    series: [] as Record<string, unknown>[],
    attachedVolumes: [] as Record<string, unknown>[],
    issues: [] as Record<string, unknown>[],
    coverage: new Map<string, string[]>(),
}));

function matches(row: unknown, where: Row | undefined): boolean {
    if (!where) return true;
    if (!row || typeof row !== 'object') return false;
    const have = row as Row;
    return Object.entries(where).every(([key, want]) => {
        if (key === 'OR') return (want as Row[]).some(w => matches(have, w));
        if (key === 'AND') return (want as Row[]).every(w => matches(have, w));
        if (key === 'NOT') return !matches(have, want as Row);
        const value = have[key];
        if (want && typeof want === 'object' && !Array.isArray(want) && !(want instanceof Date)) {
            const w = want as Row;
            if ('in' in w || 'notIn' in w || 'not' in w) {
                if ('in' in w && !(w.in as unknown[]).includes(value)) return false;
                if ('notIn' in w && (w.notIn as unknown[]).includes(value)) return false;
                if ('not' in w && (w.not === null ? value == null : value === w.not)) return false;
                return true;
            }
            return matches(value, w);
        }
        return value === want;
    });
}

vi.mock('@/lib/db', () => ({
    prisma: {
        request: {
            findMany: vi.fn(async ({ where }: { where?: Row }) => db.requests.filter(r => matches(r, where))),
            updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
                const hit = db.requests.filter(r => matches(r, where));
                for (const r of hit) Object.assign(r, data);
                return { count: hit.length };
            }),
        },
        series: {
            findMany: vi.fn(async ({ where }: { where?: Row }) => db.series.filter(s => matches(s, where))),
            findUnique: vi.fn(async ({ where }: { where: { id?: string; metadataSource_metadataId?: { metadataSource: string; metadataId: string } } }) => {
                const key = where.metadataSource_metadataId;
                const s = db.series.find(x => key ? x.metadataSource === key.metadataSource && x.metadataId === key.metadataId : x.id === where.id);
                return s ? { ...s, attachedVolumes: db.attachedVolumes.filter(a => a.seriesId === s.id) } : null;
            }),
        },
        attachedVolume: {
            findMany: vi.fn(async ({ where }: { where?: Row }) =>
                db.attachedVolumes.filter(a => matches(a, where)).map(a => ({ ...a, series: db.series.find(s => s.id === a.seriesId) }))),
        },
        issue: {
            findMany: vi.fn(async ({ where }: { where?: Row }) => db.issues.filter(i => matches(i, where))),
        },
    },
}));

vi.mock('@/lib/coverage-ownership', () => ({
    ownedCoverageBySeries: vi.fn(async () => db.coverage),
}));

// Which searches leave the queue, and how, is the helper's business (admin-requests-route.test.ts
// drives it through Mark completed).
vi.mock('@/lib/request-search-jobs', () => ({ dropQueuedSearches: vi.fn(async () => {}) }));

const nicolas = { userId: 'u_nicolas', user: { username: 'nicolas', email: 'n@example.test' } };
const adam = { userId: 'u_adam', user: { username: 'adam', email: 'a@example.test' } };

const seriesRow = (over: Row = {}): Row => ({
    id: 's_batman', name: 'Batman', publisher: 'DC Comics', year: 2016, isManga: false,
    metadataId: '1234', metadataSource: 'COMICVINE', cvId: null, metronId: null, ...over,
});
const requestRow = (id: string, over: Row = {}): Row => ({
    id, status: 'NOT_FOUND', reviewHeld: false, volumeId: '1234', metadataSource: 'COMICVINE', issueNumber: '37',
    activeDownloadName: 'Batman #37', imageUrl: null, ...nicolas, ...over,
});
const fileRow = (number: string, over: Row = {}): Row => ({
    seriesId: 's_batman', number, isAnnual: false, attachedVolumeId: null, name: null, attachedVolume: null,
    filePath: `/comics/DC Comics/Batman (2016)/Batman #${number.padStart(3, '0')}.cbz`, ...over,
});

const closedIds = () =>
    (vi.mocked(prisma.request.updateMany).mock.calls as unknown as [{ where: { id: { in: string[] } } }][])
        .flatMap(([args]) => args.where.id.in)
        .sort();

beforeEach(() => {
    db.requests = [];
    db.series = [seriesRow()];
    db.attachedVolumes = [];
    db.issues = [];
    db.coverage = new Map();
});

describe('requestKind', () => {
    const batman = { name: 'Batman', isManga: false };

    it('reads a plain request as a single issue', () => {
        expect(requestKind('Batman #37', batman, [])).toBe('issue');
        expect(requestKind('Batman 037 (2016) (Digital) (Zone-Empire)', batman, [])).toBe('issue');
    });

    it('reads a request named for an annual as the annual, unless the series itself is the annual', () => {
        expect(requestKind('Batman Annual #1', batman, [])).toBe('annual');
        expect(requestKind('Batman Annual #1', { name: 'Batman Annual', isManga: false }, [])).toBe('issue');
    });

    it("reads a request named after one of the series' collected books as that book", () => {
        expect(requestKind('Batman: The Court of Owls', batman, ['Batman: The Court of Owls'])).toBe('collected');
    });

    it('reads a Vol. or TPB name as a collected book only where the series has collected books, and never for manga', () => {
        expect(requestKind('Batman Vol. 1 TPB', batman, ['Batman: The Court of Owls'])).toBe('collected');
        expect(requestKind('Batman Vol. 1 TPB', batman, [])).toBe('issue');
        expect(requestKind('Naruto Vol. 3', { name: 'Naruto', isManga: true }, ['Naruto: 3-in-1 Edition'])).toBe('issue');
    });
});

describe('closeRequestsFulfilledBySeries (the Smart Matcher)', () => {
    it('closes a request in every waiting state once its issue is on disk, but never an import still in flight', async () => {
        const open = ['NOT_FOUND', 'AWAITING_RELEASE', 'STALLED', 'UNRELEASED', 'PENDING_APPROVAL', 'MANUAL_DDL', 'PENDING', 'DOWNLOADING', 'NEEDS_REVIEW'];
        db.requests = [...open, 'IMPORTING', 'COMPLETED', 'CANCELLED'].map(status => requestRow(`req_${status}`, { status }));
        db.issues = [fileRow('37')];

        expect(await closeRequestsFulfilledBySeries('s_batman')).toBe(open.length);

        expect(closedIds()).toEqual(open.map(s => `req_${s}`).sort());
        // Un-notified, so the "available" bell fires - the importer closes its requests the same way.
        expect(prisma.request.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: { status: 'COMPLETED', progress: 100, notified: false },
        }));
        expect(db.requests.find(r => r.id === 'req_IMPORTING')?.status).toBe('IMPORTING');
    });

    it('finds the issue by the number the request stored, not by a pack title (#240)', async () => {
        db.requests = [requestRow('req_37', { status: 'NEEDS_REVIEW', activeDownloadName: 'Batman #31-40 (2016)' })];
        db.issues = [fileRow('37')];

        await closeRequestsFulfilledBySeries('s_batman');

        expect(closedIds()).toEqual(['req_37']);
    });

    it('leaves a request open while its issue is not on disk', async () => {
        db.requests = [requestRow('req_38', { issueNumber: '38', activeDownloadName: 'Batman #38' })];
        db.issues = [fileRow('37'), fileRow('38', { filePath: null })];

        expect(await closeRequestsFulfilledBySeries('s_batman')).toBe(0);

        expect(prisma.request.updateMany).not.toHaveBeenCalled();
        expect(notifierSendAlert).not.toHaveBeenCalled();
    });

    it('never closes a request made against the other provider that only shares the id', async () => {
        db.requests = [requestRow('req_metron', { metadataSource: 'METRON' })];
        db.issues = [fileRow('37')];

        await closeRequestsFulfilledBySeries('s_batman');

        expect(prisma.request.updateMany).not.toHaveBeenCalled();
    });

    it("closes a request made against the other provider when the series stores that provider's id", async () => {
        db.series = [seriesRow({ metronId: 987 })];
        db.requests = [requestRow('req_metron', { metadataSource: 'METRON', volumeId: '987' })];
        db.issues = [fileRow('37')];

        await closeRequestsFulfilledBySeries('s_batman');

        expect(closedIds()).toEqual(['req_metron']);
    });

    it("closes an older request that names the series by its local id", async () => {
        db.requests = [requestRow('req_local', { volumeId: 's_batman' })];
        db.issues = [fileRow('37')];

        await closeRequestsFulfilledBySeries('s_batman');

        expect(closedIds()).toEqual(['req_local']);
    });

    it("never closes an annual's request on the run's issue of the same number", async () => {
        db.requests = [
            requestRow('req_annual', { issueNumber: '1', activeDownloadName: 'Batman Annual #1' }),
            requestRow('req_run', { issueNumber: '1', activeDownloadName: 'Batman #1' }),
        ];
        db.issues = [fileRow('1')];

        await closeRequestsFulfilledBySeries('s_batman');

        expect(closedIds()).toEqual(['req_run']);
    });

    it("never closes the run's request on an annual of the same number", async () => {
        db.requests = [
            requestRow('req_annual', { issueNumber: '1', activeDownloadName: 'Batman Annual #1' }),
            requestRow('req_run', { issueNumber: '1', activeDownloadName: 'Batman #1' }),
        ];
        db.issues = [fileRow('1', { isAnnual: true, filePath: '/comics/DC Comics/Batman (2016)/Batman Annual #001.cbz' })];

        await closeRequestsFulfilledBySeries('s_batman');

        expect(closedIds()).toEqual(['req_annual']);
    });

    it("never closes the run's request on a collected book that shares its number", async () => {
        const court = { kind: 'COLLECTED', name: 'Batman (2011) TPBs' };
        db.requests = [requestRow('req_run', { issueNumber: '1', activeDownloadName: 'Batman #1' })];
        db.issues = [fileRow('1', { attachedVolumeId: 'av_tpb', attachedVolume: court, name: 'Batman: The Court of Owls' })];

        await closeRequestsFulfilledBySeries('s_batman');

        expect(prisma.request.updateMany).not.toHaveBeenCalled();
    });

    it("never closes a collected book's request on the single issue that shares its number", async () => {
        const court = { kind: 'COLLECTED', name: 'Batman (2011) TPBs' };
        db.requests = [requestRow('req_trade', { issueNumber: '1', activeDownloadName: 'Batman: The Court of Owls' })];
        db.issues = [
            fileRow('1'),
            fileRow('1', { attachedVolumeId: 'av_tpb', attachedVolume: court, name: 'Batman: The Court of Owls', filePath: null }),
        ];

        await closeRequestsFulfilledBySeries('s_batman');

        expect(prisma.request.updateMany).not.toHaveBeenCalled();
    });

    it('counts an issue reprinted in a collected edition you own as in the library', async () => {
        db.requests = [requestRow('req_37')];
        db.coverage = new Map([['s_batman', ['36', '37', '38']]]);

        await closeRequestsFulfilledBySeries('s_batman');

        expect(closedIds()).toEqual(['req_37']);
    });

    it("closes a request made for one of the series' attached volumes once that volume's issue is on disk", async () => {
        db.attachedVolumes = [{ id: 'av_annual', seriesId: 's_batman', metadataSource: 'COMICVINE', volumeId: '5555', kind: 'ANNUAL', name: 'Batman Annual' }];
        db.requests = [requestRow('req_annual', { volumeId: '5555', issueNumber: '1', activeDownloadName: 'Batman Annual #1' })];
        db.issues = [fileRow('1', { isAnnual: true, attachedVolumeId: 'av_annual', attachedVolume: { kind: 'ANNUAL', name: 'Batman Annual' } })];

        await closeRequestsFulfilledBySeries('s_batman');

        expect(closedIds()).toEqual(['req_annual']);
        expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman Annual #1' }));
    });

    // #255: a Special is requested against the parent's volume, under its own name (request-name.ts).
    describe('a Special', () => {
        const arkM = { id: 'av_sp', seriesId: 's_batman', metadataSource: 'COMICVINE', volumeId: '169970', kind: 'SPECIAL', name: 'Batman: Ark-M' };
        const lane = { kind: 'SPECIAL', name: 'Batman: Ark-M' };

        it("closes the Special's request once the Special's own #1 is on disk", async () => {
            db.attachedVolumes = [arkM];
            // The release name the download wrote over the request's name.
            db.requests = [requestRow('req_sp', { issueNumber: '1', activeDownloadName: 'Batman: Ark-M Special #1 (2026)' })];
            db.issues = [fileRow('1', { attachedVolumeId: 'av_sp', attachedVolume: lane, filePath: '/comics/DC Comics/Batman (2016)/Batman Ark-M #001 (2026).cbz' })];

            await closeRequestsFulfilledBySeries('s_batman');

            expect(closedIds()).toEqual(['req_sp']);
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman: Ark-M #1' }));
        });

        it("never closes the Special's request on the run's #1", async () => {
            db.attachedVolumes = [arkM];
            db.requests = [requestRow('req_sp', { issueNumber: '1', activeDownloadName: 'Batman: Ark-M #1' })];
            db.issues = [fileRow('1'), fileRow('1', { attachedVolumeId: 'av_sp', attachedVolume: lane, filePath: null })];

            await closeRequestsFulfilledBySeries('s_batman');

            expect(prisma.request.updateMany).not.toHaveBeenCalled();
        });

        it("never closes the run's request on the Special's #1", async () => {
            db.attachedVolumes = [arkM];
            db.requests = [requestRow('req_run', { issueNumber: '1', activeDownloadName: 'Batman #1' })];
            db.issues = [fileRow('1', { attachedVolumeId: 'av_sp', attachedVolume: lane })];

            await closeRequestsFulfilledBySeries('s_batman');

            expect(prisma.request.updateMany).not.toHaveBeenCalled();
        });
    });

    // 15D: a request that says its lane is read by it, not guessed from its name - a name a download
    // overwrites with the release's title. Before, an annual volume's, a trade's and a Special's
    // request filed under the series' volume were read by their name alone.
    describe('the lane a request is for (15D)', () => {
        const annualVolume = (id: string, name: string) => ({ id, seriesId: 's_batman', metadataSource: 'COMICVINE', volumeId: `cv_${id}`, kind: 'ANNUAL', name });
        const owls = { id: 'av_owls', seriesId: 's_batman', metadataSource: 'COMICVINE', volumeId: 'cv_owls', kind: 'COLLECTED', name: 'Batman: The Court of Owls' };
        const arkM = { id: 'av_sp', seriesId: 's_batman', metadataSource: 'COMICVINE', volumeId: '169970', kind: 'SPECIAL', name: 'Batman: Ark-M' };
        const inLane = (volume: Row) => ({ attachedVolumeId: volume.id, attachedVolume: { kind: volume.kind, name: volume.name } });

        it("closes an annual volume's request on its own volume's issue, named after it - never on the run's #1 or another annual volume's", async () => {
            const a95 = annualVolume('av_95', "Batman '95");
            const a96 = annualVolume('av_96', "Batman '96");
            db.attachedVolumes = [a95, a96];
            db.requests = [
                requestRow('req_96', { issueNumber: '1', activeDownloadName: "Batman '96 001 (1996) (digital)", isAnnual: true, attachedVolumeId: 'av_96' }),
                requestRow('req_95', { issueNumber: '1', activeDownloadName: 'Batman Annual #1', isAnnual: true, attachedVolumeId: 'av_95', ...adam }),
            ];
            db.issues = [fileRow('1'), fileRow('1', { isAnnual: true, ...inLane(a96) }), fileRow('1', { isAnnual: true, ...inLane(a95), filePath: null })];

            await closeRequestsFulfilledBySeries('s_batman');

            expect(closedIds()).toEqual(['req_96']);
            expect(notifierSendAlert).toHaveBeenCalledTimes(1);
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: "Batman '96 Annual #1" }));
            expect(prisma.request.findMany).toHaveBeenCalledWith(expect.objectContaining({
                select: expect.objectContaining({ isAnnual: true, attachedVolumeId: true }),
            }));
        });

        it('closes an annual asked for before it had a volume on any annual of its number', async () => {
            db.requests = [requestRow('req_annual', { issueNumber: '1', activeDownloadName: 'Batman 001 (2016)', isAnnual: true, attachedVolumeId: null })];
            db.issues = [fileRow('1', { isAnnual: true, filePath: '/comics/DC Comics/Batman (2016)/Batman Annual #001.cbz' })];

            await closeRequestsFulfilledBySeries('s_batman');

            expect(closedIds()).toEqual(['req_annual']);
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman Annual #1' }));
        });

        it("closes a trade's request once its own book is on disk, named after the edition - never on the run's #1", async () => {
            db.attachedVolumes = [owls];
            db.requests = [requestRow('req_trade', { issueNumber: '1', activeDownloadName: 'Batman: The Court of Owls', isAnnual: false, attachedVolumeId: 'av_owls' })];
            db.issues = [fileRow('1'), fileRow('1', { ...inLane(owls), name: 'Batman: The Court of Owls', filePath: null })];

            await closeRequestsFulfilledBySeries('s_batman');
            expect(prisma.request.updateMany).not.toHaveBeenCalled();

            db.issues = [fileRow('1', { filePath: null }), fileRow('1', { ...inLane(owls), name: 'Batman: The Court of Owls' })];
            await closeRequestsFulfilledBySeries('s_batman');

            expect(closedIds()).toEqual(['req_trade']);
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman: The Court of Owls #1' }));
        });

        it("closes a Special's request by its lane though its name (a release's title by now) doesn't name it, and never on the run's #1", async () => {
            db.attachedVolumes = [arkM];
            db.requests = [requestRow('req_sp', { issueNumber: '1', activeDownloadName: 'Batman 001 (2026) (Digital)', isAnnual: false, attachedVolumeId: 'av_sp' })];
            db.issues = [fileRow('1'), fileRow('1', { ...inLane(arkM), filePath: null })];

            await closeRequestsFulfilledBySeries('s_batman');
            expect(prisma.request.updateMany).not.toHaveBeenCalled();

            db.issues = [fileRow('1', { filePath: null }), fileRow('1', inLane(arkM))];
            await closeRequestsFulfilledBySeries('s_batman');

            expect(closedIds()).toEqual(['req_sp']);
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman: Ark-M #1' }));
        });

        it("closes the run's request on the run's issue though its name reads like a trade's", async () => {
            db.attachedVolumes = [owls];
            db.requests = [requestRow('req_run', { issueNumber: '1', activeDownloadName: 'Batman Vol. 3 #1 (2016)', isAnnual: false, attachedVolumeId: null })];
            db.issues = [fileRow('1'), fileRow('1', { ...inLane(owls), name: 'Batman: The Court of Owls', filePath: null })];

            await closeRequestsFulfilledBySeries('s_batman');

            expect(closedIds()).toEqual(['req_run']);
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman #1' }));
        });

        it("leaves a request with no lane named after a trade to a person, though the trade's book is on disk", async () => {
            db.attachedVolumes = [owls];
            db.requests = [requestRow('req_trade', { issueNumber: '1', activeDownloadName: 'Batman: The Court of Owls' })];
            db.issues = [fileRow('1', { ...inLane(owls), name: 'Batman: The Court of Owls' })];

            await closeRequestsFulfilledBySeries('s_batman');

            expect(prisma.request.updateMany).not.toHaveBeenCalled();
        });

        it('names an annual volume with no name of its own after the series', async () => {
            db.attachedVolumes = [{ ...annualVolume('av_x', ''), name: null }, annualVolume('av_y', '   ')];
            db.requests = [
                requestRow('req_x', { issueNumber: '1', activeDownloadName: 'Batman 001 (1995) (digital)', isAnnual: true, attachedVolumeId: 'av_x' }),
                requestRow('req_y', { issueNumber: '2', activeDownloadName: 'Batman 002 (1996) (digital)', isAnnual: true, attachedVolumeId: 'av_y', ...adam }),
            ];
            db.issues = [
                fileRow('1', { isAnnual: true, attachedVolumeId: 'av_x', attachedVolume: { kind: 'ANNUAL', name: null } }),
                fileRow('2', { isAnnual: true, attachedVolumeId: 'av_y', attachedVolume: { kind: 'ANNUAL', name: '   ' } }),
            ];

            await closeRequestsFulfilledBySeries('s_batman');

            expect(closedIds()).toEqual(['req_x', 'req_y']);
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman Annual #1' }));
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman Annual #2' }));
        });

        it("counts an owned collected edition's reprint for the run's request only", async () => {
            db.attachedVolumes = [annualVolume('av_96', "Batman '96")];
            db.requests = [
                requestRow('req_run', { issueNumber: '37', isAnnual: false, attachedVolumeId: null }),
                requestRow('req_96', { issueNumber: '37', activeDownloadName: "Batman '96 037 (1996) (digital)", isAnnual: true, attachedVolumeId: 'av_96' }),
            ];
            db.coverage = new Map([['s_batman', ['37']]]);

            await closeRequestsFulfilledBySeries('s_batman');

            expect(closedIds()).toEqual(['req_run']);
        });
    });

    it("never closes a request for an attached volume on the run's issue of the same number", async () => {
        db.attachedVolumes = [{ id: 'av_annual', seriesId: 's_batman', metadataSource: 'COMICVINE', volumeId: '5555', kind: 'ANNUAL', name: 'Batman Annual' }];
        db.requests = [requestRow('req_annual', { volumeId: '5555', issueNumber: '1', activeDownloadName: 'Batman Annual #1' })];
        db.issues = [fileRow('1')];

        await closeRequestsFulfilledBySeries('s_batman');

        expect(prisma.request.updateMany).not.toHaveBeenCalled();
    });

    it('leaves a request that moved on after it was read as it is', async () => {
        // Read as NOT_FOUND; cancelled by its requester before the close is written.
        db.requests = [requestRow('req_37', { status: 'CANCELLED' })];
        vi.mocked(prisma.request.findMany).mockResolvedValueOnce([requestRow('req_37')] as never);
        db.issues = [fileRow('37')];

        await closeRequestsFulfilledBySeries('s_batman');

        expect(db.requests[0].status).toBe('CANCELLED');
    });

    it('does nothing for a series that is gone', async () => {
        expect(await closeRequestsFulfilledBySeries('s_missing')).toBe(0);
        expect(prisma.request.findMany).not.toHaveBeenCalled();
    });

    // A request the match completes used to ring only the in-app bell: Discord, email, Pushover,
    // Telegram and Apprise heard nothing, while the importer alerts for every request it completes.
    describe('the "available" alert', () => {
        const onDisk = (...numbers: string[]) => { db.issues = numbers.map(n => fileRow(n)); };

        it('tells the requester their issue is in the library', async () => {
            db.requests = [requestRow('req_37', { status: 'DOWNLOADING', activeDownloadName: 'Batman #31-40 (2016)', imageUrl: 'http://cover/37.jpg' })];
            onDisk('37');

            await closeRequestsFulfilledBySeries('s_batman');

            expect(notifierSendAlert).toHaveBeenCalledTimes(1);
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({
                title: 'Batman #37',
                user: 'nicolas',
                email: 'n@example.test',
                imageUrl: 'http://cover/37.jpg',
                publisher: 'DC Comics',
                year: '2016',
                description: 'Matched in the Smart Matcher - #37 is in your library and ready to read.',
            }));
        });

        it('sends one alert for several issues of the same requester, listing them', async () => {
            db.requests = [
                requestRow('req_38', { status: 'PENDING', issueNumber: '38', activeDownloadName: 'Batman #38' }),
                requestRow('req_36', { status: 'NEEDS_REVIEW', issueNumber: '36', activeDownloadName: 'Batman #31-40 (2016)' }),
                requestRow('req_37', { status: 'MANUAL_DDL' }),
            ];
            onDisk('36', '37', '38');

            await closeRequestsFulfilledBySeries('s_batman');

            expect(notifierSendAlert).toHaveBeenCalledTimes(1);
            const [, payload] = notifierSendAlert.mock.calls[0] as [string, { title: string; description: string; email: string }];
            expect(payload.title).toBe('Batman - 3 Issues Available!');
            expect(payload.description).toBe('Matched in the Smart Matcher - #36, #37, #38 are in your library and ready to read.');
            expect(payload.email).toBe('n@example.test');
        });

        it('tells each requester about their own issues', async () => {
            db.requests = [
                requestRow('req_37', { status: 'DOWNLOADING' }),
                requestRow('req_38', { status: 'PENDING', issueNumber: '38', activeDownloadName: 'Batman #38', ...adam }),
            ];
            onDisk('37', '38');

            await closeRequestsFulfilledBySeries('s_batman');

            expect(notifierSendAlert).toHaveBeenCalledTimes(2);
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman #37', user: 'nicolas', email: 'n@example.test' }));
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman #38', user: 'adam', email: 'a@example.test' }));
        });

        it("never fails the close when an alert can't be sent", async () => {
            notifierSendAlert.mockRejectedValueOnce(new Error('Discord webhook 500'));
            db.requests = [requestRow('req_37', { status: 'DOWNLOADING' })];
            onDisk('37');

            expect(await closeRequestsFulfilledBySeries('s_batman')).toBe(1);
            await new Promise(r => setTimeout(r, 0)); // let the detached rejection reach its catch
            expect(closedIds()).toEqual(['req_37']);
        });
    });
});

describe('closeFulfilledParkedRequests (the Series Monitor)', () => {
    it('closes parked, unreleased and unapproved requests whose issue is in the library, leaving searches and downloads in flight alone', async () => {
        db.requests = ['NOT_FOUND', 'AWAITING_RELEASE', 'MANUAL_DDL', 'STALLED', 'NEEDS_REVIEW', 'UNRELEASED', 'PENDING_APPROVAL', 'PENDING', 'DOWNLOADING', 'IMPORTING']
            .map(status => requestRow(`req_${status}`, { status }));
        db.issues = [fileRow('37')];

        expect(await closeFulfilledParkedRequests()).toBe(7);

        expect(closedIds()).toEqual(['req_AWAITING_RELEASE', 'req_MANUAL_DDL', 'req_NEEDS_REVIEW', 'req_NOT_FOUND', 'req_PENDING_APPROVAL', 'req_STALLED', 'req_UNRELEASED']);
    });

    it('never closes a request made against the other provider that only shares the id', async () => {
        db.requests = [requestRow('req_metron', { metadataSource: 'METRON' })];
        db.issues = [fileRow('37')];

        expect(await closeFulfilledParkedRequests()).toBe(0);
    });

    // beta.023: a review held for a person (the import kept two files) has its issue in the library by
    // design; a match is a person's act and closes it.
    it('leaves a held review alone, which a match still closes', async () => {
        db.requests = [requestRow('req_held', { status: 'NEEDS_REVIEW', reviewHeld: true })];
        db.issues = [fileRow('37')];

        expect(await closeFulfilledParkedRequests()).toBe(0);
        expect(db.requests[0].status).toBe('NEEDS_REVIEW');

        expect(await closeRequestsFulfilledBySeries('s_batman')).toBe(1);
        expect(closedIds()).toEqual(['req_held']);
    });

    it('leaves a request with no series id alone (the Smart Matcher will offer those)', async () => {
        db.series = [seriesRow({ id: '0' })];
        db.requests = [requestRow('req_title', { volumeId: '0' })];
        db.issues = [fileRow('37', { seriesId: '0' })];

        expect(await closeFulfilledParkedRequests()).toBe(0);
    });

    it('sends each requester one alert for the run, naming every issue', async () => {
        db.series = [seriesRow(), seriesRow({ id: 's_saga', name: 'Saga', publisher: 'Image', year: 2012, metadataId: '4321' })];
        db.requests = [
            requestRow('req_37'),
            requestRow('req_61', { volumeId: '4321', issueNumber: '61', activeDownloadName: 'Saga #61' }),
            requestRow('req_38', { issueNumber: '38', activeDownloadName: 'Batman #38', ...adam }),
        ];
        db.issues = [fileRow('37'), fileRow('38'), fileRow('61', { seriesId: 's_saga' })];

        await closeFulfilledParkedRequests();

        expect(notifierSendAlert).toHaveBeenCalledTimes(2);
        expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({
            user: 'nicolas',
            title: '2 Requested Issues Available!',
            description: 'Batman #37, Saga #61 are in your library and ready to read.',
        }));
        expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({
            user: 'adam',
            title: 'Batman #38',
            description: '#38 is in your library and ready to read.',
        }));
    });
});

// beta.010: what the rule can't tie to a series (a MyAnimeList import, a request against the other
// provider, a trade) an admin closes from Request Management - and the requester hears about it,
// which deleting the request never told them.
describe('markRequestsCompleted (Request Management)', () => {
    const asked = (...statuses: string[]) => statuses.map(status => requestRow(`req_${status}`, { status }));

    it('closes every open request it is given but a running download or an import, in the admin\'s name', async () => {
        db.requests = asked('NOT_FOUND', 'AWAITING_RELEASE', 'STALLED', 'UNRELEASED', 'PENDING_APPROVAL', 'PENDING', 'MANUAL_DDL', 'NEEDS_REVIEW', 'FAILED', 'ERROR',
            'DOWNLOADING', 'IMPORTING', 'COMPLETED', 'CANCELLED');
        const ids = db.requests.map(r => r.id as string);

        const result = await markRequestsCompleted([...ids, 'req_gone'], { notify: true, by: 'adam' });

        const open = ['NOT_FOUND', 'AWAITING_RELEASE', 'STALLED', 'UNRELEASED', 'PENDING_APPROVAL', 'PENDING', 'MANUAL_DDL', 'NEEDS_REVIEW', 'FAILED', 'ERROR'];
        expect(result.completed.map(r => r.id).sort()).toEqual(open.map(s => `req_${s}`).sort());
        expect(result.skipped.sort()).toEqual(['req_CANCELLED', 'req_COMPLETED', 'req_DOWNLOADING', 'req_IMPORTING', 'req_gone']);
        expect(prisma.request.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: { status: 'COMPLETED', progress: 100, notified: false, statusNote: 'Marked completed by adam' },
        }));
        expect(db.requests.find(r => r.id === 'req_DOWNLOADING')?.status).toBe('DOWNLOADING');
    });

    it("tells each requester once, by the request's own name", async () => {
        db.requests = [
            requestRow('req_naruto', { volumeId: '0', issueNumber: null, activeDownloadName: 'Naruto' }),
            requestRow('req_owls', { issueNumber: '1', activeDownloadName: 'Batman: The Court of Owls', ...adam }),
            requestRow('req_saga', { volumeId: '0', issueNumber: null, activeDownloadName: 'Saga #61' }),
        ];

        await markRequestsCompleted(['req_naruto', 'req_owls', 'req_saga'], { notify: true, by: 'adam' });

        expect(notifierSendAlert).toHaveBeenCalledTimes(2);
        expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({
            user: 'adam',
            title: 'Batman: The Court of Owls',
            description: 'Batman: The Court of Owls is in your library and ready to read.',
        }));
        expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({
            user: 'nicolas',
            title: '2 Requested Issues Available!',
            description: 'Naruto, Saga #61 are in your library and ready to read.',
        }));
    });

    it('closes quietly when the admin says not to tell the requester', async () => {
        db.requests = [requestRow('req_37')];

        await markRequestsCompleted(['req_37'], { notify: false, by: 'adam' });

        // Already told, as far as the bell is concerned.
        expect(db.requests[0]).toMatchObject({ status: 'COMPLETED', notified: true });
        expect(notifierSendAlert).not.toHaveBeenCalled();
    });

    it('leaves a request that moved on after it was read as it is', async () => {
        db.requests = [requestRow('req_37', { status: 'DOWNLOADING' })];
        vi.mocked(prisma.request.findMany).mockResolvedValueOnce([requestRow('req_37')] as never);

        await markRequestsCompleted(['req_37'], { notify: true, by: 'adam' });

        expect(db.requests[0].status).toBe('DOWNLOADING');
    });

    it('does nothing when none of them is open', async () => {
        db.requests = asked('COMPLETED');

        expect(await markRequestsCompleted(['req_COMPLETED'], { notify: true, by: 'adam' })).toEqual({ completed: [], skipped: ['req_COMPLETED'] });
        expect(prisma.request.updateMany).not.toHaveBeenCalled();
    });
});

// 15C: the Smart Matcher's request picker. The rule closes what it can tie to the matched series; the
// admin ticks what it can't - a MyAnimeList import with no series id, a request filed under the other
// provider's volume, a trade - and the match closes those too, in the admin's name. Their word is the
// evidence, as with Mark completed; the requester is told once, whichever way their requests closed.
describe('closeRequestsFulfilledBySeries with the requests the admin picked (15C)', () => {
    const picked = (...ids: string[]) => ({ ids, by: 'adam', metadataSource: 'COMICVINE', volumeId: '1234' });
    const OPEN = ['NOT_FOUND', 'AWAITING_RELEASE', 'STALLED', 'UNRELEASED', 'PENDING_APPROVAL', 'PENDING', 'MANUAL_DDL', 'NEEDS_REVIEW', 'FAILED', 'ERROR'];

    it("closes a picked request the rule can't tie to the series, in the admin's name", async () => {
        db.requests = [requestRow('req_owls', { volumeId: '999', issueNumber: '1', activeDownloadName: 'Batman: The Court of Owls' })];

        expect(await closeRequestsFulfilledBySeries('s_batman', picked('req_owls'))).toBe(1);

        expect(db.requests[0]).toMatchObject({
            status: 'COMPLETED', progress: 100, notified: false, statusNote: 'Matched in the Smart Matcher by adam',
            // Filed under a volume of its own: it keeps it.
            volumeId: '999', metadataSource: 'COMICVINE',
        });
    });

    it('files a picked request with no series id under the volume just matched', async () => {
        db.requests = [
            requestRow('req_naruto', { volumeId: '0', metadataSource: 'METRON', issueNumber: null, activeDownloadName: 'Naruto' }),
            requestRow('req_blank', { volumeId: '', issueNumber: null, activeDownloadName: 'Bleach' }),
        ];

        expect(await closeRequestsFulfilledBySeries('s_batman', picked('req_naruto', 'req_blank'))).toBe(2);

        for (const r of db.requests) {
            expect(r).toMatchObject({ status: 'COMPLETED', progress: 100, notified: false, volumeId: '1234', metadataSource: 'COMICVINE', statusNote: 'Matched in the Smart Matcher by adam' });
        }
    });

    it('closes a picked request in every state still waiting for its issue, never a running download, an import or a closed one', async () => {
        const all = [...OPEN, 'DOWNLOADING', 'IMPORTING', 'IMPORTED', 'COMPLETED', 'CANCELLED'];
        db.requests = all.map(status => requestRow(`req_${status}`, { status, volumeId: '0', issueNumber: null, activeDownloadName: `Title ${status}` }));

        expect(await closeRequestsFulfilledBySeries('s_batman', picked(...all.map(s => `req_${s}`), 'req_gone'))).toBe(OPEN.length);

        for (const status of all) {
            const r = db.requests.find(x => x.id === `req_${status}`)!;
            if (OPEN.includes(status)) expect(r).toMatchObject({ status: 'COMPLETED', volumeId: '1234' });
            else expect(r).toMatchObject({ status, volumeId: '0' });
        }
    });

    it('leaves a picked request that moved on after it was read as it is', async () => {
        db.requests = [requestRow('req_naruto', { status: 'DOWNLOADING', volumeId: '0', issueNumber: null })];
        // The rule's own read finds nothing; the picks' read still sees it waiting.
        vi.mocked(prisma.request.findMany)
            .mockResolvedValueOnce([] as never)
            .mockResolvedValueOnce([requestRow('req_naruto', { volumeId: '0', issueNumber: null })] as never);

        await closeRequestsFulfilledBySeries('s_batman', picked('req_naruto'));

        expect(db.requests[0]).toMatchObject({ status: 'DOWNLOADING', volumeId: '0' });
    });

    it('tells the requester once about a request the rule closed and the admin picked too', async () => {
        db.requests = [requestRow('req_37')];
        db.issues = [fileRow('37')];

        expect(await closeRequestsFulfilledBySeries('s_batman', picked('req_37'))).toBe(1);

        expect(notifierSendAlert).toHaveBeenCalledTimes(1);
        expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman #37' }));
    });

    it("counts a request the rule closed once, even when the picks' read still sees it waiting", async () => {
        db.requests = [requestRow('req_37')];
        db.issues = [fileRow('37')];
        // The rule's own read as usual; the picks' read a moment behind its write.
        vi.mocked(prisma.request.findMany)
            .mockImplementationOnce((async ({ where }: { where?: Row }) => db.requests.filter(r => matches(r, where))) as never)
            .mockResolvedValueOnce([requestRow('req_37')] as never);

        expect(await closeRequestsFulfilledBySeries('s_batman', picked('req_37'))).toBe(1);

        expect(notifierSendAlert).toHaveBeenCalledTimes(1);
        expect(db.requests[0].statusNote).toBeUndefined();
    });

    it('tells each requester once, naming what the rule closed and what the admin picked', async () => {
        db.requests = [
            requestRow('req_37'),
            requestRow('req_naruto', { volumeId: '0', issueNumber: null, activeDownloadName: 'Naruto' }),
            requestRow('req_owls', { volumeId: '999', issueNumber: '1', activeDownloadName: 'Batman: The Court of Owls', ...adam }),
        ];
        db.issues = [fileRow('37')];

        expect(await closeRequestsFulfilledBySeries('s_batman', picked('req_naruto', 'req_owls'))).toBe(3);

        expect(notifierSendAlert).toHaveBeenCalledTimes(2);
        expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({
            user: 'nicolas',
            title: '2 Requested Issues Available!',
            description: 'Matched in the Smart Matcher - Batman #37, Naruto are in your library and ready to read.',
        }));
        expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({
            user: 'adam',
            email: 'a@example.test',
            title: 'Batman: The Court of Owls',
            description: 'Matched in the Smart Matcher - Batman: The Court of Owls is in your library and ready to read.',
            publisher: 'DC Comics',
            year: '2016',
        }));
    });

    // Housekeeping, as Mark completed does: the search worker skips a closed request's search when
    // its job starts (queue.ts), so this only keeps the queue to what is still wanted.
    it("takes the closed picks' queued searches off the queue", async () => {
        db.requests = [
            requestRow('req_naruto', { status: 'PENDING', volumeId: '0', issueNumber: null, activeDownloadName: 'Naruto' }),
            requestRow('req_bleach', { status: 'DOWNLOADING', volumeId: '0', issueNumber: null, activeDownloadName: 'Bleach' }),
        ];

        await closeRequestsFulfilledBySeries('s_batman', picked('req_naruto', 'req_bleach'));

        expect(dropQueuedSearches).toHaveBeenCalledTimes(1);
        expect(vi.mocked(dropQueuedSearches).mock.calls[0][0].map(r => r.id)).toEqual(['req_naruto']);
    });

    it('does nothing for picks that are no longer open', async () => {
        db.requests = [requestRow('req_done', { status: 'COMPLETED', volumeId: '0' })];

        expect(await closeRequestsFulfilledBySeries('s_batman', picked('req_done'))).toBe(0);

        expect(prisma.request.updateMany).not.toHaveBeenCalled();
        expect(notifierSendAlert).not.toHaveBeenCalled();
        expect(dropQueuedSearches).not.toHaveBeenCalled();
    });
});

describe("pickableRequests (the Smart Matcher's request picker, 15C)", () => {
    const VOLUME = { metadataSource: 'COMICVINE', volumeId: '1234' };

    it('lists every request still waiting for its issue, never a running download, an import or a closed one', async () => {
        db.requests = ['NOT_FOUND', 'AWAITING_RELEASE', 'STALLED', 'UNRELEASED', 'PENDING_APPROVAL', 'PENDING', 'MANUAL_DDL', 'NEEDS_REVIEW', 'FAILED', 'ERROR',
            'DOWNLOADING', 'IMPORTING', 'IMPORTED', 'COMPLETED', 'CANCELLED'].map(status => requestRow(`req_${status}`, { status, volumeId: '777' }));

        const rows = await pickableRequests(VOLUME, '37');

        expect(rows.map(r => r.status).sort()).toEqual(['AWAITING_RELEASE', 'ERROR', 'FAILED', 'MANUAL_DDL', 'NEEDS_REVIEW', 'NOT_FOUND', 'PENDING', 'PENDING_APPROVAL', 'STALLED', 'UNRELEASED']);
        expect(rows[0]).toEqual({
            id: rows[0].id, name: 'Batman #37', status: rows[0].status, userName: 'nicolas', issueNumber: '37',
            titleLevel: false, forSeries: false, numberMatches: false,
        });
    });

    it("puts the matched volume's own requests first: made for its id, the other provider's id it stores, or its local id", async () => {
        db.series = [seriesRow({ metronId: 555 })];
        db.attachedVolumes = [{ id: 'att_annual', seriesId: 's_batman', metadataSource: 'COMICVINE', volumeId: '8888', kind: 'ANNUAL' }];
        db.requests = [
            requestRow('req_other', { volumeId: '4321' }),
            requestRow('req_cv', { volumeId: '1234' }),
            requestRow('req_metron', { volumeId: '555', metadataSource: 'METRON' }),
            requestRow('req_shared_id', { volumeId: '1234', metadataSource: 'METRON' }),
            requestRow('req_local', { volumeId: 's_batman' }),
            requestRow('req_annual', { volumeId: '8888', activeDownloadName: 'Batman Annual #1', issueNumber: '1' }),
        ];

        const rows = await pickableRequests(VOLUME, null);

        const forSeries = rows.filter(r => r.forSeries).map(r => r.id).sort();
        expect(forSeries).toEqual(['req_annual', 'req_cv', 'req_local', 'req_metron']);
        expect(rows.slice(0, 4).every(r => r.forSeries)).toBe(true);
        expect(rows.find(r => r.id === 'req_shared_id')?.forSeries).toBe(false);
    });

    it("knows a volume's requests before the volume is in the library", async () => {
        db.series = [];
        db.requests = [requestRow('req_cv', { volumeId: '1234' }), requestRow('req_metron', { volumeId: '1234', metadataSource: 'METRON' })];

        const rows = await pickableRequests(VOLUME, '37');

        expect(rows.find(r => r.id === 'req_cv')).toMatchObject({ forSeries: true, numberMatches: true });
        expect(rows.find(r => r.id === 'req_metron')).toMatchObject({ forSeries: false, numberMatches: false });
    });

    it("marks the volume's requests for the file's number, by the number they stored or their name - never another volume's", async () => {
        db.requests = [
            requestRow('req_37', { issueNumber: '37' }),
            requestRow('req_037_name', { issueNumber: null, activeDownloadName: 'Batman #037' }),
            requestRow('req_38', { issueNumber: '38', activeDownloadName: 'Batman #38' }),
            requestRow('req_elsewhere_37', { volumeId: '4321', issueNumber: '37' }),
        ];

        const rows = await pickableRequests(VOLUME, '37');

        expect(rows.filter(r => r.numberMatches).map(r => r.id).sort()).toEqual(['req_037_name', 'req_37']);
        expect((await pickableRequests(VOLUME, null)).some(r => r.numberMatches)).toBe(false);
    });

    it('marks a request with no series id as title-level, and names a request that has no name', async () => {
        db.requests = [
            requestRow('req_naruto', { volumeId: '0', issueNumber: null, activeDownloadName: 'Naruto' }),
            requestRow('req_unnamed', { volumeId: '', issueNumber: null, activeDownloadName: null, userId: 'u_gone', user: null }),
        ];

        const rows = await pickableRequests(VOLUME, '1');

        expect(rows.find(r => r.id === 'req_naruto')).toMatchObject({ name: 'Naruto', titleLevel: true, forSeries: false, numberMatches: false, issueNumber: null });
        expect(rows.find(r => r.id === 'req_unnamed')).toMatchObject({ name: 'Untitled request', titleLevel: true, userName: 'System' });
    });

    // 15C pre-tick by lane (after 15D gave requests a lane): a request is pre-ticked only for a file
    // that lands in its lane - a run file never pre-ticks Annual #1's request, and an annual file only
    // the requests of the annual lane it will be filed in (the match decides annual-or-run by the file's
    // name, and adopts the same-number annual row; with none, the new row has no annual volume).
    describe('pre-ticks by the lane the file lands in', () => {
        const annualVolumes = () => [
            { id: 'att_96', seriesId: 's_batman', metadataSource: 'COMICVINE', volumeId: '9696', kind: 'ANNUAL' },
            { id: 'att_61', seriesId: 's_batman', metadataSource: 'COMICVINE', volumeId: '6161', kind: 'ANNUAL' },
            { id: 'att_trade', seriesId: 's_batman', metadataSource: 'COMICVINE', volumeId: '7777', kind: 'COLLECTED' },
            { id: 'att_special', seriesId: 's_batman', metadataSource: 'COMICVINE', volumeId: '5555', kind: 'SPECIAL' },
        ];
        const ask = (id: string, over: Row = {}) => requestRow(id, { issueNumber: '1', activeDownloadName: 'Batman #1', ...over });
        const lanes = () => [
            ask('req_run', { isAnnual: false, attachedVolumeId: null }),
            ask('req_no_lane'),
            ask('req_annual', { isAnnual: true, attachedVolumeId: null }),
            ask('req_annual_96', { isAnnual: true, attachedVolumeId: 'att_96' }),
            ask('req_annual_61', { isAnnual: true, attachedVolumeId: 'att_61' }),
            ask('req_trade', { isAnnual: false, attachedVolumeId: 'att_trade' }),
            ask('req_special', { isAnnual: false, attachedVolumeId: 'att_special' }),
            ask('req_run_2', { isAnnual: false, attachedVolumeId: null, issueNumber: '2' }),
        ];
        const ticked = (rows: Awaited<ReturnType<typeof pickableRequests>>) => rows.filter(r => r.numberMatches).map(r => r.id).sort();

        beforeEach(() => {
            db.attachedVolumes = annualVolumes();
            db.requests = lanes();
        });

        it("a run file: the run's request and one with no lane, never an annual's, a trade's or a Special's", async () => {
            db.issues = [fileRow('1'), fileRow('1', { isAnnual: true, attachedVolumeId: 'att_96' })];
            expect(ticked(await pickableRequests(VOLUME, '1', false))).toEqual(['req_no_lane', 'req_run']);
        });

        it("an annual file filed in an annual volume's row: that volume's request, a volume-less annual's and one with no lane", async () => {
            db.issues = [fileRow('1'), fileRow('1', { isAnnual: true, attachedVolumeId: 'att_96' })];
            expect(ticked(await pickableRequests(VOLUME, '1', true))).toEqual(['req_annual', 'req_annual_96', 'req_no_lane']);
        });

        it("an annual file with no annual row of its number: never a request pinned to an annual volume", async () => {
            db.issues = [fileRow('2', { isAnnual: true, attachedVolumeId: 'att_96' })];
            expect(ticked(await pickableRequests(VOLUME, '1', true))).toEqual(['req_annual', 'req_no_lane']);
        });

        it('an annual number two annual volumes hold: both volumes\' requests', async () => {
            db.issues = [fileRow('1', { isAnnual: true, attachedVolumeId: 'att_96' }), fileRow('1', { isAnnual: true, attachedVolumeId: 'att_61' })];
            expect(ticked(await pickableRequests(VOLUME, '1', true))).toEqual(['req_annual', 'req_annual_61', 'req_annual_96', 'req_no_lane']);
        });

        it("a request made for an annual volume's own id, with no lane, is that volume's request", async () => {
            db.requests = [ask('req_from_96', { volumeId: '9696' })];
            db.issues = [fileRow('1'), fileRow('1', { isAnnual: true, attachedVolumeId: 'att_96' })];
            expect(ticked(await pickableRequests(VOLUME, '1', false))).toEqual([]);
            expect(ticked(await pickableRequests(VOLUME, '1', true))).toEqual(['req_from_96']);
        });

        it('a request from before lanes that is named for an annual is read as the annual lane, as the close reads it', async () => {
            db.requests = [ask('req_named_annual', { activeDownloadName: 'Batman Annual #1' }), ask('req_named_run')];
            db.issues = [fileRow('1')];
            expect(ticked(await pickableRequests(VOLUME, '1', false))).toEqual(['req_named_run']);
            expect(ticked(await pickableRequests(VOLUME, '1', true))).toEqual(['req_named_annual', 'req_named_run']);
        });

        it('a series that is itself an annual: its requests are its run, not an annual lane', async () => {
            db.series = [seriesRow({ name: 'Batman Annual' })];
            db.attachedVolumes = [];
            db.requests = [ask('req_annual_series', { activeDownloadName: 'Batman Annual #1' })];
            db.issues = [fileRow('1')];
            expect(ticked(await pickableRequests(VOLUME, '1', false))).toEqual(['req_annual_series']);
        });

        it("a page that doesn't say: by the number alone, as before", async () => {
            db.issues = [fileRow('1'), fileRow('1', { isAnnual: true, attachedVolumeId: 'att_96' })];
            expect(ticked(await pickableRequests(VOLUME, '1'))).toEqual(
                ['req_annual', 'req_annual_61', 'req_annual_96', 'req_no_lane', 'req_run', 'req_special', 'req_trade']);
        });
    });
});
