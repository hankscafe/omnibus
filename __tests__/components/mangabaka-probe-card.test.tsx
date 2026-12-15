// @vitest-environment jsdom
// v1.4.12-beta.053: Settings → Discovery's MangaBaka coverage check asks about each series in turn and sums it up.
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast }) }));

import { MangaBakaProbeCard } from '@/components/mangabaka-probe-card';

const found = {
    seriesId: 's1', name: 'Chainsaw Man', status: 'found', baka: { id: 1677, title: 'Chainsaw Man', url: 'https://mangabaka.org/1677' },
    editions: 3, englishEditions: 3, english: { id: 'c', title: null, language: 'en', publisher: 'SHONEN JUMP', edition: 'Standard Edition', medium: 'paperback', volumes: 23 },
    works: { total: 23, looked: 23, withDate: 23, withIsbn: 23, withCover: 0, first: null }, missing: [],
};

describe('MangaBakaProbeCard', () => {
    let posted: string[];
    beforeEach(() => {
        posted = [];
        toast.mockReset();
        global.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
            if (!init) return { ok: true, json: async () => ({ manga: 3, linked: 2, limit: 25, series: [{ id: 's1', name: 'Chainsaw Man' }, { id: 's2', name: 'Berserk' }, { id: 's3', name: 'Naruto' }] }) };
            const { seriesId } = JSON.parse(String(init.body));
            posted.push(seriesId);
            if (seriesId === 's1') return { ok: true, json: async () => ({ finding: found }) };
            if (seriesId === 's2') return { ok: true, json: async () => ({ finding: { seriesId: 's2', name: 'Berserk', status: 'paused', retryAfterS: 10 } }) };
            return { ok: true, json: async () => ({ finding: { seriesId: 's3', name: 'Naruto', status: 'not_found' } }) };
        }) as never;
    });

    it('asks nothing until clicked, then each series in turn, and stops when MangaBaka asks it to wait', async () => {
        render(<MangaBakaProbeCard />);
        expect(global.fetch).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText('Check MangaBaka coverage'));
        await waitFor(() => expect(screen.getByText(/asked us to wait 10 s, so the check stopped/)).toBeInTheDocument());
        expect(posted).toEqual(['s1', 's2']);
        expect(screen.getByText(/1 checked · 1 on MangaBaka · 1 with an English edition \(1 in print\) · 1 with volume dates · 1 with ISBNs · 0 with covers/)).toBeInTheDocument();
        expect(screen.getByText(/English: SHONEN JUMP · Standard Edition · paperback · 23 volumes - of the first 23: 23 dated, 23 with an ISBN, 0 with a cover/)).toBeInTheDocument();
    });

    it('says so when no manga series has a MangaUpdates link', async () => {
        global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ manga: 4, linked: 0, limit: 25, series: [] }) })) as never;
        render(<MangaBakaProbeCard />);
        fireEvent.click(screen.getByText('Check MangaBaka coverage'));
        await waitFor(() => expect(screen.getByText('None of your 4 manga series has a MangaUpdates link yet.')).toBeInTheDocument());
    });

    it('copies the whole report', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.assign(navigator, { clipboard: { writeText } });
        render(<MangaBakaProbeCard />);
        fireEvent.click(screen.getByText('Check MangaBaka coverage'));
        await waitFor(() => expect(screen.getByText('Copy report')).toBeInTheDocument());
        fireEvent.click(screen.getByText('Copy report'));
        await waitFor(() => expect(writeText).toHaveBeenCalled());
        const report = JSON.parse(writeText.mock.calls[0][0]);
        expect(report.summary).toMatchObject({ checked: 1, found: 1, withEnglish: 1 });
        expect(report.findings.map((f: { seriesId: string }) => f.seriesId)).toEqual(['s1', 's2']);
    });
});
