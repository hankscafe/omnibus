// @vitest-environment jsdom
// Search Match (#199 round 2, concept by CapitanoNemo78): the Smart Matcher's manual match is
// search-first — type a series name, pick from the provider's results — with the classic
// exact-ID lookup demoted to an "advanced" disclosure, not removed. These tests drive the REAL
// page in jsdom and pin the new wiring end to end: dialog copy, /api/search call shape, result
// rows, pick → volume resolution → Issue Mapping auto-fill (exact issue id from the file's
// number), Load more pagination, and the fallback ID path routing through the same resolver.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { ok, err, stubFetchRouter, stubImmediateTimers } from '../../helpers/fetch';

const toast = vi.fn();
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('next-auth/react', () => ({
    useSession: () => ({ data: { user: { id: 'admin_1', role: 'ADMIN' } }, status: 'authenticated' }),
}));
vi.mock('next/navigation', () => ({
    useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
    useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/logger', () => ({ Logger: { log: vi.fn() } }));
// The metadata dialog and page manager have their own test files — stub them inert here, but keep
// every named export the page imports (the partial-mock trap: missing exports fail at import time).
vi.mock('@/components/smart-match-metadata-dialog', () => ({
    default: () => null,
    buildFolderPreview: () => '',
    shouldEmbedIssueCover: () => undefined,
    COMIC_INFO_DEFAULT_KEYS: [],
}));
vi.mock('@/components/page-manager-modal', () => ({ default: () => null }));

import SmartMatchPage from '@/app/admin/smart-match/page';

const RAW_ITEM = {
    id: 'raw_Q29uYW4', name: 'Conan & Dragonero 001',
    folderPath: '/unmatched/Conan & Dragonero 001.cbz', isRawFile: true,
};

const SEARCH_RESULT = {
    id: 16180, name: 'Conan & Dragonero', year: 2026, publisher: 'Sergio Bonelli Editore',
    count: 5, image: null, description: 'crossover', metadataSource: 'METRON',
};

const VOLUME_DETAILS = {
    id: 16180, name: 'Conan & Dragonero', volumeName: 'Conan & Dragonero', volumeId: 16180,
    publisher: 'Sergio Bonelli Editore', image: null, year: '2026', description: 'crossover',
    count: 5,
    issues: [
        { id: '171893', issue_number: '1', name: 'Conan & Dragonero (2026) #1' },
        { id: '171894', issue_number: '2', name: 'Conan & Dragonero (2026) #2' },
    ],
};

let searchCalls: string[] = [];
let detailCalls: string[] = [];

const openSearchMatchDialog = async () => {
    render(<SmartMatchPage />);
    await screen.findByText('Conan & Dragonero 001');
    fireEvent.click(screen.getByRole('button', { name: /Search Match/ }));
    await screen.findByPlaceholderText('e.g. The Amazing Spider-Man');
};

describe('Smart Matcher — Search Match dialog', () => {
    beforeEach(() => {
        searchCalls = [];
        detailCalls = [];
        toast.mockClear();
        localStorage.clear();
        // An applied match is kept in sessionStorage; each test starts unmatched.
        sessionStorage.clear();
        stubFetchRouter([
            ['/api/admin/unmatched', () => ok([RAW_ITEM])],
            ['/api/admin/config', () => ok({
                settings: [
                    { key: 'metron_user', value: 'u' }, { key: 'metron_pass', value: 'p' },
                    { key: 'primary_metadata_source', value: 'METRON' },
                    { key: 'folder_naming_pattern', value: '{Publisher}/{Series} ({Year})' },
                    { key: 'metadata_write_comicinfo', value: 'true' },
                ],
            })],
            ['/api/admin/sweep', () => ok({})],
            ['/api/search', (u) => {
                searchCalls.push(u);
                const page = new URL(u, 'http://localhost').searchParams.get('page');
                return page === '1'
                    ? ok({ results: [SEARCH_RESULT], hasMore: true })
                    : ok({ results: [{ ...SEARCH_RESULT, id: 999, name: 'Dragonero Adventures' }], hasMore: false });
            }],
            ['/api/issue-details', (u) => { detailCalls.push(u); return ok(VOLUME_DETAILS); }],
        ]);
    });
    afterEach(() => vi.unstubAllGlobals());

    it('searches by name, picks a result, and auto-fills the exact issue id from the file number', async () => {
        await openSearchMatchDialog();

        fireEvent.change(screen.getByPlaceholderText('e.g. The Amazing Spider-Man'), { target: { value: 'Conan & Dragonero' } });
        fireEvent.click(screen.getByRole('button', { name: /^Search$/ }));

        // The search hits /api/search with the query, page 1, and the page's provider…
        const row = await screen.findByText('Conan & Dragonero');
        expect(searchCalls[0]).toContain('q=Conan%20%26%20Dragonero');
        expect(searchCalls[0]).toContain('page=1');
        expect(searchCalls[0]).toContain('provider=METRON');
        expect(screen.getByText(/Sergio Bonelli Editore • 2026 • 5 issues/)).toBeTruthy();

        // …and picking the row resolves the volume under the RESULT'S OWN provider and auto-maps
        // "001" → issue #1's exact provider id.
        fireEvent.click(row);
        await waitFor(() => expect(detailCalls).toHaveLength(1));
        expect(detailCalls[0]).toContain('id=16180');
        expect(detailCalls[0]).toContain('type=volume');
        expect(detailCalls[0]).toContain('provider=METRON');
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Series Selected' })));
        await waitFor(() => expect(screen.getByDisplayValue('171893')).toBeTruthy());
        expect(await screen.findByRole('button', { name: /Apply Match/ })).toBeTruthy();
    });

    it('pages further results through Load more', async () => {
        await openSearchMatchDialog();
        fireEvent.change(screen.getByPlaceholderText('e.g. The Amazing Spider-Man'), { target: { value: 'Dragonero' } });
        fireEvent.click(screen.getByRole('button', { name: /^Search$/ }));

        fireEvent.click(await screen.findByRole('button', { name: /Load more/ }));
        await screen.findByText('Dragonero Adventures');

        expect(searchCalls).toHaveLength(2);
        expect(searchCalls[1]).toContain('page=2');
        // hasMore=false on page 2 removes the button; page 1's row is still listed above it.
        expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull();
        expect(screen.getByText('Conan & Dragonero')).toBeTruthy();
    });

    it('keeps the exact-ID lookup behind the advanced disclosure, routed through the same resolver', async () => {
        await openSearchMatchDialog();

        // Hidden until disclosed…
        expect(screen.queryByPlaceholderText('e.g. 4050-12345 or 12746')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: /Match by exact provider ID/ }));

        // …then the classic flow: pasted CV-prefixed id is sanitized before the volume fetch.
        fireEvent.change(await screen.findByPlaceholderText('e.g. 4050-12345 or 12746'), { target: { value: '4050-16180' } });
        fireEvent.click(screen.getByRole('button', { name: /Look Up/ }));

        await waitFor(() => expect(detailCalls).toHaveLength(1));
        expect(detailCalls[0]).toContain('id=16180');
        expect(detailCalls[0]).not.toContain('4050-');
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Series Selected' })));
    });

    it('re-resolves the exact issue id from a corrected number using the picked volume\'s own list', async () => {
        await openSearchMatchDialog();
        fireEvent.change(screen.getByPlaceholderText('e.g. The Amazing Spider-Man'), { target: { value: 'Conan & Dragonero' } });
        fireEvent.click(screen.getByRole('button', { name: /^Search$/ }));
        fireEvent.click(await screen.findByText('Conan & Dragonero'));
        await waitFor(() => expect(screen.getByDisplayValue('171893')).toBeTruthy());

        // Right series, wrong issue: the admin corrects "1" → "2" and refreshes. The rawIssues list
        // is authoritative, so no second /api/issue-details call is made.
        fireEvent.change(screen.getByDisplayValue('1'), { target: { value: '2' } });
        fireEvent.click(screen.getByRole('button', { name: /Refresh from number/ }));

        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Issue ID updated' })));
        expect(screen.getByDisplayValue('171894')).toBeTruthy();
        expect(detailCalls).toHaveLength(1);
    });

    it('falls back to one volume fetch when the match carries no issue list', async () => {
        let detailHits = 0;
        stubFetchRouter([
            ['/api/admin/unmatched', () => ok([RAW_ITEM])],
            ['/api/admin/config', () => ok({ settings: [{ key: 'primary_metadata_source', value: 'METRON' }] })],
            ['/api/admin/sweep', () => ok({})],
            ['/api/search', () => ok({ results: [SEARCH_RESULT], hasMore: false })],
            // First call (the pick) returns a volume WITHOUT issues — the auto-scan-shaped case;
            // the refresh's fallback fetch then returns the real list.
            ['/api/issue-details', () => { detailHits++; return ok(detailHits === 1 ? { ...VOLUME_DETAILS, issues: [] } : VOLUME_DETAILS); }],
        ]);
        await openSearchMatchDialog();
        fireEvent.change(screen.getByPlaceholderText('e.g. The Amazing Spider-Man'), { target: { value: 'Conan & Dragonero' } });
        fireEvent.click(screen.getByRole('button', { name: /^Search$/ }));
        fireEvent.click(await screen.findByText('Conan & Dragonero'));
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Series Selected' })));

        fireEvent.change(screen.getByPlaceholderText('e.g. 1'), { target: { value: '2' } });
        fireEvent.click(screen.getByRole('button', { name: /Refresh from number/ }));

        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Issue ID updated' })));
        expect(detailHits).toBe(2);
        expect(screen.getByDisplayValue('171894')).toBeTruthy();
    });

    // Item 15B ("Issue X of Y"): once a series is picked for a loose file, its card says which
    // issue of that series the file is - with the title when the series' issue list names it.
    const pickAndApply = async () => {
        fireEvent.change(screen.getByPlaceholderText('e.g. The Amazing Spider-Man'), { target: { value: 'Conan & Dragonero' } });
        fireEvent.click(screen.getByRole('button', { name: /^Search$/ }));
        fireEvent.click(await screen.findByText('Conan & Dragonero'));
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Series Selected' })));
        fireEvent.click(await screen.findByRole('button', { name: /Apply Match/ }));
        return waitFor(() => screen.getByTestId('matched-issue'));
    };

    it("shows the loose file's issue of the picked series: number, count and title", async () => {
        await openSearchMatchDialog();
        const line = await pickAndApply();
        expect(line.textContent).toBe('Issue #1 of 5 · Conan & Dragonero (2026) #1');
    });

    it('follows a number the admin corrected before applying', async () => {
        await openSearchMatchDialog();
        fireEvent.change(screen.getByPlaceholderText('e.g. The Amazing Spider-Man'), { target: { value: 'Conan & Dragonero' } });
        fireEvent.click(screen.getByRole('button', { name: /^Search$/ }));
        fireEvent.click(await screen.findByText('Conan & Dragonero'));
        await waitFor(() => expect(screen.getByDisplayValue('171893')).toBeTruthy());
        fireEvent.change(screen.getByDisplayValue('1'), { target: { value: '2' } });
        fireEvent.click(screen.getByRole('button', { name: /Refresh from number/ }));
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Issue ID updated' })));
        fireEvent.click(screen.getByRole('button', { name: /Apply Match/ }));
        await waitFor(() => expect(screen.getByTestId('matched-issue').textContent).toBe('Issue #2 of 5 · Conan & Dragonero (2026) #2'));
    });

    it("says so when the file's number isn't in the picked series", async () => {
        stubFetchRouter([
            ['/api/admin/unmatched', () => ok([{ ...RAW_ITEM, name: 'Conan & Dragonero 007', folderPath: '/unmatched/Conan & Dragonero 007.cbz' }])],
            ['/api/admin/config', () => ok({ settings: [{ key: 'primary_metadata_source', value: 'METRON' }] })],
            ['/api/admin/sweep', () => ok({})],
            ['/api/search', () => ok({ results: [SEARCH_RESULT], hasMore: false })],
            ['/api/issue-details', () => ok(VOLUME_DETAILS)],
        ]);
        render(<SmartMatchPage />);
        await screen.findByText('Conan & Dragonero 007');
        fireEvent.click(screen.getByRole('button', { name: /Search Match/ }));
        await screen.findByPlaceholderText('e.g. The Amazing Spider-Man');
        const line = await pickAndApply();
        expect(line.textContent).toBe("Issue #7 isn't in this series (5 issues)");
    });

    it('reports an empty search honestly and suggests the ID fallback', async () => {
        stubFetchRouter([
            ['/api/admin/unmatched', () => ok([RAW_ITEM])],
            ['/api/admin/config', () => ok({ settings: [{ key: 'primary_metadata_source', value: 'METRON' }] })],
            ['/api/search', () => ok({ results: [], hasMore: false })],
        ]);
        await openSearchMatchDialog();
        fireEvent.change(screen.getByPlaceholderText('e.g. The Amazing Spider-Man'), { target: { value: 'Zzz Nothing' } });
        fireEvent.click(screen.getByRole('button', { name: /^Search$/ }));

        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'No results' })));
    });
});

