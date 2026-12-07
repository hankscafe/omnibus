// The name-anchoring rule (#203). EXACT twin of omnibus-engine/src/attached_volumes.rs
// attachment_for_filename tests — keep both in step.
import { describe, it, expect } from 'vitest';
import { attachmentForFilename, requestedIssueRow } from '@/lib/utils/attachment-name';

const SERIES = 'The Amazing Spider-Man';
const att96 = { id: 'att96', name: "The Amazing Spider-Man '96", kind: 'ANNUAL' };
const attAnnual = { id: 'attAnn', name: 'The Amazing Spider-Man Annual', kind: 'ANNUAL' };
const attTrade = { id: 'attTpb', name: 'The Amazing Spider-Man: Coming Home', kind: 'COLLECTED' };

describe('attachmentForFilename', () => {
    it("claims the '96 one-off by name and parses its number under that name", () => {
        expect(attachmentForFilename("The Amazing Spider-Man '96 #001 (1996).cbz", SERIES, [attAnnual, att96]))
            .toEqual({ id: 'att96', kind: 'ANNUAL', number: '1' });
        // The filename that IS just the volume name is that volume's one-shot.
        expect(attachmentForFilename("The Amazing Spider-Man '96 (1996).cbz", SERIES, [att96]))
            .toEqual({ id: 'att96', kind: 'ANNUAL', number: '1' });
        // Case and separators are the scanner's rules, not the user's typing.
        expect(attachmentForFilename("the amazing spider-man '96 - 001.cbz", SERIES, [att96])?.number).toBe('1');
    });

    it("never hands the parent's own files to a lane: a main-run file matches nothing", () => {
        expect(attachmentForFilename('The Amazing Spider-Man #001 (1963).cbz', SERIES, [att96, attAnnual, attTrade])).toBeNull();
        // An attachment named exactly like the series (or a prefix of it) can never match.
        const twin = { id: 'same', name: 'The Amazing Spider-Man', kind: 'COLLECTED' };
        const shorter = { id: 'short', name: 'Amazing Spider-Man', kind: 'COLLECTED' };
        expect(attachmentForFilename('The Amazing Spider-Man #001 (1963).cbz', SERIES, [twin])).toBeNull();
        expect(attachmentForFilename('Amazing Spider-Man #001 (1963).cbz', 'Amazing Spider-Man Annual', [shorter])).toBeNull();
    });

    it('respects the glue guard and token boundaries', () => {
        // "'96" is a token; "1996" is a different token → not the '96 volume.
        expect(attachmentForFilename('The Amazing Spider-Man 1996 #001 (1996).cbz', SERIES, [att96])).toBeNull();
        // "Annuals" is not "Annual" (glue guard).
        expect(attachmentForFilename('The Amazing Spider-Man Annuals #001.cbz', SERIES, [attAnnual])).toBeNull();
    });

    it('the most specific name wins when several attachments match', () => {
        const xmen = 'X-Men';
        const annual = { id: 'a', name: 'X-Men Annual', kind: 'ANNUAL' };
        const annual95 = { id: 'a95', name: "X-Men Annual '95", kind: 'ANNUAL' };
        expect(attachmentForFilename("X-Men Annual '95 #001 (1995).cbz", xmen, [annual, annual95])?.id).toBe('a95');
        expect(attachmentForFilename('X-Men Annual #003 (1979).cbz', xmen, [annual95, annual])?.id).toBe('a');
    });

    it('carries the attachment kind (uppercased, ANNUAL by default) and skips nameless attachments', () => {
        expect(attachmentForFilename('The Amazing Spider-Man: Coming Home Vol. 1.cbz', SERIES, [attTrade]))
            .toEqual({ id: 'attTpb', kind: 'COLLECTED', number: '1' });
        expect(attachmentForFilename("The Amazing Spider-Man '96 #001.cbz", SERIES, [{ id: 'x', name: null }, { id: 'y', name: '' }, { id: 'z', name: "The Amazing Spider-Man '96", kind: null }]))
            .toEqual({ id: 'z', kind: 'ANNUAL', number: '1' });
    });
});

