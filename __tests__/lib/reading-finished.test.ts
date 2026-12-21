import { describe, it, expect } from 'vitest';
import { isFinishedAt, FINISHED_SLACK_PAGES, SHORT_FILE_PAGES } from '@/lib/reading-finished';

// beta.061: the web reader's "finished" rule. A short file used to be finished on the page it
// opens at, so opening a 1-2 page file marked it read about two seconds later.
describe('isFinishedAt', () => {
    it('keeps the two-page slack for a long issue', () => {
        expect(FINISHED_SLACK_PAGES).toBe(2);
        expect(isFinishedAt(97, 100)).toBe(false);
        expect(isFinishedAt(98, 100)).toBe(true);
        expect(isFinishedAt(99, 100)).toBe(true);
        expect(isFinishedAt(0, 100)).toBe(false);
    });

    it('treats a 4-page file as long (the slack applies)', () => {
        expect(SHORT_FILE_PAGES).toBe(3);
        expect(isFinishedAt(1, 4)).toBe(false);
        expect(isFinishedAt(2, 4)).toBe(true);
    });

    it('never finishes a 1-3 page file on the page it opens at', () => {
        expect(isFinishedAt(0, 1)).toBe(false);
        expect(isFinishedAt(0, 2)).toBe(false);
        expect(isFinishedAt(0, 3)).toBe(false);
    });

    it('finishes a short file only on its last page', () => {
        expect(isFinishedAt(1, 2)).toBe(true);
        expect(isFinishedAt(1, 3)).toBe(false);
        expect(isFinishedAt(2, 3)).toBe(true);
    });

    it('always counts a save past the last page (Mark as Read, Next Issue, the series toggle)', () => {
        expect(isFinishedAt(1, 1)).toBe(true);
        expect(isFinishedAt(2, 2)).toBe(true);
        expect(isFinishedAt(3, 3)).toBe(true);
        expect(isFinishedAt(100, 100)).toBe(true);
        expect(isFinishedAt(0, 0)).toBe(true);
    });

    it('never finishes on a page that isn\'t a number', () => {
        expect(isFinishedAt(NaN, 2)).toBe(false);
        expect(isFinishedAt(0, NaN)).toBe(false);
    });
});
