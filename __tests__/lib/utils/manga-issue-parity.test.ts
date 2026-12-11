// __tests__/lib/utils/manga-issue-parity.test.ts
// beta.037: the number a file name gives in comic mode (today's rules) and manga mode, from the table
// the engine's scanner tests read too (omnibus-engine/tests/fixtures/manga_issue_parity.json), so a
// manga file is numbered the same whichever door it comes in by.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

vi.mock('@/lib/logger', () => ({ Logger: { log: vi.fn() } }));

import { describeIssueFromFilename, describeFilenameNumber, issueNumberFromFilename, extractIssueNumber } from '@/lib/utils/issue-parser';

type Case = { file: string; hint: string | null; comic: string | null; manga: string; chapterOnly: boolean };
const table: { cases: Case[] } = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'omnibus-engine', 'tests', 'fixtures', 'manga_issue_parity.json'), 'utf8'));

describe('manga mode, from the shared parity table (beta.037)', () => {
    it.each(table.cases)('manga mode reads "$file" (hint $hint) as $manga', ({ file, hint, manga, chapterOnly }) => {
        expect(describeIssueFromFilename(file, hint ?? undefined, { manga: true })).toEqual({ number: manga, isAnnual: false, chapterOnly });
        expect(describeFilenameNumber(file, hint ?? undefined, { manga: true }).chapterOnly).toBe(chapterOnly);
    });

    it.each(table.cases.filter(c => c.comic !== null))('comic mode still reads "$file" (hint $hint) as $comic', ({ file, hint, comic }) => {
        expect(describeIssueFromFilename(file, hint ?? undefined)).toEqual({ number: comic, isAnnual: false });
        expect(describeIssueFromFilename(file, hint ?? undefined, { manga: false })).toEqual({ number: comic, isAnnual: false });
    });
});

describe('manga mode around the table (beta.037)', () => {
    it('keeps "no number" for the importer: a manga name with none still gives null, not "1"', () => {
        expect(issueNumberFromFilename('Berserk.cbz', undefined, { manga: true })).toBeNull();
        expect(describeFilenameNumber('Berserk.cbz', undefined, { manga: true })).toEqual({ number: null, chapterOnly: false });
        expect(extractIssueNumber('Berserk.cbz', undefined, { manga: true })).toBe('1');
    });

    it('lets an explicit "#" or "Issue" outrank the volume and chapter tokens', () => {
        expect(describeIssueFromFilename('Berserk v03 #7.cbz', undefined, { manga: true })).toEqual({ number: '7', isAnnual: false, chapterOnly: false });
        expect(describeIssueFromFilename('Berserk Issue 7 c025.cbz', undefined, { manga: true })).toEqual({ number: '7', isAnnual: false, chapterOnly: false });
    });

    it("keeps an annual's own number and flag", () => {
        expect(describeIssueFromFilename('Berserk Annual 2 v03.cbz', undefined, { manga: true })).toEqual({ number: '2', isAnnual: true, chapterOnly: false });
    });

    it('takes a range only when it runs upwards', () => {
        expect(describeIssueFromFilename('Berserk v05-01.cbz', undefined, { manga: true }).number).toBe('5');
        expect(describeIssueFromFilename('Berserk v03 c025-017.cbz', undefined, { manga: true })).toEqual({ number: '25', isAnnual: false, chapterOnly: true });
    });

    it('reads the range dashes and the "Chapter" word', () => {
        expect(describeIssueFromFilename('Berserk Vol. 2 – 4.cbz', undefined, { manga: true }).number).toBe('2');
        expect(describeIssueFromFilename('Berserk Vol. 3 Chapters 17~25.cbz', undefined, { manga: true })).toEqual({ number: '3', isAnnual: false, chapterOnly: false });
    });

    it("never reads a chapter glued to a word, or a 4-digit volume", () => {
        expect(describeIssueFromFilename('Berserk Arch5.cbz', undefined, { manga: true }).chapterOnly).toBe(false);
        expect(describeIssueFromFilename('Berserk Vol. 1234 c7.cbz', undefined, { manga: true })).toEqual({ number: '7', isAnnual: false, chapterOnly: true });
        // A token glued to a word is skipped and the next one read (the engine twin restarts one byte on).
        expect(describeIssueFromFilename('Berserk xv3-v05.cbz', undefined, { manga: true }).number).toBe('5');
        expect(describeIssueFromFilename('Berserk c2c3.cbz', undefined, { manga: true })).toEqual({ number: '3', isAnnual: false, chapterOnly: true });
    });

    it('lets a volume range outrank a lone chapter beside it', () => {
        expect(describeIssueFromFilename('Berserk v01-05 c003.cbz', undefined, { manga: true })).toEqual({ number: '1', isAnnual: false, chapterOnly: false });
    });

    it('reads fullwidth 0 and 9, the ends of the range', () => {
        expect(describeIssueFromFilename('ベルセルク 第１０巻.cbz', undefined, { manga: true }).number).toBe('10');
        expect(describeIssueFromFilename('ベルセルク 第１９話.cbz', undefined, { manga: true })).toEqual({ number: '19', isAnnual: false, chapterOnly: true });
    });

    it('reads a bare "c" before a year as a chapter only outside 1900-2099', () => {
        expect(describeIssueFromFilename('Berserk c2100.cbz', undefined, { manga: true })).toEqual({ number: '2100', isAnnual: false, chapterOnly: true });
        expect(describeIssueFromFilename('Berserk c1899.cbz', undefined, { manga: true })).toEqual({ number: '1899', isAnnual: false, chapterOnly: true });
        expect(describeIssueFromFilename('Berserk Chapter 2000.cbz', undefined, { manga: true })).toEqual({ number: '2000', isAnnual: false, chapterOnly: true });
    });

    it('reads fullwidth digits and the Chinese markers', () => {
        expect(describeIssueFromFilename('烈火 第１２卷.cbz', undefined, { manga: true }).number).toBe('12');
        expect(describeIssueFromFilename('烈火 第５话.cbz', undefined, { manga: true })).toEqual({ number: '5', isAnnual: false, chapterOnly: true });
        expect(describeIssueFromFilename('烈火 第５回.cbz', undefined, { manga: true }).chapterOnly).toBe(true);
    });
});