// Metron beta 4 (#216 follow-up): the Auto-Scan searches once per unmatched series and shows one
// suggestion, but each search paid for up to ten Metron cover requests. It now searches without
// covers and asks for the cover of the one suggestion it shows.
describe('Smart Matcher — Auto-Scan covers', () => {
    let scanSearches: string[] = [];
    let coverCalls: string[] = [];
    const PROXIED = `/api/library/cover?path=${encodeURIComponent('https://static.metron.cloud/16180.jpg')}`;

    beforeEach(() => {
        scanSearches = [];
        coverCalls = [];
        toast.mockClear();
        localStorage.clear();
        sessionStorage.clear();
        stubFetchRouter([
            ['/api/admin/unmatched', () => ok([RAW_ITEM])],
            ['/api/admin/config', () => ok({
                settings: [
                    { key: 'metron_user', value: 'u' }, { key: 'metron_pass', value: 'p' },
                    { key: 'primary_metadata_source', value: 'METRON' },
                ],
            })],
            ['/api/admin/sweep', () => ok({})],
            ['/api/search/cover', (u) => { coverCalls.push(u); return ok({ image: PROXIED }); }],
            ['/api/search', (u) => { scanSearches.push(u); return ok({ results: [SEARCH_RESULT, { ...SEARCH_RESULT, id: 77, name: 'Dragonero' }], hasMore: false }); }],
        ]);
    });
    afterEach(() => vi.unstubAllGlobals());

    it('searches without covers, then fetches only the picked suggestion\'s cover', async () => {
        render(<SmartMatchPage />);
        await screen.findByText('Conan & Dragonero 001');

        fireEvent.click(screen.getByRole('button', { name: /Start Auto-Scan/ }));

        await waitFor(() => expect(coverCalls).toHaveLength(1));
        expect(scanSearches).toHaveLength(1);
        expect(scanSearches[0]).toContain('covers=none');
        expect(coverCalls[0]).toContain('provider=METRON');
        expect(coverCalls[0]).toContain('id=16180');
        await waitFor(() => expect(screen.getByAltText('Suggestion').getAttribute('src')).toBe(PROXIED));
    });

    // Item 15B: an auto-scan pick carries no issue list - the card names the number and the count.
    it("names the loose file's issue and the series' count, without a title", async () => {
        render(<SmartMatchPage />);
        await screen.findByText('Conan & Dragonero 001');
        fireEvent.click(screen.getByRole('button', { name: /Start Auto-Scan/ }));
        await waitFor(() => expect(screen.getByTestId('matched-issue').textContent).toBe('Issue #1 of 5'));
    });

    // A folder holds many issues: its card keeps the series' issue count and names no single issue.
    it('a folder keeps the issue count and names no issue', async () => {
        stubFetchRouter([
            ['/api/admin/unmatched', () => ok([{ id: 'dir_1', name: 'Conan & Dragonero (2026)', folderPath: '/unmatched/Conan & Dragonero (2026)', isRawFile: false }])],
            ['/api/admin/config', () => ok({ settings: [{ key: 'primary_metadata_source', value: 'METRON' }] })],
            ['/api/admin/sweep', () => ok({})],
            ['/api/search/cover', () => ok({ image: null })],
            ['/api/search', () => ok({ results: [SEARCH_RESULT], hasMore: false })],
        ]);
        render(<SmartMatchPage />);
        await screen.findByText('Conan & Dragonero (2026)');
        fireEvent.click(screen.getByRole('button', { name: /Start Auto-Scan/ }));
        await screen.findByText('5 Issues');
        expect(screen.getByText('Score: 1.10')).toBeTruthy();
        expect(screen.queryByTestId('matched-issue')).toBeNull();
    });
});

