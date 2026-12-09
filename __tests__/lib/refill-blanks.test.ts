import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { refillFileIssuesWhere, refillMetronCandidatesWhere, refillSummaryText, type RefillSummary } from '@/lib/refill-blanks';

// beta.031 (item 30): what the Refill Blank Fields button counts before it asks, and how it reports.

const NONE: RefillSummary = {
    files_read: 0, issues_from_files: 0, fields_from_files: 0,
    metron_asked: 0, issues_from_metron: 0, fields_from_metron: 0,
    metron_left: 0, metron_unavailable: false, files_rewritten: 0, failed: 0,
};

describe('refill-blanks', () => {
    it('counts the files of the series to read', () => {
        expect(refillFileIssuesWhere('s1')).toEqual({ seriesId: 's1', filePath: { not: null }, NOT: { filePath: '' } });
    });

    it('asks Metron only for locked Metron issues with a real id still missing Inker, Editor or Translator', () => {
        expect(refillMetronCandidatesWhere('s1')).toEqual({
            seriesId: 's1',
            metadataSource: 'METRON',
            hasCustomMetadata: true,
            metadataId: { not: null },
            NOT: [{ metadataId: '' }, { metadataId: { startsWith: 'unmatched' } }],
            OR: [
                { inker: null }, { inker: '' }, { inker: '[]' },
                { editor: null }, { editor: '' }, { editor: '[]' },
                { translator: null }, { translator: '' }, { translator: '[]' },
            ],
        });
    });

    it("counts what the engine's query picks (its twin in refill.rs)", () => {
        const rs = fs.readFileSync(path.join(process.cwd(), 'omnibus-engine/src/refill.rs'), 'utf8');
        const sql = rs.slice(rs.indexOf('const METRON_CANDIDATES'), rs.indexOf('ORDER BY id"#;'));
        for (const part of [
            `"seriesId" = $1`, `"metadataSource" = 'METRON'`, `"hasCustomMetadata" = true`,
            `"metadataId" IS NOT NULL`, `"metadataId" <> ''`, `"metadataId" NOT LIKE 'unmatched%'`,
            ...['inker', 'editor', 'translator'].flatMap((c) => [`${c} IS NULL`, `${c} = ''`, `${c} = '[]'`]),
        ]) {
            expect(sql, part).toContain(part);
        }
    });

    describe('refillSummaryText', () => {
        it('says what the files and Metron filled', () => {
            expect(refillSummaryText({ ...NONE, files_read: 4, issues_from_files: 1, fields_from_files: 3, metron_asked: 2, issues_from_metron: 1, fields_from_metron: 2, files_rewritten: 1 }))
                .toBe('Filled 3 blank fields in 1 issue from its file. Metron filled 2 credits in 1 issue, written into 1 file.');
            expect(refillSummaryText({ ...NONE, files_read: 9, issues_from_files: 2, fields_from_files: 1 }))
                .toBe('Filled 1 blank field in 2 issues from their files.');
        });

        it('says when there was nothing to fill', () => {
            expect(refillSummaryText({ ...NONE, files_read: 2, metron_asked: 3 }))
                .toBe('The files had nothing for the blank fields (2 ComicInfo.xml files read). Metron had no Inker, Editor or Translator for the 3 issues asked.');
        });

        it('says what was left: no Metron login, the budget or rate limit, failures', () => {
            expect(refillSummaryText({ ...NONE, files_read: 1, metron_left: 1, metron_unavailable: true }))
                .toBe('The files had nothing for the blank fields (1 ComicInfo.xml read). 1 locked Metron issue is still missing Inker, Editor or Translator: add a Metron login in Settings → Metadata to fill them.');
            expect(refillSummaryText({ ...NONE, metron_asked: 1, metron_left: 5, failed: 2 }))
                .toBe("The files had nothing for the blank fields (0 ComicInfo.xml files read). Metron had no Inker, Editor or Translator for the 1 issue asked. 5 issues were left for later by Metron's daily budget or rate limit: run it again tomorrow. 2 issues couldn't be done; the log says why.");
        });
    });
});
