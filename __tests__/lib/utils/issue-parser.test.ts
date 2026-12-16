// __tests__/lib/utils/issue-parser.test.ts
// Removed X of Y testing since hasn't been implemented yet
import { describe, it, expect } from 'vitest';
import { extractIssueNumber, issueNumberFromFilename, describeIssueFromFilename, isSameIssue, parseIssueRange, normalizeFractionNumbers, annualByFormatOnly, mainRunHoldsIssueId, annualFlagAfterRunGuard } from '@/lib/utils/issue-parser';

describe('Utility: Issue Number Parser', () => {
    describe('isSameIssue()', () => {
        it('should correctly evaluate standard numbers', () => {
            expect(isSameIssue('1', '001')).toBe(true);
            expect(isSameIssue('1.5', '001.50')).toBe(true);
        });

        it('should correctly evaluate negative numbers', () => {
            expect(isSameIssue('-1', '-001')).toBe(true);
            expect(isSameIssue('-2.5', '-2.50')).toBe(true);
            
            // Should not falsely equate a positive and negative
            expect(isSameIssue('-1', '1')).toBe(false);
        });

        it('should handle alpha-numeric suffixes', () => {
            expect(isSameIssue('1A', '001a')).toBe(true);
            expect(isSameIssue('-1A', '-001a')).toBe(true);
        });
    });

    // #205 (BeepbopbeepityBop, discussion #161): the Smart Matcher hands the parser names with the
    // extension already stripped, and "Bone (1991) 13.5" lost its ".5" to the extension strip —
    // detected as #13. A numeric tail is never an extension; only a known archive extension is.
    describe('extractIssueNumber() and extensions (#205)', () => {
        it('keeps a decimal issue number when the name carries no extension', () => {
            expect(extractIssueNumber('Bone (1991) 13.5')).toBe('13.5');
            expect(extractIssueNumber('Bone (1991) 13.5', 'Bone')).toBe('13.5');
            expect(extractIssueNumber('Wizard #1½')).toBe('1.5');
        });

        it('still strips a real archive extension, whatever its case', () => {
            expect(extractIssueNumber('Bone (1991) 13.5.cbz')).toBe('13.5');
            expect(extractIssueNumber('Batman 001.CBR')).toBe('1');
            expect(extractIssueNumber('Saga 012.cb7')).toBe('12');
            expect(extractIssueNumber('Series 2020.cbz')).toBe('1'); // only a year → the default
        });

        it('never mistakes a dotted title for an extension', () => {
            expect(extractIssueNumber('Mr. Punch 003')).toBe('3');
            expect(extractIssueNumber('Kaiju No. 8 v02', 'Kaiju No. 8')).toBe('2');
        });
    });

    // 2026-07-25 worklist item 9 (Kaiju No. 8): when the caller knows the series name, digits that
    // belong to the TITLE must not be read as issue numbers. The series name is consumed as a
    // punctuation/case-insensitive prefix before extraction; without the hint, behavior is unchanged.
    describe('extractIssueNumber() with a series-name hint', () => {
        it('stops title digits from swallowing the volume number (the Kaiju No. 8 case)', () => {
            expect(extractIssueNumber('Kaiju No.8 v01.cbz', 'Kaiju No. 8')).toBe('1');
            expect(extractIssueNumber('Kaiju No. 8 v02.cbz', 'Kaiju No. 8')).toBe('2');
        });

        it('keeps explicit markers and bare numbers working after the strip', () => {
            expect(extractIssueNumber('Kaiju No. 8 - Chapter 105.cbz', 'Kaiju No. 8')).toBe('105');
            expect(extractIssueNumber('Kaiju No.8 008.cbz', 'Kaiju No. 8')).toBe('8');
        });

        it('treats a file named exactly like the series as a one-shot, not as the title digit', () => {
            expect(extractIssueNumber('Kaiju No. 8.cbz', 'Kaiju No. 8')).toBe('1');
        });

        it('leaves parsing untouched when the hint is absent or not a prefix', () => {
            expect(extractIssueNumber('Kaiju No.8 v01.cbz')).toBe('8'); // status quo without the hint
            expect(extractIssueNumber('Batman 005.cbz', 'Superman')).toBe('5');
        });

        it('never half-consumes a longer word (glue guard) and ignores non-prefix titles', () => {
            expect(extractIssueNumber('Nova 003.cbz', 'No')).toBe('3');
            expect(extractIssueNumber('Batman 005 (2016).cbz', 'Batman')).toBe('5');
        });
    });

    describe('extractIssueNumber()', () => {
        it('should safely extract explicit negative numbers', () => {
            expect(extractIssueNumber('Spider-Man #-1.cbz')).toBe('-1');
            expect(extractIssueNumber('Deadpool Issue -005.cbz')).toBe('-5');
            expect(extractIssueNumber('X-Men Vol -2.cbz')).toBe('-2');
        });

        it('should NOT confuse title separators with negative numbers', () => {
            // Priority 5 standalone number check
            expect(extractIssueNumber('Spider-Man - 1.cbz')).toBe('1');
            expect(extractIssueNumber('Batman - 002.cbz')).toBe('2');
        });

        it('should safely ignore release years during extraction', () => {
            expect(extractIssueNumber('Batman 2016 #001.cbz')).toBe('1');
            expect(extractIssueNumber('Batman (2016) Issue -1.cbz')).toBe('-1');
        });

        it('should extract trailing issue numbers from volume-tagged filenames', () => {
            expect(extractIssueNumber('Uncanny X-Men-V1-001.cbz')).toBe('1');
            expect(extractIssueNumber('Uncanny X-Men-V1-023.cbz')).toBe('23');
            expect(extractIssueNumber('Uncanny X-Men-V1-066.cbz')).toBe('66');
        });

        it('should prefer explicit issue markers over volume tokens', () => {
            expect(extractIssueNumber('Spider-Man v2 #5.cbz')).toBe('5');
            expect(extractIssueNumber('Batman Vol 2 Issue 12.cbz')).toBe('12');
        });

        it('should fall back to the volume number only when no other number exists', () => {
            expect(extractIssueNumber('Batman Vol 4.cbz')).toBe('4');
        });

        // #239: a series kept as its own by a COLLECTED attachment names its books with the collected
        // pattern; a rescan must still map such a file back to its #1 (the engine's scanner twin is
        // a_retained_childs_collected_named_file_maps_back_to_its_number).
        it('maps a collected-named book back to its number', () => {
            expect(extractIssueNumber('Absolute Batman Vol. 001 (2025).cbz')).toBe('1');
            expect(describeIssueFromFilename('Absolute Batman Vol. 001 (2025).cbz', 'Absolute Batman').number).toBe('1');
        });
    });

    describe('parseIssueRange()', () => {
        it('detects issue/volume ranges in GetComics batch titles', () => {
            expect(parseIssueRange('Crossed Vol. 1 #0 – 9 (2008-2010)')).toEqual({ start: 0, end: 9 });
            expect(parseIssueRange('Saga #1-54')).toEqual({ start: 1, end: 54 });
            expect(parseIssueRange('Crossed Volume 1 – 4 + Extras (2008-2015)')).toEqual({ start: 1, end: 4 });
            expect(parseIssueRange('Crossed +100 #1 – 18 (2014-2016)')).toEqual({ start: 1, end: 18 });
        });

        it('picks the issue range and ignores the trailing year span when both are present', () => {
            expect(parseIssueRange('Crossed Vol. 4 – Badlands #1 – 25 (2012-2013)')).toEqual({ start: 1, end: 25 });
        });

        it('returns null for single issues, lone TPBs, and pure year spans', () => {
            expect(parseIssueRange('Batman #12 (2011)')).toBeNull();
            expect(parseIssueRange('Batman Vol 1 TPB')).toBeNull();
            expect(parseIssueRange('Crossed (2008-2010)')).toBeNull();
        });
    });
});
// Issue #200 (anacronismo): ComicVine numbers half-issues with Unicode vulgar fractions
// ("X-Men (1991) #½ - Thrall"). Every layer must treat "½" and "0.5" as the same number, and
// the extractor must parse "#½" instead of defaulting to "1" (which collided with the real #1).
// Parity: omnibus-engine metadata.rs normalize_fraction_numbers / is_same_issue + scanner tests.
describe('Vulgar fraction issue numbers (#200)', () => {
    it('normalizeFractionNumbers rewrites fractions as decimals, merging glued integers', () => {
        expect(normalizeFractionNumbers('½')).toBe('0.5');
        expect(normalizeFractionNumbers('1½')).toBe('1.5');   // Wizard #1½ is a real comic
        expect(normalizeFractionNumbers('¼')).toBe('0.25');
        expect(normalizeFractionNumbers('¾')).toBe('0.75');
        expect(normalizeFractionNumbers('X-Men #½ (1998)')).toBe('X-Men #0.5 (1998)');
        expect(normalizeFractionNumbers('no fractions 12.5')).toBe('no fractions 12.5');
    });

    it('isSameIssue equates the fraction with its decimal forms', () => {
        expect(isSameIssue('½', '0.5')).toBe(true);
        expect(isSameIssue('½', '.5')).toBe(true);
        expect(isSameIssue('½', '½')).toBe(true);
        expect(isSameIssue('1½', '1.5')).toBe(true);
        expect(isSameIssue('¼', '0.25')).toBe(true);
        expect(isSameIssue('½', '1')).toBe(false);
        expect(isSameIssue('½', '0.25')).toBe(false);
    });

    it('extractIssueNumber parses fraction filenames instead of defaulting to 1', () => {
        expect(extractIssueNumber('X-Men #½ (1998).cbz')).toBe('0.5');
        expect(extractIssueNumber('X-Men #½ (1998).cbz', 'X-Men')).toBe('0.5');
        expect(extractIssueNumber('Wizard #1½.cbz')).toBe('1.5');
        expect(extractIssueNumber('Gen13 #¾ (1994).cbz')).toBe('0.75'); // that one exists too
    });
});

