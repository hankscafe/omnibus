// Request.statusNote (v1.4.10-beta.008): WHY a request is where it is - the sources a search tried, a
// stall's reason, a review's reason, an import that can't run. A note belongs to the status it was
// written with: any write that changes the status without a note of its own clears it (db.ts applies
// this to every request write), so a request that moves on never carries a stale reason.
import { describe, it, expect } from 'vitest';
import { withImportCountRule, withStatusNoteRule, plainNote } from '@/lib/status-note';

describe('statusNote rule', () => {
    it('clears the note when a write changes the status without one', () => {
        expect(withStatusNoteRule({ status: 'DOWNLOADING', progress: 0 })).toEqual({ status: 'DOWNLOADING', progress: 0, statusNote: null, statusNoteAt: null, reviewHeld: false, directDownloadAt: null, heldFor: null });
    });

    // beta.023: a review held for a person (Request.reviewHeld) is held by the status written with it.
    it('lets a held review go with any status write that does not hold it again', () => {
        expect(withStatusNoteRule({ status: 'COMPLETED', statusNote: 'Matched in the Smart Matcher' })).toMatchObject({ reviewHeld: false });
        expect(withStatusNoteRule({ status: 'NEEDS_REVIEW', statusNote: 'Check which one belongs', reviewHeld: true })).toMatchObject({ reviewHeld: true });
    });

    it('leaves the hold alone on a write that keeps the status', () => {
        expect(withStatusNoteRule({ statusNote: 'one more word' })).not.toHaveProperty('reviewHeld');
    });

    // beta.024: a running direct download's stamp (Request.directDownloadAt) belongs to its status too.
    it('drops a direct download\'s stamp with any status write that does not stamp it again', () => {
        expect(withStatusNoteRule({ status: 'STALLED', progress: 0 })).toMatchObject({ directDownloadAt: null });
        const at = new Date('2026-12-09T10:00:00Z');
        expect(withStatusNoteRule({ status: 'DOWNLOADING', directDownloadAt: at })).toMatchObject({ directDownloadAt: at });
    });

    it('leaves the stamp alone on a write that keeps the status', () => {
        expect(withStatusNoteRule({ progress: 40 })).not.toHaveProperty('directDownloadAt');
        const at = new Date('2026-12-09T10:05:00Z');
        expect(withStatusNoteRule({ directDownloadAt: at })).toEqual({ directDownloadAt: at });
    });

    it('stamps a note written with its status', () => {
        const out = withStatusNoteRule({ status: 'NOT_FOUND', statusNote: 'GetComics: nothing found' });
        expect(out).toMatchObject({ status: 'NOT_FOUND', statusNote: 'GetComics: nothing found' });
        expect(out.statusNoteAt).toBeInstanceOf(Date);
    });

    it('stamps a note written on its own, and leaves the status alone', () => {
        const out = withStatusNoteRule({ statusNote: 'Downloaded, but there is no library to import into.' });
        expect(out).not.toHaveProperty('status');
        expect(out.statusNoteAt).toBeInstanceOf(Date);
    });

    it('leaves a write that touches neither alone', () => {
        expect(withStatusNoteRule({ progress: 42 })).toEqual({ progress: 42 });
        expect(withStatusNoteRule(undefined)).toBeUndefined();
    });

    it('clears the stamp with a note set to null', () => {
        expect(withStatusNoteRule({ statusNote: null })).toEqual({ statusNote: null, statusNoteAt: null });
    });
});

// beta.022: the failed imports a request counts are its download's.
describe('import count rule', () => {
    it('starts the count over when a write points the request at another download', () => {
        expect(withImportCountRule({ downloadLink: 'hash_2', status: 'DOWNLOADING' })).toEqual({ downloadLink: 'hash_2', status: 'DOWNLOADING', importFailures: 0 });
        expect(withImportCountRule({ downloadLink: null })).toEqual({ downloadLink: null, importFailures: 0 });
    });

    it('keeps a count the write sets itself', () => {
        expect(withImportCountRule({ downloadLink: 'hash_2', importFailures: 2 })).toEqual({ downloadLink: 'hash_2', importFailures: 2 });
    });

    it('leaves a write that keeps the download alone', () => {
        expect(withImportCountRule({ status: 'STALLED', retryCount: 3 })).toEqual({ status: 'STALLED', retryCount: 3 });
        expect(withImportCountRule(undefined)).toBeUndefined();
    });
});

describe('a hold for a paused service (beta.035)', () => {
    it('goes with any status write that does not carry it', () => {
        expect(withStatusNoteRule({ status: 'DOWNLOADING', progress: 0 })).toMatchObject({ heldFor: null });
    });

    it('stays with the write that sets it, and a write without a status leaves it', () => {
        expect(withStatusNoteRule({ status: 'STALLED', heldFor: 'getcomics_main' })).toMatchObject({ heldFor: 'getcomics_main' });
        expect(withStatusNoteRule({ progress: 40 })).not.toHaveProperty('heldFor');
    });
});

describe('plainNote', () => {
    it("drops the alerts' bold markers and trims", () => {
        expect(plainNote('GetComics lists **Batman #5** only on a multi-pack page. ')).toBe('GetComics lists Batman #5 only on a multi-pack page.');
    });

    it('has nothing to say for an empty reason', () => {
        expect(plainNote(undefined)).toBeNull();
        expect(plainNote('  ')).toBeNull();
    });
});