describe('Smart Matcher — Accept All minimum score', () => {
    const weakItem = { ...RAW_ITEM, id: 'raw_WmFnb3I', name: 'Zagor 001', folderPath: '/unmatched/Zagor 001.cbz' };
    const weakSuggestion = { ...SEARCH_RESULT, id: 77, name: 'Zagor Adventures' };
    // Nineteen of twenty tokens match (0.95), with a -0.05 adjustment for the year gap.
    const cutoffName = 'The Secret Adventures of the Young Detective and Her Friends in the Hidden City Beneath the Mountains of the North';
    const cutoffItem = { ...RAW_ITEM, id: 'raw_cutoff', name: cutoffName, year: 2020 };
    const cutoffSuggestion = { ...SEARCH_RESULT, id: 90, name: cutoffName.replace(/North$/, 'South'), year: 2023 };

    beforeEach(() => {
        localStorage.clear();
        sessionStorage.clear();
        // Use the existing cache format, which stores provider results without scores.
        sessionStorage.setItem('omnibus-smartmatch-suggestions-METRON', JSON.stringify({
            ts: Date.now(),
            data: {
                [RAW_ITEM.id]: SEARCH_RESULT,
                [weakItem.id]: weakSuggestion,
                [cutoffItem.id]: cutoffSuggestion,
            },
        }));
    });
    afterEach(() => vi.unstubAllGlobals());

    it.each([
        { threshold: 'off', expectedIds: [16180, 77, 90] },
        { threshold: '0.90', expectedIds: [16180, 90] },
        { threshold: '1.00', expectedIds: [16180] },
    ])('submits the eligible rows with minimum score $threshold', async ({ threshold, expectedIds }) => {
        const submitted = vi.fn();
        stubFetchRouter([
            ['/api/admin/unmatched', () => ok([RAW_ITEM, weakItem, cutoffItem])],
            ['/api/admin/config', () => ok({ settings: [{ key: 'primary_metadata_source', value: 'METRON' }] })],
            ['/api/library/match-series/bulk', (_url, init) => {
                const { items } = JSON.parse(init.body);
                submitted(items.map((item: { metadataId: number }) => item.metadataId));
                return ok({ results: items.map(() => ({ ok: true })) });
            }],
        ]);

        render(<SmartMatchPage />);
        await screen.findByRole('button', { name: 'Accept All (3)' });
        expect(screen.getByText('Score: 0.90')).toBeTruthy();
        const control = screen.getByRole('combobox', { name: 'Min. score for Accept All' }) as HTMLSelectElement;
        expect(control.value).toBe('off');
        if (threshold !== 'off') fireEvent.change(control, { target: { value: threshold } });

        fireEvent.click(screen.getByRole('button', { name: `Accept All (${expectedIds.length})` }));
        await waitFor(() => expect(submitted).toHaveBeenCalledExactlyOnceWith(expectedIds));
        if (threshold !== 'off') expect(screen.getByText(weakSuggestion.name)).toBeTruthy();
    });
});