// ==== #203 Phase 0: annuals are their own numbering domain. "Batman Annual 001.cbz" used to parse
// as plain issue "1" and collide with the real #1 (phantom duplicate warnings + row churn in the
// series reconciler). describeIssueFromFilename returns the number PLUS an isAnnual flag; the old
// extractIssueNumber keeps its exact contract by delegating (its callers stay untouched).
// Parity: omnibus-engine scanner.rs issue_descriptor_from_filename.
describe('Annual detection (#203 Phase 0)', () => {
    it('flags annual filenames and prefers the number adjacent to the token', () => {
        expect(describeIssueFromFilename('Batman Annual 001 (2012).cbz')).toEqual({ number: '1', isAnnual: true });
        expect(describeIssueFromFilename('Batman Annual #3.cbz')).toEqual({ number: '3', isAnnual: true });
        expect(describeIssueFromFilename('Detective Comics Annual 011 (2023) (Webrip).cbz')).toEqual({ number: '11', isAnnual: true });
    });

    it('treats a year-labeled annual with no own number as annual #1 (the one-shot form)', () => {
        expect(describeIssueFromFilename('Superman 2021 Annual.cbz')).toEqual({ number: '1', isAnnual: true });
        expect(describeIssueFromFilename('Superman Annual (2021).cbz')).toEqual({ number: '1', isAnnual: true });
    });

    it('keeps regular issues unflagged, including bracketed annual CROSS-REFERENCES', () => {
        expect(describeIssueFromFilename('Batman 005 (2013).cbz')).toEqual({ number: '5', isAnnual: false });
        // "[Annual 2]" is a tie-in pointer on a regular issue, not the issue's own identity —
        // the cross-reference stripper owns it (same behavior as "(of 12)" markers).
        expect(describeIssueFromFilename('Batman 005 [Annual 2] (2013).cbz')).toEqual({ number: '5', isAnnual: false });
    });

    it('detects the annual token only as a whole word', () => {
        expect(describeIssueFromFilename('Annualized Returns 003.cbz')).toEqual({ number: '3', isAnnual: false });
    });

    it('carries the flag through the series-name-hint path', () => {
        expect(describeIssueFromFilename('Batman Annual 001 (2012).cbz', 'Batman')).toEqual({ number: '1', isAnnual: true });
        // A series literally NAMED "... Annual" consumes the token as its own prefix: files inside
        // it can't collide with a main run, so they stay unflagged — deliberate.
        expect(describeIssueFromFilename('Batman Annual 001 (2012).cbz', 'Batman Annual')).toEqual({ number: '1', isAnnual: false });
    });

    it('extractIssueNumber is byte-identical to before (pure delegation)', () => {
        expect(extractIssueNumber('Batman Annual 001 (2012).cbz')).toBe('1');
        expect(extractIssueNumber('Batman 005 (2013).cbz')).toBe('5');
        expect(extractIssueNumber('X-Men #½ (1998).cbz')).toBe('0.5');
    });
});

