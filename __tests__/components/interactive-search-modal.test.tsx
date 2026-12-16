// @vitest-environment jsdom
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { InteractiveSearchModal } from '@/components/interactive-search-modal';

// Mock the toaster to prevent UI rendering crashes
vi.mock('@/components/ui/use-toast', () => ({
    useToast: () => ({ toast: vi.fn() })
}));

describe('Component: InteractiveSearchModal', () => {
    beforeEach(() => {
        // Mock the search API endpoint returning empty results
        global.fetch = vi.fn().mockResolvedValue({ 
            json: async () => ({ prowlarr: [], getcomics: [] }) 
        });
        
        // Radix UI Dialog requires ResizeObserver and PointerEvent polyfills in JSDOM
        global.ResizeObserver = vi.fn().mockImplementation(() => ({
            observe: vi.fn(),
            unobserve: vi.fn(),
            disconnect: vi.fn(),
        }));
        window.PointerEvent = class PointerEvent extends Event {} as any;
    });

    it('should optimize the initial query by stripping subtitles and appending the year', async () => {
        const comicData = {
            cvId: 123,
            year: '1988',
            publisher: 'DC Comics',
            image: '',
            type: 'volume' as const
        };

        render(
            <InteractiveSearchModal
                isOpen={true}
                onClose={vi.fn()}
                initialQuery="Batman: The Killing Joke (1988)"
                comicData={comicData}
            />
        );

        // The search box should have aggressively stripped the subtitle and isolated the year
        const searchInput = screen.getByRole('textbox');
        
        // Wrap in waitFor to account for state updates in useEffect
        await waitFor(() => {
            expect(searchInput).toHaveValue('Batman 1988');
        });
    });
    
    it('should use the raw (unpadded) issue number during optimization', async () => {
        const comicData = {
            cvId: 123,
            year: '2016',
            publisher: 'DC Comics',
            image: '',
            type: 'issue' as const
        };

        render(
            <InteractiveSearchModal
                isOpen={true}
                onClose={vi.fn()}
                initialQuery="Batman Issue #1"
                comicData={comicData}
            />
        );

        // Base name is "Batman", issue "1" stays "1" (NOT "001" — GetComics titles use "#1", so a
        // zero-padded query returns no hits), year "2016".
        const searchInput = screen.getByRole('textbox');

        // Wrap in waitFor to account for state updates in useEffect
        await waitFor(() => {
            expect(searchInput).toHaveValue('Batman 1 2016');
        });
    });

    // beta.057: the search says when GetComics is rate limiting us, and the dialog shows it.
    it("shows the search's notice about a paused GetComics", async () => {
        global.fetch = vi.fn().mockResolvedValue({
            json: async () => ({ prowlarr: [], getcomics: [], notice: 'GetComics is rate limiting searches, so its results may be missing. The pause ends in about 20 minutes.' }),
        });
        render(<InteractiveSearchModal isOpen={true} onClose={vi.fn()} initialQuery="Batman" comicData={{ cvId: 1, year: '2016', publisher: 'DC Comics', image: '', type: 'issue' as const }} />);
        await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('GetComics is rate limiting searches'));
    });

    it('shows no notice when the search sends none', async () => {
        render(<InteractiveSearchModal isOpen={true} onClose={vi.fn()} initialQuery="Batman" comicData={{ cvId: 1, year: '2016', publisher: 'DC Comics', image: '', type: 'issue' as const }} />);
        await waitFor(() => expect(global.fetch).toHaveBeenCalled());
        expect(screen.queryByText(/rate limiting/)).toBeNull();
    });
});

