// @vitest-environment jsdom
// v1.4.12-beta.048: the series page's Manga info card, credited to MangaUpdates.
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { MangaInfoCard } from '@/components/manga-info-card';
import type { MangaInfoView } from '@/lib/manga-info';

const info: MangaInfoView = {
    title: 'Berserk', url: 'https://www.mangaupdates.com/series/x/berserk', associated: ['ベルセルク', 'Berserk (Deluxe)'], type: 'Manga', year: 1989,
    status: '42 Volumes (Ongoing)', completed: false, licensed: true, genres: ['Action', 'Seinen'], authors: ['MIURA Kentarou'], artists: ['Studio Gaga'],
    originalPublishers: ['Hakusensha'], englishPublishers: [{ name: 'Dark Horse', notes: 'Deluxe Edition' }], description: null,
};

describe('MangaInfoCard', () => {
    it("shows what MangaUpdates says, and credits it with a link", () => {
        render(<MangaInfoCard isManga info={info} />);
        expect(screen.getByText('Manga, 1989')).toBeInTheDocument();
        expect(screen.getByText('42 Volumes (Ongoing) · licensed in English')).toBeInTheDocument();
        expect(screen.getByText('MIURA Kentarou')).toBeInTheDocument();
        expect(screen.getByText('Studio Gaga')).toBeInTheDocument();
        expect(screen.getByText('Hakusensha')).toBeInTheDocument();
        expect(screen.getByText('Dark Horse (Deluxe Edition)')).toBeInTheDocument();
        expect(screen.getByText('ベルセルク · Berserk (Deluxe)')).toBeInTheDocument();
        expect(screen.getByText('Seinen')).toBeInTheDocument();
        const credit = screen.getByRole('link', { name: /MangaUpdates/ });
        expect(credit).toHaveAttribute('href', 'https://www.mangaupdates.com/series/x/berserk');
        expect(credit).toHaveAttribute('rel', 'noopener noreferrer');
    });

    it('still credits MangaUpdates with no link, and leaves out what it lacks', () => {
        render(<MangaInfoCard isManga info={{ ...info, url: null, artists: [], associated: [], englishPublishers: [] }} />);
        expect(screen.getByText(/Data from/)).toHaveTextContent('Data from MangaUpdates');
        expect(screen.queryByRole('link')).toBeNull();
        expect(screen.queryByText('Art')).toBeNull();
        expect(screen.queryByText('Also known as')).toBeNull();
    });

    // beta.056: the card decides for itself whether it shows.
    it('shows nothing for a comic, even with MangaUpdates info left from a past manga flag', () => {
        const { container } = render(<MangaInfoCard isManga={false} info={info} />);
        expect(container).toBeEmptyDOMElement();
    });

    it('shows nothing for a manga series with no MangaUpdates info', () => {
        const { container } = render(<MangaInfoCard isManga info={null} />);
        expect(container).toBeEmptyDOMElement();
    });
});