// #271 - twins of the engine's annual_by_format_only / main_run_holds_issue_id tests (scanner.rs).
describe('#271: a Format-only annual that carries a run issue\'s id', () => {
    const rows = [
        { metadataSource: 'COMICVINE', metadataId: '911244', number: '2', isAnnual: false, attachedVolumeId: null },
        { metadataSource: 'COMICVINE', metadataId: '999001', number: '1', isAnnual: true, attachedVolumeId: null },
        { metadataSource: 'COMICVINE', metadataId: '700005', number: '5', isAnnual: false, attachedVolumeId: 'av_special' },
        { metadataSource: 'COMICVINE', metadataId: null, number: '2', isAnnual: false, attachedVolumeId: null },
    ];

    it('annualByFormatOnly: the <Format> is the only Annual sign', () => {
        expect(annualByFormatOnly('Annual', '2', 'Batman-Superman Worlds Finest #002 (2022).cbz')).toBe(true);
        expect(annualByFormatOnly('Annual', null, 'Worlds Finest 002.cbz')).toBe(true);
        expect(annualByFormatOnly('Annual', 'Annual 2', 'x.cbz')).toBe(false);
        expect(annualByFormatOnly('Annual', '2', 'Batman Annual 002 (2012).cbz')).toBe(false);
        expect(annualByFormatOnly(null, '2', 'Worlds Finest 002.cbz')).toBe(false);
        expect(annualByFormatOnly('Series', '2', 'Worlds Finest 002.cbz')).toBe(false);
        expect(annualByFormatOnly('Annualized', '2', 'Worlds Finest 002.cbz')).toBe(false);
    });

    it("mainRunHoldsIssueId: a run row (not an annual, not a lane's) with the same provider, id and number", () => {
        expect(mainRunHoldsIssueId('COMICVINE', '911244', '2', rows)).toBe(true);
        expect(mainRunHoldsIssueId('COMICVINE', '911244', '002', rows)).toBe(true);
        expect(mainRunHoldsIssueId('COMICVINE', '911244', '3', rows)).toBe(false);
        expect(mainRunHoldsIssueId('METRON', '911244', '2', rows)).toBe(false);
        expect(mainRunHoldsIssueId('COMICVINE', '123', '2', rows)).toBe(false);
        expect(mainRunHoldsIssueId('COMICVINE', '999001', '1', rows)).toBe(false);
        expect(mainRunHoldsIssueId('COMICVINE', '700005', '5', rows)).toBe(false);
        expect(mainRunHoldsIssueId('COMICVINE', null, '2', rows)).toBe(false);
    });

    it('annualFlagAfterRunGuard: only the Format-only case with a run issue\'s id flips', () => {
        const file = (over: Partial<{ format: string | null; number: string | null; filename: string; source: string | null; issueId: string | null }> = {}) => ({
            format: 'Annual', number: '2', filename: 'Worlds Finest 002.cbz', source: 'COMICVINE', issueId: '911244', ...over,
        });
        expect(annualFlagAfterRunGuard(file(), '2', rows)).toBe(false);
        expect(annualFlagAfterRunGuard(file({ issueId: '555555' }), '2', rows)).toBe(true);
        expect(annualFlagAfterRunGuard(file({ filename: 'Worlds Finest Annual 002.cbz' }), '2', rows)).toBe(true);
        expect(annualFlagAfterRunGuard(file({ format: null }), '2', rows)).toBe(false);
        expect(annualFlagAfterRunGuard(file({ format: null, number: 'Annual 2' }), '2', rows)).toBe(true);
    });
});

