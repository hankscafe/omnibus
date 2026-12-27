// @vitest-environment jsdom
// 15C: a loose file's Accept in the Smart Matcher asks which open requests the file fulfils. The
// requests of the volume it matched are listed, the ones for the file's number ticked; a search
// finds any other open request, and a request with no series (a MyAnimeList import) is offered as
// it is. The ticked ones go to match-series as `requestIds`, which closes them with the match.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { ok, err, stubFetchRouter } from '../../helpers/fetch';
import { autoScan } from '../../helpers/smart-match-scan';

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('next-auth/react', () => ({
    useSession: () => ({ data: { user: { id: 'admin_1', role: 'ADMIN' } }, status: 'authenticated' }),
}));
vi.mock('next/navigation', () => ({
    useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
    useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/logger', () => ({ Logger: { log: vi.fn() } }));
vi.mock('@/components/smart-match-metadata-dialog', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('@/components/smart-match-metadata-dialog');
    return { ...actual, default: () => null };
});
vi.mock('@/components/page-manager-modal', () => ({ default: () => null }));

import SmartMatchPage from '@/app/admin/smart-match/page';

const CONFIG = ok({
    settings: [
        { key: 'metron_user', value: 'u' }, { key: 'metron_pass', value: 'p' },
        { key: 'primary_metadata_source', value: 'METRON' },
        { key: 'folder_naming_pattern', value: '{Publisher}/{Series} ({Year})' },
    ],
});
const RAW = { id: 'raw_conan', name: 'Conan & Dragonero 001', folderPath: '/unmatched/Conan & Dragonero 001.cbz', isRawFile: true };
const FOLDER = { id: 's_zagor', name: 'Conan & Dragonero', year: 2026, publisher: null, folderPath: '/library/Conan & Dragonero', matchState: 'UNMATCHED', isIgnored: false };
const SUGGESTION = {
    id: 16180, name: 'Conan & Dragonero', year: 2026, publisher: 'Sergio Bonelli Editore',
    count: 5, image: null, description: '', metadataSource: 'COMICVINE',
};

const req = (id: string, name: string, over: Record<string, unknown> = {}) => ({
    id, name, status: 'NOT_FOUND', userName: 'nicolas', issueNumber: null,
    titleLevel: false, forSeries: false, numberMatches: false, ...over,
});
const OPEN = [
    req('r_1', 'Conan & Dragonero #1', { issueNumber: '1', forSeries: true, numberMatches: true }),
    req('r_2', 'Conan & Dragonero #2', { issueNumber: '2', forSeries: true, status: 'PENDING', userName: 'adam' }),
    req('r_naruto', 'Naruto', { titleLevel: true, status: 'PENDING' }),
    req('r_saga', 'Saga #61', { issueNumber: '61', userName: 'adam' }),
    req('r_owls', 'Batman: The Court of Owls', { issueNumber: '1' }),
];

let bodies: any[];
let asked: string[];

const setup = async (opts: { unmatched?: unknown[]; open?: () => any; match?: (body: any) => any; suggestion?: Record<string, unknown> } = {}) => {
    // Radix Dialog polyfills for jsdom (the set folder-collision-dialog.test.tsx installs).
    (global as any).ResizeObserver = vi.fn().mockImplementation(() => ({ observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() }));
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    window.HTMLElement.prototype.hasPointerCapture = vi.fn();
    window.HTMLElement.prototype.releasePointerCapture = vi.fn();
    stubFetchRouter([
        ['/api/admin/unmatched', () => ok(opts.unmatched ?? [RAW])],
        ['/api/admin/config', () => CONFIG],
        ['/api/admin/sweep', () => ok({})],
        ['/api/admin/match-prefill', () => ok({ hasContent: false, prefill: null })],
        ['/api/search', () => ok({ results: [{ ...SUGGESTION, ...opts.suggestion }], hasMore: false })],
        ['/api/admin/requests/open', (u) => { asked.push(u); return opts.open ? opts.open() : ok({ requests: OPEN }); }],
        ['/api/library/match-series', (_u, init) => {
            const body = JSON.parse(init.body);
            bodies.push(body);
            return opts.match ? opts.match(body) : ok({ success: true, conflicts: 0, newPath: '/comics/x', metadataId: '16180', requestsClosed: body.requestIds?.length ?? 0 });
        }],
    ]);
    render(<SmartMatchPage />);
    await screen.findByText(((opts.unmatched ?? [RAW])[0] as { name: string }).name);
    await autoScan(toast);
    await screen.findByText('Sergio Bonelli Editore • 2026');
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
};

const picker = () => screen.findByRole('dialog', { name: /Close requests with this match/ });
const box = (name: string) => screen.getByRole('checkbox', { name: `Close ${name}` });

beforeEach(() => {
    toast.mockClear();
    localStorage.clear();
    sessionStorage.clear();
    bodies = [];
    asked = [];
});
afterEach(() => vi.unstubAllGlobals());

describe("Smart Matcher - a loose file's Accept asks which requests it fulfils (15C)", () => {
    it("asks for the matched volume's open requests with the file's number, and ticks the ones for that number", async () => {
        await setup();

        const dialog = await picker();
        expect(asked).toHaveLength(1);
        const q = new URL(asked[0], 'http://localhost').searchParams;
        expect([q.get('metadataSource'), q.get('volumeId'), q.get('number'), q.get('annual')]).toEqual(['COMICVINE', '16180', '1', '0']);

        expect(box('Conan & Dragonero #1').getAttribute('aria-checked')).toBe('true');
        expect(box('Conan & Dragonero #2').getAttribute('aria-checked')).toBe('false');
        // A request with no series is offered as it is, unticked; the rest wait for a search.
        expect(box('Naruto').getAttribute('aria-checked')).toBe('false');
        expect(within(dialog).queryByText('Saga #61')).toBeNull();
        expect(bodies).toHaveLength(0);

        fireEvent.click(within(dialog).getByRole('button', { name: 'Accept and close 1 request' }));

        await waitFor(() => expect(bodies).toHaveLength(1));
        expect(bodies[0].requestIds).toEqual(['r_1']);
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
            title: 'Matched Successfully!', description: expect.stringContaining('Closed 1 open request.'),
        })));
        await waitFor(() => expect(screen.queryByText('Conan & Dragonero 001')).toBeNull());
    });

    // 15C pre-tick by lane: the server ticks the requests of the lane the file lands in, so the page
    // says whether the file is an annual - by its name, as the match reads it.
    it("says the file is an annual when its name says so, so an annual's requests are the ones ticked", async () => {
        const annual = { ...RAW, id: 'raw_conan_annual', name: 'Conan & Dragonero Annual 001', folderPath: '/unmatched/Conan & Dragonero Annual 001.cbz' };
        await setup({ unmatched: [annual] });

        await picker();
        const q = new URL(asked[0], 'http://localhost').searchParams;
        expect([q.get('number'), q.get('annual')]).toEqual(['1', '1']);
    });

    it('reads "Annual" in a series that is itself an annual as its name, not an annual of it', async () => {
        const file = { ...RAW, id: 'raw_conan_annual', name: 'Conan & Dragonero Annual 001', folderPath: '/unmatched/Conan & Dragonero Annual 001.cbz' };
        await setup({ unmatched: [file], suggestion: { name: 'Conan & Dragonero Annual' } });

        await picker();
        expect(new URL(asked[0], 'http://localhost').searchParams.get('annual')).toBe('0');
    });

    it('sends what the admin ticks: another of the volume\'s, one with no series, one found by a search', async () => {
        await setup();
        const dialog = await picker();

        // The search looks past what is listed already: the volume's own aren't "another request".
        fireEvent.change(within(dialog).getByPlaceholderText('Find another request by name or requester'), { target: { value: 'conan' } });
        expect(within(dialog).getByText('No other open request matches.')).toBeTruthy();

        fireEvent.click(box('Conan & Dragonero #1'));
        fireEvent.click(box('Conan & Dragonero #2'));
        fireEvent.click(box('Naruto'));
        fireEvent.change(within(dialog).getByPlaceholderText('Find another request by name or requester'), { target: { value: 'ADAM' } });
        // By requester: adam's other request; the volume's own stay listed above, not repeated.
        expect(within(dialog).getByText('Saga #61')).toBeTruthy();
        expect(within(dialog).queryByText('Batman: The Court of Owls')).toBeNull();
        fireEvent.change(within(dialog).getByPlaceholderText('Find another request by name or requester'), { target: { value: 'owls' } });
        fireEvent.click(box('Batman: The Court of Owls'));
        // A ticked find stays listed when the search moves on.
        fireEvent.change(within(dialog).getByPlaceholderText('Find another request by name or requester'), { target: { value: '' } });
        expect(box('Batman: The Court of Owls').getAttribute('aria-checked')).toBe('true');

        fireEvent.click(within(dialog).getByRole('button', { name: 'Accept and close 3 requests' }));

        await waitFor(() => expect(bodies).toHaveLength(1));
        expect([...bodies[0].requestIds].sort()).toEqual(['r_2', 'r_naruto', 'r_owls']);
    });

    it('accepts with none ticked, closing only what the match closes on its own', async () => {
        await setup();
        const dialog = await picker();

        fireEvent.click(box('Conan & Dragonero #1'));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Accept' }));

        await waitFor(() => expect(bodies).toHaveLength(1));
        expect(bodies[0].requestIds).toBeUndefined();
    });

    it('Cancel matches nothing, and the card stays', async () => {
        await setup();
        const dialog = await picker();

        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(bodies).toHaveLength(0);
        expect(screen.getByText('Conan & Dragonero 001')).toBeTruthy();
    });

    it('matches at once when no request of the volume and none without a series is open', async () => {
        await setup({ open: () => ok({ requests: [OPEN[3], OPEN[4]] }) });

        await waitFor(() => expect(bodies).toHaveLength(1));
        expect(bodies[0].requestIds).toBeUndefined();
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it("matches at once when the open requests can't be read", async () => {
        await setup({ open: () => err(500, { error: 'Fetch Failed' }) });

        await waitFor(() => expect(bodies).toHaveLength(1));
        expect(bodies[0].requestIds).toBeUndefined();
    });

    it("never asks on a folder's Accept", async () => {
        await setup({ unmatched: [FOLDER] });

        await waitFor(() => expect(bodies).toHaveLength(1));
        expect(asked).toHaveLength(0);
        expect(bodies[0].requestIds).toBeUndefined();
    });

    it('keeps the picks through the folder-collision question, and the toast says what closed', async () => {
        await setup({
            match: (body) => body.collision?.mode === 'attach'
                ? ok({
                    success: true, conflicts: 0, newPath: '/comics/Pub/Conan (2026)', metadataId: '16180', requestsClosed: 2,
                    attachedTo: { id: 's1', name: 'Conan', folderPath: '/comics/Pub/Conan (2026)' }, moved: 1,
                })
                : err(409, {
                    error: 'already belongs to Conan',
                    collision: {
                        seriesId: 's1', seriesName: 'Conan', year: 2026, publisher: 'Pub', metadataSource: 'COMICVINE', metadataId: '1',
                        folderPath: '/comics/Pub/Conan (2026)', suggestedFolderName: 'Conan (2026) (2)', volumeName: 'Conan & Dragonero', volumeYear: 2026,
                    },
                }),
        });
        const dialog = await picker();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Accept and close 1 request' }));

        fireEvent.click(await screen.findByRole('button', { name: /Add it to Conan as a collected edition/ }));

        await waitFor(() => expect(bodies).toHaveLength(2));
        expect(bodies[1]).toMatchObject({ collision: { mode: 'attach' }, requestIds: ['r_1'] });
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
            title: 'Added as a collected edition', description: expect.stringContaining('Closed 2 open requests.'),
        })));
    });
});
