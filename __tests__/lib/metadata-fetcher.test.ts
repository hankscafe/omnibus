import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { syncSeriesMetadata, isCvRateLimited, guessBookTypeFromCvVolume } from '@/lib/metadata-fetcher';
import path from 'path';

// 1. Hoist our mocks
const mocks = vi.hoisted(() => ({
    seriesFindFirst: vi.fn(),
    seriesUpdate: vi.fn(),
    issueFindFirst: vi.fn(),
    issueFindMany: vi.fn(), // <-- ADDED: Mock for the new deduplication check
    issueCreate: vi.fn(),
    issueUpdate: vi.fn(),
    systemSettingFindUnique: vi.fn(),
    axiosGet: vi.fn(),
    queueAdd: vi.fn(),
    existsSync: vi.fn(),
    writeFile: vi.fn(),
    // Volume-level credits (library-aware recommendations, Beta A) land through one transaction.
    transaction: vi.fn(),
    creditDeleteMany: vi.fn(),
    creditCreateMany: vi.fn(),
    attachedVolumeFindMany: vi.fn()
}));

// 2. Mock Dependencies
vi.mock('@/lib/db', () => ({
    prisma: {
        series: { findFirst: mocks.seriesFindFirst, update: mocks.seriesUpdate },
        // <-- ADDED: findMany wired to our mock
        issue: { findFirst: mocks.issueFindFirst, findMany: mocks.issueFindMany, create: mocks.issueCreate, update: mocks.issueUpdate },
        systemSetting: { findUnique: mocks.systemSettingFindUnique },
        attachedVolume: { findMany: mocks.attachedVolumeFindMany },
        seriesCredit: { deleteMany: mocks.creditDeleteMany, createMany: mocks.creditCreateMany },
        $transaction: mocks.transaction
    }
}));

vi.mock('@/lib/api-client', () => ({
    apiClient: { get: mocks.axiosGet }
}));

vi.mock('@/lib/queue', () => ({
    omnibusQueue: { add: mocks.queueAdd }
}));

vi.mock('fs-extra', () => ({
    default: {
        existsSync: mocks.existsSync,
        mkdirSync: vi.fn(),
        writeFile: mocks.writeFile
    }
}));

// The shared cover-plan helper probes via plain 'fs' — wire it to the same existsSync mock so a
// single switch controls both the fetcher's folder checks and the helper's cover-file probes.
vi.mock('fs', () => ({
    default: { existsSync: mocks.existsSync }
}));

vi.mock('@/lib/utils/system-flags', () => ({ logApiUsage: vi.fn(), markSystemFlag: vi.fn() }));