describe('#292: cover counts and bare "NN of MM"', () => {
    it.each([
        ['Series A 001 (2 Covers).cbz', '1'],
        ['Series B 003 (4 covers).cbz', '3'],
        ['Series C 01 of 02 covers.cbz', '1'],
        ['Series A 001 (2016) (2 Covers) (Digital).cbz', '1'],
        ['Batman 01 of 06.cbz', '1'],
        ['Series C 05 of 06 covers.cbz', '5'],
        ['Series B 003 [4 covers].cbz', '3'],
        ['Series B 003 (2 Variant Covers).cbz', '3'],
        ['Series B 003 (1 of 2 Covers).cbz', '3'],
        ['Series #007 Covers (of 12).cbz', '7'],
        ['Series Issue 007 Covers.cbz', '7'],
        ['Series Issue #-007 Covers.cbz', '-7'],
        ['Series Annual 007 Covers.cbz', '7'],
        ['Series 003 2 Covers_Alt.cbz', '3'],
        ['Series 003 2\tVariant\tCoversé.cbz', '3'],
        ['Series 003 [1 Covers_Chapter Notes].cbz', '3'],
        ['Series 003 [1 Covers2 Chapter Notes].cbz', '1'],
        ['Series 02 of 3.5.cbz', '3.5'],
        ['Series 2020 of 2021.cbz', '1'],
        ['Series 02\tof\t03.cbz', '2'],
        ['Series 02\u00a0of 03.cbz', '3'],
    ])('%s reads as #%s (parity: scanner.rs issue_number_ignores_cover_counts_292)', (name, num) => {
        expect(extractIssueNumber(name)).toBe(num);
    });
});

