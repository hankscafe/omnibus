// @vitest-environment jsdom
// 15D: the series page lists the run, its annuals and its collected editions, and the same number is
// in several of them. A request says which lane it was asked from (the row's own isAnnual and
// attached volume), so nothing downstream takes a request for Annual #1 for the run's #1.
import '@testing-library/jest-dom';
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ok, stubFetchRouter } from '../../helpers/fetch';

vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
const sessionState = vi.hoisted(() => ({ data: { user: { id: 'u1', role: 'ADMIN' } }, status: 'authenticated' }));
vi.mock('next-auth/react', () => ({ useSession: () => sessionState }));
const params = new URLSearchParams('path=/lib/DC Comics/Batman (2016)');
vi.mock('next/navigation', () => ({
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
    useSearchParams: () => params,
}));
global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
window.HTMLElement.prototype.scrollIntoView = vi.fn();

import SeriesPage from '@/app/library/series/page';

const FOLDER = '/lib/DC Comics/Batman (2016)';
const row = (id: string, n: string, over: Record<string, unknown> = {}) => ({
    id, cvId: 9000 + Number(n), name: `Batman #${n}`, isAnnual: false, isSpecial: false, specialName: null,
    attachedVolumeId: null, attachmentName: null, releaseDate: null, isCollected: false, collectionName: null, collectionId: null,
    coversIssues: null, parsedNum: Number(n), number: n, fullPath: null, coverUrl: null,
    writers: [], artists: [], characters: [], genres: [], storyArcs: [], isRead: false, readProgress: 0, isUnmatched: false, ...over,
});
const settle = async () => { await act(async () => { await new Promise(r => setTimeout(r, 25)); }); };

describe('Series page: the lane a request is for (15D)', () => {
    let asked: Record<string, unknown>[];

    beforeEach(async () => {
        localStorage.clear();
        asked = [];
        stubFetchRouter([
            ['/api/library/series?', () => ok({
                id: 's1', seriesName: 'Batman', coverUrl: null, cvId: 796, metadataId: '796', metadataSource: 'COMICVINE', path: FOLDER,
                publisher: 'DC Comics', year: 2016, matchState: 'MATCHED', downloadedIssues: [],
                missingIssues: [
                    row('run2', '2'),
                    row('ann1', '1', { name: 'Batman Annual #1', isAnnual: true, attachedVolumeId: 'av_96', attachmentName: "Batman '96" }),
                ],
                collectedEditions: [],
                missingCollectedEditions: [
                    row('owls', '1', { name: 'Batman: The Court of Owls', isCollected: true, collectionName: 'Batman TPB', attachedVolumeId: 'av_owls', collectionId: 'av_owls' }),
                    // #239: a book of an edition kept as its own series - its edition is its shelf's id.
                    row('kept', '2', { name: 'Batman: The City of Owls', isCollected: true, collectionName: 'Batman TPB', collectionId: 'av_owls' }),
                ],
                specials: [], missingSpecials: [], duplicates: [], coveredIssues: [],
            })],
            ['/api/request', (_u: string, init?: { body?: string }) => { asked.push(JSON.parse(String(init?.body))); return ok({ success: true }); }],
            ['/api/library/issue?', () => ok({})],
            ['/api/admin/config', () => ok({ settings: [] })],
            ['/api/reviews', () => ok({ reviews: [], avgRating: '0.0', total: 0 })],
        ]);
        await act(async () => { render(<SeriesPage />); });
        await settle();
    });

    it("sends each row's lane with its request", async () => {
        for (const button of screen.getAllByRole('button', { name: /^Request$/ })) {
            await act(async () => { fireEvent.click(button); });
            await settle();
        }

        const byName = Object.fromEntries(asked.map(b => [b.name, { isAnnual: b.isAnnual, attachedVolumeId: b.attachedVolumeId, issueNumber: b.issueNumber, cvId: b.cvId }]));
        expect(byName).toEqual({
            'Batman #2': { isAnnual: false, attachedVolumeId: null, issueNumber: '2', cvId: '796' },
            'Batman Annual #1': { isAnnual: true, attachedVolumeId: 'av_96', issueNumber: '1', cvId: '796' },
            'Batman: The Court of Owls': { isAnnual: false, attachedVolumeId: 'av_owls', issueNumber: '1', cvId: '796' },
            'Batman: The City of Owls': { isAnnual: false, attachedVolumeId: 'av_owls', issueNumber: '2', cvId: '796' },
        });
    });
});
