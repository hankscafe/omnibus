// @vitest-environment jsdom
// v1.4.12-beta.049: a manga's other names under the search box (its MangaUpdates link). Harness from
// smart-match-page-search.test.tsx's Search Match (#199 round 2, concept by CapitanoNemo78): the Smart Matcher's manual match is
// search-first — type a series name, pick from the provider's results — with the classic
// exact-ID lookup demoted to an "advanced" disclosure, not removed. These tests drive the REAL
// page in jsdom and pin the new wiring end to end: dialog copy, /api/search call shape, result
// rows, pick → volume resolution → Issue Mapping auto-fill (exact issue id from the file's
// number), Load more pagination, and the fallback ID path routing through the same resolver.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { ok, stubFetchRouter } from '../../helpers/fetch';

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

const SERIES_ITEM = {
    id: 'ser_1', name: 'Shingeki no Kyojin', year: 2012, folderPath: '/unmatched/Shingeki no Kyojin', matchState: 'UNMATCHED', isIgnored: false,
    isManga: true, mangaLinkBy: 'AUTO',
    mangaInfo: JSON.stringify({ v: 1, title: 'Shingeki no Kyojin', associated: ['Attack on Titan', '進撃の巨人'], publishers: { original: [], english: [] } }),
};

let searchCalls: string[] = [];

const openFor = async (item: Record<string, unknown>) => {
    stubFetchRouter([
        ['/api/admin/unmatched', () => ok([item])],
        ['/api/admin/config', () => ok({ settings: [{ key: 'primary_metadata_source', value: 'COMICVINE' }, { key: 'folder_naming_pattern', value: '{Series}' }] })],
        ['/api/admin/sweep', () => ok({})],
        ['/api/admin/match-prefill', () => ok({ hasContent: false, prefill: null })],
        ['/api/search', (u) => { searchCalls.push(u); return ok({ results: [], hasMore: false }); }],
    ]);
    render(<SmartMatchPage />);
    await screen.findByText('Shingeki no Kyojin');
    fireEvent.click(screen.getAllByRole('button', { name: /Search Match/ })[0]);
    await screen.findByPlaceholderText('e.g. The Amazing Spider-Man');
};

describe('Smart Matcher - also known as (beta.049)', () => {
    beforeEach(() => {
        searchCalls = [];
        toast.mockClear();
        localStorage.clear();
        sessionStorage.clear();
    });
    afterEach(() => vi.unstubAllGlobals());

    it("offers a manga's Latin-script other names, and one click searches by it", async () => {
        await openFor(SERIES_ITEM);
        const chip = screen.getByRole('button', { name: 'Attack on Titan' });
        expect(screen.queryByRole('button', { name: '進撃の巨人' })).toBeNull();
        fireEvent.click(chip);
        await waitFor(() => expect(searchCalls.some(u => u.includes('q=Attack%20on%20Titan'))).toBe(true));
        expect(screen.getByDisplayValue('Attack on Titan')).toBeTruthy();
    });

    it('offers nothing for a comic', async () => {
        await openFor({ ...SERIES_ITEM, isManga: false });
        expect(screen.queryByTestId('also-known-as')).toBeNull();
    });
});