describe('Metadata Pipeline: ComicVine Sync Engine', () => {
    let originalSetTimeout: typeof setTimeout;

    beforeEach(() => {

        // Bypass all the 3-second API-ban delays in the fetcher to prevent 5000ms test timeouts
        originalSetTimeout = global.setTimeout;
        vi.stubGlobal('setTimeout', (cb: (...args: unknown[]) => void) => originalSetTimeout(cb, 0));

        // Basic default mock for DB
        mocks.seriesFindFirst.mockResolvedValue({ 
            id: 'series_1', 
            metadataId: '4050-123', 
            folderPath: '/comics/Batman', 
            metadataSource: 'COMICVINE',
            year: 2016
        });
        mocks.systemSettingFindUnique.mockResolvedValue({ value: 'mock_api_key' });
        mocks.issueFindFirst.mockResolvedValue(null); // Default: assume no issues exist locally
        mocks.issueFindMany.mockResolvedValue([]);    // <-- ADDED: Default return value for duplicate check
        mocks.attachedVolumeFindMany.mockResolvedValue([]); // no local editions to claim for
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('should successfully sync a series, queue WANTED issues, and trigger EMBED_METADATA', async () => {
        // Mock ComicVine API Volume response
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return {
                    data: {
                        results: {
                            name: 'Batman',
                            start_year: '2016',
                            publisher: { name: 'DC Comics' },
                            image: { medium_url: 'http://cv.com/batman.jpg' }
                        }
                    }
                };
            }
            if (url.includes('/issues/')) {
                return {
                    data: {
                        number_of_total_results: 1,
                        results: [{
                            id: 999,
                            issue_number: '1',
                            name: 'I Am Gotham Part 1',
                            store_date: '2016-06-01'
                        }]
                    }
                };
            }
            // Catch-all mock for downloading the actual cover image buffer
            if (url.includes('batman.jpg')) {
                return { data: Buffer.from('fake_image_data') };
            }
        });

        // Always return true so fs.existsSync passes the folder check
        mocks.existsSync.mockReturnValue(true);

        const result = await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');
        expect(result.success).toBe(true);

        // Assert 1: The series was correctly updated
        expect(mocks.seriesUpdate).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 'series_1' },
            data: expect.objectContaining({
                name: 'Batman',
                publisher: 'DC Comics',
                year: 2016
            })
        }));

        // Assert 2: The missing issue was inserted into the database as WANTED
        expect(mocks.issueCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                seriesId: 'series_1',
                number: '1',
                status: 'WANTED',
                name: 'I Am Gotham Part 1'
            })
        }));

        // Assert 3: It finished by passing the series to the BullMQ XML Embedding queue
        expect(mocks.queueAdd).toHaveBeenCalledWith('EMBED_METADATA', {
            type: 'EMBED_METADATA',
            seriesId: 'series_1'
        }, expect.any(Object));
    });

    it('should fallback to local folder art if ComicVine returns no image', async () => {
        // Mock CV returning NO image
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return { data: { results: { name: 'Local Indie Comic', image: null } } };
            }
            if (url.includes('/issues/')) {
                return { data: { number_of_total_results: 0, results: [] } };
            }
        });

        // Simulate that `cover.jpg` physically exists in the user's folder!
        mocks.existsSync.mockImplementation((pathStr: string) => {
            if (pathStr === '/comics/Indie') return true; 
            if (pathStr === path.join('/comics/Indie', 'cover.jpg')) return true; 
            return false;
        });

        const result = await syncSeriesMetadata('999', '/comics/Indie', 'COMICVINE');
        expect(result.success).toBe(true);

        // Assert: Omnibus intercepted the missing CV image and injected the local API proxy route instead!
        expect(mocks.seriesUpdate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                coverUrl: `/api/library/cover?path=${encodeURIComponent(path.join('/comics/Indie', 'cover.jpg'))}`
            })
        }));
    });

    it("keeps an existing local cover in 'archive' mode instead of downloading provider art (#194 d)", async () => {
        mocks.systemSettingFindUnique.mockImplementation(async ({ where }: any) =>
            where.key === 'cover_source' ? { value: 'archive' } : { value: 'mock_api_key' });
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return { data: { results: { name: 'Batman', start_year: '2016', publisher: { name: 'DC Comics' }, image: { medium_url: 'http://cv.com/batman.jpg' } } } };
            }
            if (url.includes('/issues/')) {
                return { data: { number_of_total_results: 0, results: [] } };
            }
            return { data: Buffer.from('fake_image_data') };
        });
        mocks.existsSync.mockReturnValue(true); // folder + local cover.jpg both "exist"

        const result = await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');
        expect(result.success).toBe(true);

        // The provider image was neither downloaded nor written over the local cover...
        expect(mocks.axiosGet).not.toHaveBeenCalledWith('http://cv.com/batman.jpg', expect.anything());
        expect(mocks.writeFile).not.toHaveBeenCalled();
        // ...and the series points at the local cover file.
        expect(mocks.seriesUpdate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                coverUrl: `/api/library/cover?path=${encodeURIComponent(path.join('/comics/Batman', 'cover.jpg'))}`
            })
        }));
    });

    it('preserves a custom cover URL verbatim and never downloads provider art over it (#194 d)', async () => {
        // Custom cover with NO folder cover file — the stored URL must survive the sync untouched.
        mocks.seriesFindFirst.mockResolvedValue({
            id: 'series_1', metadataId: '4050-123', folderPath: '/comics/Batman',
            metadataSource: 'COMICVINE', year: 2016,
            hasCustomCover: true, coverUrl: '/api/uploads/series-covers/custom.jpg'
        });
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return { data: { results: { name: 'Batman', start_year: '2016', publisher: { name: 'DC Comics' }, image: { medium_url: 'http://cv.com/batman.jpg' } } } };
            }
            if (url.includes('/issues/')) {
                return { data: { number_of_total_results: 0, results: [] } };
            }
            return { data: Buffer.from('fake_image_data') };
        });
        mocks.existsSync.mockReturnValue(false);

        const result = await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');
        expect(result.success).toBe(true);

        expect(mocks.writeFile).not.toHaveBeenCalled();
        expect(mocks.seriesUpdate.mock.calls[0][0].data.coverUrl).toBe('/api/uploads/series-covers/custom.jpg');
    });

    it('heals crossed issue ids by number instead of trusting the stored id (#194 c1)', async () => {
        // The field case: row "1" wears issue 4's id (821401, DEEP_SYNCED from the old corruption);
        // row "4" is unlinked. The sync must re-key BOTH by number and drop the stale DEEP_SYNCED.
        mocks.issueFindMany.mockResolvedValue([
            { id: 'r1', number: '1', metadataId: '821401', matchState: 'DEEP_SYNCED', hasCustomMetadata: false },
            { id: 'r4', number: '4', metadataId: null, matchState: 'MATCHED', hasCustomMetadata: false },
        ]);
        mocks.issueFindFirst.mockResolvedValue(null); // no cross-series candidates
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return { data: { results: { name: 'Trauma Team', start_year: '2020', publisher: { name: 'Dark Horse' }, image: null } } };
            }
            if (url.includes('/issues/')) {
                return {
                    data: {
                        number_of_total_results: 2,
                        results: [
                            { id: 819000, issue_number: '1', name: 'One', store_date: '2020-09-01' },
                            { id: 821401, issue_number: '4', name: 'Four', store_date: '2021-02-01' },
                        ]
                    }
                };
            }
            return { data: Buffer.from('img') };
        });
        mocks.existsSync.mockReturnValue(false);

        const result = await syncSeriesMetadata('123', '/comics/Trauma Team', 'COMICVINE');
        expect(result.success).toBe(true);

        const updates = mocks.issueUpdate.mock.calls.map(c => c[0]);
        expect(updates).toHaveLength(2);
        const r1 = updates.find(u => u.where.id === 'r1');
        const r4 = updates.find(u => u.where.id === 'r4');
        // r1 re-linked to the CORRECT id for number 1 — not issue 4's — and unlocked for re-enrichment.
        expect(r1.data.metadataId).toBe('819000');
        expect(r1.data.matchState).toBe('MATCHED');
        // The identity anchor is never rewritten by the sync.
        expect('number' in r1.data).toBe(false);
        // r4 adopts its own id.
        expect(r4.data.metadataId).toBe('821401');
        // Nothing inserted — both provider issues landed on existing rows.
        expect(mocks.issueCreate).not.toHaveBeenCalled();
    });

    // #275 (Ark-M, CaptainEpix): first matched to "Absolute Batman: Ark-M", then fixed to "Absolute
    // Batman (2024)". Two rows are #1: the Ark-M file still holding Ark-M's issue, and the run's own
    // 001, still a scan placeholder. Engine twin: metadata.rs resolve_pair_target + unlink_unlisted_run_rows.
    const arkmRows = () => [
        { id: 'arkm', number: '1', metadataId: '1151955', metadataSource: 'COMICVINE', matchState: 'MATCHED', hasCustomMetadata: false,
          hasCustomCover: false, filePath: '/comics/Absolute Batman/Absolute Batman - Ark M 001 (2026).cbz', coverUrl: 'https://cv.example/arkm.jpg', name: 'A History of Arkham' },
        { id: 'run1', number: '1', metadataId: 'unmatched_ab12', metadataSource: 'COMICVINE', matchState: 'UNMATCHED', hasCustomMetadata: false,
          hasCustomCover: false, filePath: '/comics/Absolute Batman/Absolute Batman 001 (2024).cbz', coverUrl: null, name: null },
        { id: 'covered', number: '0', metadataId: '800000', metadataSource: 'COMICVINE', matchState: 'MATCHED', hasCustomMetadata: false,
          hasCustomCover: true, filePath: '/comics/Absolute Batman/Absolute Batman 000.cbz', coverUrl: '/api/uploads/issue-covers/covered.jpg', name: 'Old' },
        { id: 'locked', number: '5', metadataId: '800005', metadataSource: 'COMICVINE', matchState: 'MATCHED', hasCustomMetadata: true,
          hasCustomCover: false, filePath: '/comics/Absolute Batman/Absolute Batman 005.cbz', coverUrl: null, name: 'Curated' },
        { id: 'skel30', number: '30', metadataId: '800030', metadataSource: 'COMICVINE', matchState: 'MATCHED', hasCustomMetadata: false,
          hasCustomCover: false, filePath: null, coverUrl: null, name: 'Thirty' },
        // Another provider's issue whose id happens to equal one this volume lists: still a leftover.
        { id: 'metron', number: '3', metadataId: '900001', metadataSource: 'METRON', matchState: 'MATCHED', hasCustomMetadata: false,
          hasCustomCover: false, filePath: '/comics/Absolute Batman/Absolute Batman 003.cbz', coverUrl: null, name: 'Three' },
    ];
    const cvListing = (total: number) => async (url: string) => {
        if (url.includes('/volume/')) {
            return { data: { results: { name: 'Absolute Batman', start_year: '2024', publisher: { name: 'DC Comics' }, image: null } } };
        }
        if (url.includes('/issues/')) {
            return { data: { number_of_total_results: total, results: [{ id: 900001, issue_number: '1', name: 'The Zoo, Part One', store_date: '2024-10-09' }] } };
        }
        return { data: Buffer.from('img') };
    };

    it("#275: a shared number goes to the unlinked row, and a complete listing unlinks the old volume's leftover file", async () => {
        mocks.issueFindMany.mockResolvedValue(arkmRows());
        mocks.axiosGet.mockImplementation(cvListing(1));
        mocks.existsSync.mockReturnValue(false);

        const result = await syncSeriesMetadata('160294', '/comics/Absolute Batman', 'COMICVINE');
        expect(result.success).toBe(true);

        const updates = mocks.issueUpdate.mock.calls.map(c => c[0]);
        const byId = (id: string) => updates.filter(u => u.where.id === id);
        // The run's own 001 takes the new #1, not the Ark-M file that came first.
        expect(byId('run1')).toHaveLength(1);
        expect(byId('run1')[0].data.metadataId).toBe('900001');
        // The Ark-M file is an unmatched #1 again: Ark-M's id and fields gone, its file kept.
        expect(byId('arkm')).toHaveLength(1);
        const arkm = byId('arkm')[0].data;
        expect(arkm.metadataId).toMatch(/^unmatched_/);
        expect(arkm).toMatchObject({ metadataSource: 'COMICVINE', matchState: 'UNMATCHED', name: null, description: null, coverUrl: null,
            genres: null, writers: null, artists: null, characters: null, storyArcs: null, inker: null, editor: null, translator: null });
        expect('filePath' in arkm).toBe(false);
        expect('releaseDate' in arkm).toBe(false);
        // A custom cover survives; a locked row and a row with no file are left alone.
        expect(byId('covered')).toHaveLength(1);
        expect(byId('covered')[0].data.metadataId).toMatch(/^unmatched_/);
        expect(byId('covered')[0].data.coverUrl).toBe('/api/uploads/issue-covers/covered.jpg');
        expect(byId('locked')).toHaveLength(0);
        expect(byId('skel30')).toHaveLength(0);
        expect(byId('metron')).toHaveLength(1);
        expect(byId('metron')[0].data).toMatchObject({ metadataSource: 'COMICVINE', matchState: 'UNMATCHED' });
        expect(byId('metron')[0].data.metadataId).toMatch(/^unmatched_/);
        // Each unlinked row gets its own placeholder id.
        expect(byId('covered')[0].data.metadataId).not.toBe(arkm.metadataId);
    });

    it('#275: a listing short of the volume count unlinks nothing', async () => {
        mocks.issueFindMany.mockResolvedValue(arkmRows());
        // ComicVine says 2 issues; the walk ends with 1.
        mocks.axiosGet.mockImplementation(cvListing(2));
        mocks.existsSync.mockReturnValue(false);

        await syncSeriesMetadata('160294', '/comics/Absolute Batman', 'COMICVINE');

        const updates = mocks.issueUpdate.mock.calls.map(c => c[0]);
        expect(updates.filter(u => u.where.id === 'run1')[0].data.metadataId).toBe('900001');
        expect(updates.some(u => String(u.data.metadataId).startsWith('unmatched_'))).toBe(false);
    });

    it('strips stored genre noise from the series and unlocked issues in one re-sync', async () => {
        mocks.seriesFindFirst.mockResolvedValue({
            id: 'series_1', metadataId: '4050-123', folderPath: '/comics/Batman', metadataSource: 'COMICVINE', year: 2016,
            genres: '["Superhero","Variant Cover: Photo","Time Travel"]',
        });
        mocks.issueFindMany.mockResolvedValue([
            { id: 'r1', number: '1', metadataId: '901', matchState: 'MATCHED', hasCustomMetadata: false, genres: '["Horror","Homage Covers"]' },
            { id: 'r2', number: '2', metadataId: '902', matchState: 'MATCHED', hasCustomMetadata: true, genres: '["Variant Theme: Civil War"]' },
            { id: 'r3', number: '3', metadataId: '903', matchState: 'MATCHED', hasCustomMetadata: false, genres: '["Variant Theme: Civil War"]' },
        ]);
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return { data: { results: { name: 'Batman', start_year: '2016', publisher: { name: 'DC Comics' }, image: null,
                    concepts: [{ name: 'Superhero' }, { name: 'Variant Cover: Action Figure' }] } } };
            }
            if (url.includes('/issues/')) {
                return { data: { number_of_total_results: 3, results: [
                    { id: 901, issue_number: '1', name: 'One', store_date: '2016-06-01' },
                    { id: 902, issue_number: '2', name: 'Two', store_date: '2016-07-01' },
                    { id: 903, issue_number: '3', name: 'Three', store_date: '2016-08-01' },
                ] } };
            }
            return { data: Buffer.from('img') };
        });
        mocks.existsSync.mockReturnValue(false);

        const result = await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');
        expect(result.success).toBe(true);

        expect(mocks.seriesUpdate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ genres: '["Superhero","Time Travel"]' })
        }));
        const updates = mocks.issueUpdate.mock.calls.map(c => c[0]);
        const byId = (id: string) => updates.find(u => u.where.id === id);
        expect(byId('r1').data.genres).toBe('["Horror"]');
        // A locked issue keeps its curated value, noise and all.
        expect('genres' in byId('r2').data).toBe(false);
        // All noise reads as blank, so the filtered volume list fills it.
        expect(byId('r3').data.genres).toBe('["Superhero"]');
    });

    it('never pairs a parent-volume issue with an annual row (#203 safety rule)', async () => {
        // "Batman Annual #1" sits in the parent folder. The parent volume's own #1 must land on a
        // NEW row — pairing it with the annual would steal the annual's identity, which is exactly
        // the collision Phase 0 abolished everywhere else.
        mocks.issueFindMany.mockResolvedValue([]); // the exclusion belongs in the query itself
        mocks.issueFindFirst.mockResolvedValue(null);
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return { data: { results: { name: 'Batman', start_year: '2011', publisher: { name: 'DC Comics' }, image: null } } };
            }
            if (url.includes('/issues/')) {
                return {
                    data: {
                        number_of_total_results: 1,
                        results: [{ id: 300001, issue_number: '1', name: 'The Court', store_date: '2011-09-01' }],
                    }
                };
            }
            return { data: Buffer.from('img') };
        });
        mocks.existsSync.mockReturnValue(false);

        const result = await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');
        expect(result.success).toBe(true);

        // The in-series snapshot the pairing runs against must exclude annual rows outright.
        const snapshot = mocks.issueFindMany.mock.calls.map(c => c[0]).find(a => a?.where?.seriesId === 'series_1');
        expect(snapshot.where.isAnnual).toBe(false);
        // #255: nor a book on one of this series' lanes — a Special's "#1" is the lane's, never the
        // parent's #1 — while a #239 stray carrying another series' lane id still pairs.
        expect(snapshot.where.OR).toEqual([{ attachedVolumeId: null }, { attachedVolume: { seriesId: { not: 'series_1' } } }]);
        // The cross-series adoption probe carries the same exclusion…
        const adoption = mocks.issueFindFirst.mock.calls.map(c => c[0]).find(a => a?.where?.metadataId === '300001');
        expect(adoption?.where?.isAnnual).toBe(false);
        // …and never reaches for an attached lane's skeleton (#239): a volume kept as its own series
        // used to take the parent's COLLECTED skeleton here, carrying the parent's attachment id along.
        expect(adoption?.where?.attachedVolumeId).toBeNull();
    });

    it("claims a LOCAL edition's unbound book by name before the pairing, so it never becomes the run's #1 (#257)", async () => {
        // "Batman TPB Vol. 001" sits unbound on the series (scanned before its edition existed). Its
        // "Vol. 1" parses as #1; unclaimed, the pairing would hand it the run's #1 identity.
        mocks.seriesFindFirst.mockResolvedValue({ id: 'series_1', name: 'Batman', metadataId: '123', folderPath: '/comics/Batman', metadataSource: 'COMICVINE', year: 2016 });
        mocks.attachedVolumeFindMany.mockResolvedValue([{ id: 'attL', name: 'Batman TPB', kind: 'COLLECTED', metadataSource: 'LOCAL' }]);
        mocks.issueFindMany.mockImplementation(async (args: any) => args?.select?.filePath
            ? [{ id: 'tpb1', filePath: '/comics/Batman/Batman TPB Vol. 001 (2016).cbz', name: null }]
            : []);
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) return { data: { results: { name: 'Batman', start_year: '2016', publisher: { name: 'DC Comics' }, image: null } } };
            if (url.includes('/issues/')) return { data: { number_of_total_results: 1, results: [{ id: 999, issue_number: '1', name: 'I Am Gotham Part 1', store_date: '2016-06-01' }] } };
            return { data: Buffer.from('img') };
        });
        mocks.existsSync.mockReturnValue(false);

        const result = await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');
        expect(result.success).toBe(true);

        const claimIdx = mocks.issueUpdate.mock.calls.findIndex(c => c[0]?.where?.id === 'tpb1');
        expect(mocks.issueUpdate.mock.calls[claimIdx]?.[0]).toEqual({
            where: { id: 'tpb1' },
            data: {
                attachedVolumeId: 'attL', isAnnual: false, matchState: 'MATCHED',
                metadataId: 'local_attL_1', metadataSource: 'LOCAL', number: '1', name: 'Vol. 1',
            },
        });
        // …and before the pairing snapshot is read, which then leaves this series' lane rows out.
        const pairingIdx = mocks.issueFindMany.mock.calls.findIndex(c => Array.isArray(c[0]?.where?.OR));
        expect(pairingIdx).toBeGreaterThanOrEqual(0);
        expect(mocks.issueUpdate.mock.invocationCallOrder[claimIdx]).toBeLessThan(mocks.issueFindMany.mock.invocationCallOrder[pairingIdx]);
        // The run's #1 lands on a new row, not on the trade.
        expect(mocks.issueUpdate.mock.calls.some(c => c[0]?.where?.id === 'tpb1' && c[0]?.data?.metadataId === '999')).toBe(false);
        expect(mocks.issueCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ number: '1', metadataId: '999' }) }));
    });

    it("still syncs when the local edition claim fails (#257)", async () => {
        // The claim is a best-effort step before the pairing, as in the engine: a failed claim is
        // logged and the run's issues still sync.
        mocks.attachedVolumeFindMany.mockRejectedValue(new Error('db locked'));
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) return { data: { results: { name: 'Batman', start_year: '2016', publisher: { name: 'DC Comics' }, image: null } } };
            if (url.includes('/issues/')) return { data: { number_of_total_results: 1, results: [{ id: 999, issue_number: '1', name: 'I Am Gotham Part 1', store_date: '2016-06-01' }] } };
            return { data: Buffer.from('img') };
        });
        mocks.existsSync.mockReturnValue(false);

        const result = await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');
        expect(result.success).toBe(true);
        expect(mocks.attachedVolumeFindMany).toHaveBeenCalled();
        expect(mocks.issueCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ number: '1', metadataId: '999' }) }));
    });

    // Library-aware recommendations (Beta A): the volume call asks for the VOLUME resource's credit
    // fields and lands them in SeriesCredit on every sync — the same rows the engine twin writes.
    it("asks the volume for people/characters and writes them to SeriesCredit in one transaction", async () => {
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return { data: { results: {
                    name: 'X-Men', start_year: '2024', publisher: { name: 'Marvel' }, image: null,
                    people: [{ id: 41609, name: 'Tom Brevoort', count: '36' }],
                    characters: [{ id: 1462, name: 'Beast', count: '32' }, { id: 1459, name: 'Cyclops', count: '31' }],
                } } };
            }
            return { data: { number_of_total_results: 0, results: [] } };
        });
        mocks.existsSync.mockReturnValue(false);

        const result = await syncSeriesMetadata('123', '/comics/X-Men', 'COMICVINE');
        expect(result.success).toBe(true);

        const volumeCall = mocks.axiosGet.mock.calls.find(c => String(c[0]).includes('/volume/'));
        const fieldList: string = volumeCall?.[1]?.params?.field_list || '';
        expect(fieldList).toContain('people,characters');
        expect(fieldList).not.toContain('person_credits'); // the issue-resource names the volume ignored

        expect(mocks.transaction).toHaveBeenCalledTimes(1);
        expect(mocks.creditDeleteMany).toHaveBeenCalledWith({ where: { seriesId: 'series_1', source: 'COMICVINE' } });
        expect(mocks.creditCreateMany).toHaveBeenCalledWith({ data: [
            { seriesId: 'series_1', source: 'COMICVINE', kind: 'PERSON', providerId: '41609', name: 'Tom Brevoort', count: 36 },
            { seriesId: 'series_1', source: 'COMICVINE', kind: 'CHARACTER', providerId: '1462', name: 'Beast', count: 32 },
            { seriesId: 'series_1', source: 'COMICVINE', kind: 'CHARACTER', providerId: '1459', name: 'Cyclops', count: 31 },
        ] });
        expect(mocks.seriesUpdate).toHaveBeenCalledWith({ where: { id: 'series_1' }, data: { creditsSyncedAt: expect.any(Date) } });
    });

    it('leaves SeriesCredit alone when the volume payload carries no credit fields (older cached shape)', async () => {
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return { data: { results: { name: 'Batman', start_year: '2016', publisher: { name: 'DC Comics' }, image: null } } };
            }
            return { data: { number_of_total_results: 0, results: [] } };
        });
        mocks.existsSync.mockReturnValue(false);

        await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');
        expect(mocks.transaction).not.toHaveBeenCalled();
        expect(mocks.creditDeleteMany).not.toHaveBeenCalled();
    });

    // Review of #232 (#251 beta): the "has a file" half of the release-date guard was untested.
    it("with file priority on, keeps a filed issue's own release date and moves a placeholder's", async () => {
        mocks.systemSettingFindUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
            where.key === 'file_metadata_priority' ? { value: 'true' } : { value: 'mock_api_key' });
        mocks.issueFindMany.mockResolvedValue([
            { id: 'r1', number: '1', metadataId: '901', matchState: 'MATCHED', hasCustomMetadata: false,
              filePath: '/comics/Batman/Batman #001.cbz', releaseDate: '2016-06-30' },
            { id: 'r2', number: '2', metadataId: '902', matchState: 'MATCHED', hasCustomMetadata: false,
              filePath: null, releaseDate: '2016-07-01' },
        ]);
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return { data: { results: { name: 'Batman', start_year: '2016', publisher: { name: 'DC Comics' }, image: null } } };
            }
            if (url.includes('/issues/')) {
                return { data: { number_of_total_results: 2, results: [
                    { id: 901, issue_number: '1', name: 'One', store_date: '2016-06-01' },
                    { id: 902, issue_number: '2', name: 'Two', store_date: '2016-07-27' },
                ] } };
            }
            return { data: Buffer.from('img') };
        });
        mocks.existsSync.mockReturnValue(false);

        await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');

        const updates = mocks.issueUpdate.mock.calls.map(c => c[0]);
        expect(updates.find(u => u.where.id === 'r1').data.releaseDate).toBe('2016-06-30');
        // A WANTED placeholder takes the store date, so a delayed issue moves on the calendar.
        expect(updates.find(u => u.where.id === 'r2').data.releaseDate).toBe('2016-07-27');
    });

    // #251: following a series ran this sync, which always queued an embed - "Write metadata to
    // ComicInfo.xml" only held back the Edit Metadata dialog.
    it('with ComicInfo writing off, queues the series.json export instead of an embed', async () => {
        mocks.systemSettingFindUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
            where.key === 'metadata_write_comicinfo' ? { value: 'false' } : { value: 'mock_api_key' });
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return { data: { results: { name: 'Batman', start_year: '2016', publisher: { name: 'DC Comics' }, image: null } } };
            }
            return { data: { number_of_total_results: 0, results: [] } };
        });
        mocks.existsSync.mockReturnValue(false);

        const result = await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');

        expect(result.success).toBe(true);
        expect(mocks.queueAdd).not.toHaveBeenCalledWith('EMBED_METADATA', expect.anything(), expect.anything());
        expect(mocks.queueAdd).toHaveBeenCalledWith('EXPORT_SERIES_JSON',
            { type: 'EXPORT_SERIES_JSON', seriesId: 'series_1' }, expect.objectContaining({ delay: 300000 }));
    });

    // Print follow-up (book-type.ts): the guess fills a blank and records that it is one, so a file's
    // <Format> or Metron may replace it later; it never replaces a type that is already there.
    it("the ComicVine book-type guess fills a blank, says it is a guess, and replaces nothing", async () => {
        mocks.axiosGet.mockImplementation(async (url: string) => {
            if (url.includes('/volume/')) {
                return { data: { results: { name: 'Batman: The Killing Joke', count_of_issues: 1, start_year: '1988', publisher: { name: 'DC Comics' }, image: null } } };
            }
            if (url.includes('/issues/')) return { data: { number_of_total_results: 0, results: [] } };
        });
        mocks.existsSync.mockReturnValue(true);
        const seriesWrite = () => mocks.seriesUpdate.mock.calls.map(c => c[0].data).find(d => 'name' in d);

        await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');
        expect(seriesWrite()).toMatchObject({ bookType: 'OneShot', bookTypeSource: 'GUESS' });

        mocks.seriesUpdate.mockClear();
        mocks.seriesFindFirst.mockResolvedValue({
            id: 'series_1', metadataId: '4050-123', folderPath: '/comics/Batman', metadataSource: 'COMICVINE', year: 1988,
            bookType: 'Print', bookTypeSource: null,
        });
        await syncSeriesMetadata('123', '/comics/Batman', 'COMICVINE');
        expect('bookType' in seriesWrite()).toBe(false);
        expect('bookTypeSource' in seriesWrite()).toBe(false);
    });

    it('isCvRateLimited treats ComicVine\'s 420 velocity block the same as a 429', () => {
        expect(isCvRateLimited(429)).toBe(true);
        expect(isCvRateLimited(420)).toBe(true);
        expect(isCvRateLimited(200)).toBe(false);
        expect(isCvRateLimited(undefined)).toBe(false);
    });
});

