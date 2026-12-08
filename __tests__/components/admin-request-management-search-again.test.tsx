// @vitest-environment jsdom
// Needs Review slice: "Search again (skip this release)" in Request Management. A request that needs
// review got a download that wasn't its issue, or one that never reached the library, and nothing on
// the page moved it on: Retry fetches the same link again. This blocks the release it got and searches
// again (PATCH /api/admin/requests, action search_again). Only a request that needs review offers it.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { err, ok, stubFetchRouter } from '../helpers/fetch';

const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('@/components/interactive-search-modal', () => ({ InteractiveSearchModal: () => null }));

import { AdminRequestManagement } from '@/components/admin-request-management';

const TITLE = 'Search again (skip this release)';
const row = (id: string, status: string, name: string, createdAt: string) => ({
    id, status, activeDownloadName: name, seriesName: name, userName: 'reader', volumeId: '101', metadataSource: 'COMICVINE',
    createdAt, updatedAt: '2026-10-21T12:00:00.000Z', retryCount: 0,
});
const ROWS = [
    row('r_review', 'NEEDS_REVIEW', 'Batman 037 (2016) (Digital)', '2026-10-24T12:00:00.000Z'),
    row('r_stalled', 'STALLED', 'Spawn #360', '2026-10-23T12:00:00.000Z'),
    row('r_failed', 'FAILED', 'X-Men #5', '2026-10-22T12:00:00.000Z'),
    row('r_done', 'COMPLETED', 'Saga #61', '2026-10-21T12:00:00.000Z'),
];

let fetchMock: ReturnType<typeof stubFetchRouter>;
let answer: () => unknown;
const patches = () => fetchMock.mock.calls
    .filter(([, init]) => init?.method === 'PATCH')
    .map(([, init]) => JSON.parse(init.body));
const gets = () => fetchMock.mock.calls.filter(([, init]) => !init?.method || init.method === 'GET').length;

beforeEach(() => {
    toast.mockClear();
    answer = () => ok({ success: true, searching: 1, skipped: [] });
    fetchMock = stubFetchRouter([
        ['/api/admin/requests', (_url, init) => init?.method === 'PATCH' ? answer() : ok(ROWS)],
    ]);
});

const tableRow = (name: string) => screen.getAllByText(name).map(el => el.closest('tr')).find(Boolean) as HTMLElement;
const card = (name: string) => screen.getAllByText(name).map(el => el.closest('div.p-4')).find(Boolean) as HTMLElement;

describe('Request Management: Search again (skip this release)', () => {
    it('offers it only on a request that needs review, in the table and on the phone cards', async () => {
        await act(async () => { render(<AdminRequestManagement />); });

        expect(within(tableRow('Batman 037 (2016) (Digital)')).getByTitle(TITLE)).toBeTruthy();
        expect(within(card('Batman 037 (2016) (Digital)')).getByTitle(TITLE)).toBeTruthy();
        for (const name of ['Spawn #360', 'X-Men #5', 'Saga #61']) {
            expect(within(tableRow(name)).queryByTitle(TITLE)).toBeNull();
            expect(within(card(name)).queryByTitle(TITLE)).toBeNull();
        }
    });

    it('asks for a new search for that request, says so, and reads the list again', async () => {
        await act(async () => { render(<AdminRequestManagement />); });
        const before = gets();

        await act(async () => { fireEvent.click(within(tableRow('Batman 037 (2016) (Digital)')).getByTitle(TITLE)); });

        expect(patches()).toEqual([{ action: 'search_again', ids: ['r_review'] }]);
        expect(toast).toHaveBeenCalledWith(expect.objectContaining({
            title: 'Searching again',
            description: expect.stringContaining('Batman 037 (2016) (Digital)'),
        }));
        expect(gets()).toBeGreaterThan(before);
    });

    it("says why when the request can't be searched again", async () => {
        answer = () => err(409, { error: 'Only a request that needs review can be searched again here.' });
        await act(async () => { render(<AdminRequestManagement />); });

        await act(async () => { fireEvent.click(within(card('Batman 037 (2016) (Digital)')).getByTitle(TITLE)); });

        expect(toast).toHaveBeenCalledWith(expect.objectContaining({
            title: "Couldn't search again",
            description: 'Only a request that needs review can be searched again here.',
            variant: 'destructive',
        }));
    });
});
