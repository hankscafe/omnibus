import { describe, expect, it } from 'vitest';
import { ORPHAN_DESTINATION_NOTE, describeMoveOrphanReply } from '@/lib/diagnostics-move-result';

describe('describeMoveOrphanReply', () => {
    it('keeps the row and explains the retained original', () => {
        const outcome = describeMoveOrphanReply({ originalRetained: true, scanAccepted: true });
        expect(outcome.keepRow).toBe(true);
        expect(outcome.toast.title).toBe('File copied, original still in place');
        expect(outcome.toast.description).toContain('copied into the series');
        expect(outcome.toast.description).toContain('remove the original with Delete');
        expect(outcome.toast.description).toContain('indexed the copy');
        expect(outcome.toast.variant).toBe('destructive');
    });

    it('reports a failed scan for a retained original', () => {
        const outcome = describeMoveOrphanReply({ originalRetained: true, scanAccepted: false });
        expect(outcome.toast.description).toContain('Run a library scan to index the copy');
        expect(ORPHAN_DESTINATION_NOTE).toContain('run a library scan');
    });

    it('drops the row after a clean move', () => {
        const outcome = describeMoveOrphanReply({ originalRetained: false, scanAccepted: true });
        expect(outcome).toEqual({ keepRow: false, toast: { title: 'File moved', description: 'The series folder was queued for scanning.', variant: 'default' } });
    });

    it('flags a failed scan after a clean move', () => {
        const outcome = describeMoveOrphanReply({ scanAccepted: false });
        expect(outcome.keepRow).toBe(false);
        expect(outcome.toast.variant).toBe('destructive');
    });
});