// 15D: a request that says which lane of its series it is for is answered by that lane's row of its
// number - the search worker's issue year, the Release Date column and the monitor's sweeps, the
// calendar all read the row through here. One with no lane is read as before (#255).
describe('requestedIssueRow: the lane a request is for (15D)', () => {
    const SERIES = 'Batman';
    const rows = [
        // The lanes' rows come first, so the run's own lookup can't pass by luck.
        { id: 'loose', number: '1', isAnnual: true, attachedVolumeId: null, attachedVolume: null },
        { id: 'a95', number: '1', isAnnual: true, attachedVolumeId: 'av_95', attachedVolume: { name: "Batman '95", kind: 'ANNUAL' } },
        { id: 'a96', number: '1', isAnnual: true, attachedVolumeId: 'av_96', attachedVolume: { name: "Batman '96", kind: 'ANNUAL' } },
        { id: 'owls', number: '1', isAnnual: false, attachedVolumeId: 'av_owls', attachedVolume: { name: 'Batman: The Court of Owls', kind: 'COLLECTED' } },
        { id: 'arkm', number: '1', isAnnual: false, attachedVolumeId: 'av_arkm', attachedVolume: { name: 'Batman: Ark-M', kind: 'SPECIAL' } },
        { id: 'run', number: '1', isAnnual: false, attachedVolumeId: null, attachedVolume: null },
    ];
    const pick = (name: string, lane?: { isAnnual?: boolean | null; attachedVolumeId?: string | null }) =>
        requestedIssueRow(rows, '1', name, SERIES, lane)?.id;

    it("takes the run's row for a request in the run", () => {
        expect(pick('Batman #1', { isAnnual: false, attachedVolumeId: null })).toBe('run');
    });

    it("takes the annual volume's own row, never another annual volume's", () => {
        expect(pick('Batman Annual #1', { isAnnual: true, attachedVolumeId: 'av_96' })).toBe('a96');
        expect(pick('Batman Annual #1', { isAnnual: true, attachedVolumeId: 'av_95' })).toBe('a95');
    });

    it('takes an annual for an annual asked for before it had a volume', () => {
        expect(pick('Batman Annual #1', { isAnnual: true, attachedVolumeId: null })).toBe('loose');
    });

    it("takes a trade's own book, by its lane - its request names no number", () => {
        expect(pick('Batman: The Court of Owls', { isAnnual: false, attachedVolumeId: 'av_owls' })).toBe('owls');
    });

    it("takes a Special's row by its lane even when the name (a release's title by now) doesn't name it", () => {
        expect(pick('Batman 001 (2026) (digital)', { isAnnual: false, attachedVolumeId: 'av_arkm' })).toBe('arkm');
    });

    it("finds no row when the request's lane has none of its number", () => {
        expect(requestedIssueRow(rows, '2', 'Batman Annual #2', SERIES, { isAnnual: true, attachedVolumeId: 'av_96' })).toBeUndefined();
        expect(pick('Batman #1', { isAnnual: false, attachedVolumeId: 'av_gone' })).toBeUndefined();
    });

    it('reads a request with no lane as before: a Special by its name, else the first row of its number that is no Special', () => {
        expect(pick('Batman: Ark-M #1')).toBe('arkm');
        expect(pick('Batman #1')).toBe('loose');
        expect(pick('Batman #1', { isAnnual: null, attachedVolumeId: 'av_96' })).toBe('loose');
        // A null flag is no lane, whatever row of its number is listed first.
        const specialFirst = rows.filter(r => r.id === 'arkm' || r.id === 'run');
        expect(requestedIssueRow(specialFirst, '1', 'Batman #1', SERIES, { isAnnual: null, attachedVolumeId: null })?.id).toBe('run');
    });
});