describe('guessBookTypeFromCvVolume (engine twin)', () => {
    it('guesses OneShot for a single-issue volume that started two or more calendar years back, end_year or not', () => {
        expect(guessBookTypeFromCvVolume({ name: 'Batman: The Killing Joke', count_of_issues: 1, start_year: '1988' }, 2026)).toBe('OneShot');
    });
    it('leaves a single-issue volume from this year unset: #2 may simply not be out yet', () => {
        expect(guessBookTypeFromCvVolume({ name: 'New Launch', count_of_issues: 1, start_year: '2026' }, 2026)).toBe(null);
        // Last calendar year is still too recent (a December launch synced in January); two back clears it.
        expect(guessBookTypeFromCvVolume({ name: 'Last Year', count_of_issues: 1, start_year: '2025' }, 2026)).toBe(null);
        expect(guessBookTypeFromCvVolume({ name: 'Two Back', count_of_issues: 1, start_year: '2024' }, 2026)).toBe('OneShot');
        expect(guessBookTypeFromCvVolume({ name: 'No Year', count_of_issues: 1, start_year: null }, 2026)).toBe(null);
    });
    it('reads explicit format words in the name first, and guesses nothing otherwise', () => {
        expect(guessBookTypeFromCvVolume({ name: 'Saga Graphic Novel', count_of_issues: 1, start_year: '2012' }, 2026)).toBe('GN');
        expect(guessBookTypeFromCvVolume({ name: 'Batman HC', count_of_issues: 3, start_year: '2012' }, 2026)).toBe('TPB');
        expect(guessBookTypeFromCvVolume({ name: 'Batman', count_of_issues: 52, start_year: '2011' }, 2026)).toBe(null);
    });
});