// #291: "Bellatrix.T03.2025.cbz" carries no number the parser reads (T = tome). The descriptor
// still reads it as #1 for its many callers; the importer asks for the number OR null, so that
// it can file the download under the request's own number instead of that default.
describe('#291: a file name that carries no issue number', () => {
    it.each([
        ['Bellatrix.T03.2025.cbz', null],
        ['Batman 005.cbz', '5'],
        ['Batman #1.cbz', '1'],
        ['Batman 001 (2016).cbz', '1'],
        ['Batman Annual 002.cbz', '2'],
    ])('issueNumberFromFilename(%s) = %s', (name, num) => {
        expect(issueNumberFromFilename(name)).toBe(num);
    });

    it('takes the series hint like the descriptor does', () => {
        expect(issueNumberFromFilename('Bellatrix 004.cbz', 'Bellatrix')).toBe('4');
        expect(issueNumberFromFilename('Bellatrix T03 (2025).cbz', 'Bellatrix')).toBeNull();
    });

    it('leaves the descriptor and extractIssueNumber reading it as #1', () => {
        expect(describeIssueFromFilename('Bellatrix.T03.2025.cbz')).toEqual({ number: '1', isAnnual: false });
        expect(extractIssueNumber('Bellatrix.T03.2025.cbz')).toBe('1');
    });

    // beta.055: the importer reads a download with its series' name; one that is just that name carries no
    // number of its own (the request's is used), while the descriptor still reads it as a one-shot.
    it("reads digits that belong to the series' name as no number", () => {
        const hornet = "Batman '66 Meets the Green Hornet";
        expect(issueNumberFromFilename(`${hornet} (2014).cbz`)).toBe('66');
        expect(issueNumberFromFilename(`${hornet} (2014).cbz`, hornet)).toBeNull();
        expect(issueNumberFromFilename(`${hornet}.cbz`, hornet)).toBeNull();
        expect(issueNumberFromFilename(`${hornet} 005 (2014).cbz`, hornet)).toBe('5');
        expect(issueNumberFromFilename('100 Bullets - Brother Lono (2013).cbz', '100 Bullets: Brother Lono')).toBeNull();
        expect(extractIssueNumber(`${hornet}.cbz`, hornet)).toBe('1');
        expect(describeIssueFromFilename(`${hornet}.cbz`, hornet)).toEqual({ number: '1', isAnnual: false });
    });
});