// #302 follow-ups: the review of PR #302 found three parts of the minimum score no test pinned (the
// choice kept for the next visit, a saved value that isn't a choice, the control locked while Accept
// All runs), and that a match the admin picked by hand was scored like a suggestion - so a low score
// made Accept All skip a row the admin had just matched on purpose.
describe('Smart Matcher — Accept All minimum score: kept choice, lock, hand picks (#302 follow-up)', () => {
    const THRESHOLD_KEY = 'omnibus-smartmatch-accept-all-threshold';
    const zagor = { ...RAW_ITEM, id: 'raw_WmFnb3I', name: 'Zagor 001', folderPath: '/unmatched/Zagor 001.cbz' };
    const zagorSuggestion = { ...SEARCH_RESULT, id: 77, name: 'Zagor Adventures' };
    const minScore = () => screen.getByRole('combobox', { name: 'Min. score for Accept All' }) as HTMLSelectElement;
    const cacheSuggestions = (data: Record<string, unknown>) =>
        sessionStorage.setItem('omnibus-smartmatch-suggestions-METRON', JSON.stringify({ ts: Date.now(), data }));
    // Each Accept All chunk's items, as sent.
    const submitted = vi.fn((_items: Array<Record<string, any>>) => {});
    const stubPage = (items: unknown[], bulk?: (url: string, init: any) => unknown) => stubFetchRouter([
        ['/api/admin/unmatched', () => ok(items)],
        ['/api/admin/config', () => ok({ settings: [{ key: 'primary_metadata_source', value: 'METRON' }] })],
        ['/api/admin/sweep', () => ok({})],
        ['/api/search', () => ok({ results: [SEARCH_RESULT], hasMore: false })],
        ['/api/issue-details', () => ok(VOLUME_DETAILS)],
        ['/api/library/match-series/bulk', bulk ?? ((_url, init) => {
            const { items: sent } = JSON.parse(init.body);
            submitted(sent);
            return ok({ results: sent.map(() => ({ ok: true })) });
        })],
    ]);

    beforeEach(() => {
        localStorage.clear();
        sessionStorage.clear();
        toast.mockClear();
        submitted.mockClear();
    });
    afterEach(() => vi.unstubAllGlobals());

    it('keeps the minimum score chosen for the next visit', async () => {
        stubPage([RAW_ITEM, zagor]);
        cacheSuggestions({ [RAW_ITEM.id]: SEARCH_RESULT, [zagor.id]: zagorSuggestion });
        const first = render(<SmartMatchPage />);
        await screen.findByRole('button', { name: 'Accept All (2)' });
        fireEvent.change(minScore(), { target: { value: '0.90' } });
        expect(localStorage.getItem(THRESHOLD_KEY)).toBe('0.90');
        first.unmount();

        render(<SmartMatchPage />);
        // The saved choice is applied, not only shown: the weak suggestion is out of Accept All.
        await screen.findByRole('button', { name: 'Accept All (1)' });
        expect(minScore().value).toBe('0.90');
    });

    it("ignores a saved value that isn't one of the choices", async () => {
        // Taken, 1.50 would hold back both rows (the best score here is 1.10).
        localStorage.setItem(THRESHOLD_KEY, '1.50');
        stubPage([RAW_ITEM, zagor]);
        cacheSuggestions({ [RAW_ITEM.id]: SEARCH_RESULT, [zagor.id]: zagorSuggestion });
        render(<SmartMatchPage />);
        await screen.findByRole('button', { name: 'Accept All (2)' });
        expect(minScore().value).toBe('off');
    });

    it('locks the control while Accept All runs, and frees it after', async () => {
        let release!: () => void;
        stubPage([RAW_ITEM], (_url, init) => new Promise(resolve => {
            const { items: sent } = JSON.parse(init.body);
            release = () => resolve({ ok: true, json: async () => ({ results: sent.map(() => ({ ok: true })) }) });
        }));
        cacheSuggestions({ [RAW_ITEM.id]: SEARCH_RESULT });
        render(<SmartMatchPage />);
        fireEvent.click(await screen.findByRole('button', { name: 'Accept All (1)' }));

        await waitFor(() => expect(minScore().disabled).toBe(true));
        release();
        await waitFor(() => expect(minScore().disabled).toBe(false));
    });

    it('accepts a match picked by hand whatever the minimum score, and says it was picked by hand', async () => {
        stubPage([zagor]);
        render(<SmartMatchPage />);
        await screen.findByText('Zagor 001');
        // Picked by hand: "Conan & Dragonero" for a file named "Zagor 001" scores far below 1.00.
        fireEvent.click(screen.getByRole('button', { name: /Search Match/ }));
        fireEvent.change(await screen.findByPlaceholderText('e.g. The Amazing Spider-Man'), { target: { value: 'Conan & Dragonero' } });
        fireEvent.click(screen.getByRole('button', { name: /^Search$/ }));
        fireEvent.click(await screen.findByText('Conan & Dragonero'));
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Series Selected' })));
        fireEvent.click(await screen.findByRole('button', { name: /Apply Match/ }));
        await waitFor(() => expect(screen.getByText(/· picked by hand$/)).toBeTruthy());

        fireEvent.change(minScore(), { target: { value: '1.00' } });
        fireEvent.click(await screen.findByRole('button', { name: 'Accept All (1)' }));

        await waitFor(() => expect(submitted).toHaveBeenCalledTimes(1));
        expect(submitted.mock.calls[0][0].map(item => item.metadataId)).toEqual([16180]);
    });

    it('marks a match picked by hand for the selected rows too', async () => {
        const tex = { ...RAW_ITEM, id: 'raw_VGV4', name: 'Tex 001', folderPath: '/unmatched/Tex 001.cbz' };
        stubPage([zagor, tex]);
        render(<SmartMatchPage />);
        await screen.findByText('Tex 001');
        fireEvent.click(screen.getByRole('button', { name: 'Select' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Select All' }));
        // The selection bar's Search Match (the rows' own are disabled while selecting).
        const barSearch = screen.getAllByRole('button', { name: /Search Match/ }).find(b => !(b as HTMLButtonElement).disabled)!;
        fireEvent.click(barSearch);
        fireEvent.change(await screen.findByPlaceholderText('e.g. The Amazing Spider-Man'), { target: { value: 'Conan & Dragonero' } });
        fireEvent.click(screen.getByRole('button', { name: /^Search$/ }));
        fireEvent.click(await screen.findByText('Conan & Dragonero'));
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Series Selected' })));
        fireEvent.click(await screen.findByRole('button', { name: /Apply Match/ }));
        await waitFor(() => expect(screen.getAllByText(/· picked by hand$/)).toHaveLength(2));

        fireEvent.change(minScore(), { target: { value: '1.00' } });
        fireEvent.click(await screen.findByRole('button', { name: 'Accept All (2)' }));

        await waitFor(() => expect(submitted).toHaveBeenCalledTimes(1));
        expect(submitted.mock.calls[0][0].map(item => item.metadataId)).toEqual([16180, 16180]);
    });

    it('keeps a hand pick through a page refresh, and never sends the mark with the match', async () => {
        localStorage.setItem(THRESHOLD_KEY, '1.00');
        stubPage([zagor]);
        cacheSuggestions({ [zagor.id]: { ...SEARCH_RESULT, pickedByHand: true } });
        render(<SmartMatchPage />);
        await screen.findByText(/· picked by hand$/);
        fireEvent.click(await screen.findByRole('button', { name: 'Accept All (1)' }));

        await waitFor(() => expect(submitted).toHaveBeenCalledTimes(1));
        const [sent] = submitted.mock.calls[0][0];
        expect(sent.metadataId).toBe(16180);
        expect(sent).not.toHaveProperty('pickedByHand');
    });

    it('a suggestion the scan found is still held to the minimum score', async () => {
        localStorage.setItem(THRESHOLD_KEY, '1.00');
        stubPage([RAW_ITEM, zagor]);
        cacheSuggestions({ [RAW_ITEM.id]: SEARCH_RESULT, [zagor.id]: zagorSuggestion });
        render(<SmartMatchPage />);
        await screen.findByRole('button', { name: 'Accept All (1)' });
        expect(screen.queryByText(/picked by hand/)).toBeNull();
    });
});

describe('Smart Matcher — Start Auto-Scan error handling (review of #231)', () => {
    beforeEach(() => {
        toast.mockClear();
        localStorage.clear();
        // The scan cache is session-scoped: a suggestion an earlier test cached for this same
        // series would make the scan skip it, so this test would never reach the search.
        sessionStorage.clear();
    });
    afterEach(() => vi.unstubAllGlobals());

    it('records a server error as ERROR, not NOT_FOUND, so it gets retried on the next scan', async () => {
        // FIX (review of #231): a 500 from /api/search used to fall through to `data.results || []`
        // — an empty list, identical to a genuine no-match — and get recorded as NOT_FOUND, which the
        // scan never retries. Routing a non-ok response through the catch block instead records
        // ERROR, which the next scan retries.
        stubFetchRouter([
            ['/api/admin/unmatched', () => ok([RAW_ITEM])],
            ['/api/admin/config', () => ok({
                settings: [{ key: 'primary_metadata_source', value: 'METRON' }],
            })],
            ['/api/admin/sweep', () => ok({})],
            ['/api/search', () => err(500, { error: 'Failed to fetch data' })],
        ]);

        render(<SmartMatchPage />);
        await screen.findByText('Conan & Dragonero 001');
        fireEvent.click(screen.getByRole('button', { name: /Start Auto-Scan/ }));

        await screen.findByText('Search failed. Rate limit hit?');
        expect(screen.queryByText('No confident match found.')).toBeNull();
    });

    it('retries an ERROR row on the next scan, but not a NOT_FOUND row', async () => {
        // The scan's 1.5 s pause between rows is real time otherwise: three of them made this test
        // flaky under a loaded full-suite run. Only that pause is collapsed, so waitFor's own
        // timeout below stays real.
        stubImmediateTimers(1500);
        const OTHER = { ...RAW_ITEM, id: 'raw_WmFnb3I', name: 'Zagor 001', folderPath: '/unmatched/Zagor 001.cbz' };
        const searches: string[] = [];
        stubFetchRouter([
            ['/api/admin/unmatched', () => ok([RAW_ITEM, OTHER])],
            ['/api/admin/config', () => ok({
                settings: [{ key: 'primary_metadata_source', value: 'METRON' }],
            })],
            ['/api/admin/sweep', () => ok({})],
            ['/api/search', (u) => {
                searches.push(u);
                // Conan errors; Zagor genuinely has nothing on the provider.
                return u.includes('Conan') ? err(500, { error: 'Failed to fetch data' }) : ok({ results: [], hasMore: false });
            }],
        ]);

        render(<SmartMatchPage />);
        await screen.findByText('Conan & Dragonero 001');
        const start = () => fireEvent.click(screen.getByRole('button', { name: /Start Auto-Scan/ }));

        start();
        // The scan pauses 1.5 s between rows, so these waits outlast the default 1 s.
        const slow = { timeout: 5000 };
        await screen.findByText('Search failed. Rate limit hit?', {}, slow);
        await screen.findByText('No confident match found.', {}, slow);
        await screen.findByRole('button', { name: /Start Auto-Scan/ }, slow);
        expect(searches).toHaveLength(2);

        searches.length = 0;
        start();
        await waitFor(() => expect(searches).toHaveLength(1), slow);
        await screen.findByRole('button', { name: /Start Auto-Scan/ }, slow);
        expect(searches).toHaveLength(1);
        expect(searches[0]).toContain('Conan');
    });
});
