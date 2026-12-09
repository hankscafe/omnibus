// src/lib/refill-blanks.ts
//
// beta.031 (item 30): a series' Refill Blank Fields (admin). From v1.4.4 until v1.4.11-beta.039, a save
// made straight after a Metron issue's first view wiped its Inker, Editor, Translator, Tags and
// per-issue ComicInfo fields and locked the issue, so no sync brings them back. Nothing tells such a
// wipe from a deliberate clear, so it is a button, not a repair that runs on its own.
//
// The engine does the work (omnibus-engine/src/refill.rs): it fills BLANK fields only and keeps every
// lock - first from each issue's own ComicInfo.xml, then Inker, Editor and Translator from Metron for
// the locked Metron issues still missing one (one request each). This file holds what the button asks
// first (the counts) and how it reports the result.
import type { Prisma } from '@prisma/client';

const blankIn = (field: 'inker' | 'editor' | 'translator'): Prisma.IssueWhereInput[] => [
    { [field]: null },
    { [field]: '' },
    { [field]: '[]' },
];

/** The issues of a series with a file to read. */
export function refillFileIssuesWhere(seriesId: string): Prisma.IssueWhereInput {
    return { seriesId, filePath: { not: null }, NOT: { filePath: '' } };
}

/** The locked Metron issues of a series still missing Inker, Editor or Translator, with a real Metron
 *  id: one Metron request each. Twin of METRON_CANDIDATES (omnibus-engine/src/refill.rs). */
export function refillMetronCandidatesWhere(seriesId: string): Prisma.IssueWhereInput {
    return {
        seriesId,
        metadataSource: 'METRON',
        hasCustomMetadata: true,
        metadataId: { not: null },
        NOT: [{ metadataId: '' }, { metadataId: { startsWith: 'unmatched' } }],
        OR: [...blankIn('inker'), ...blankIn('editor'), ...blankIn('translator')],
    };
}

/** What the engine's refill did (RefillSummary in refill.rs). */
export interface RefillSummary {
    files_read: number;
    issues_from_files: number;
    fields_from_files: number;
    metron_asked: number;
    issues_from_metron: number;
    fields_from_metron: number;
    metron_left: number;
    metron_unavailable: boolean;
    files_rewritten: number;
    failed: number;
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** The button's report, one sentence per part. */
export function refillSummaryText(s: RefillSummary): string {
    const parts: string[] = [];
    parts.push(s.fields_from_files > 0
        ? `Filled ${count(s.fields_from_files, 'blank field', 'blank fields')} in ${count(s.issues_from_files, 'issue', 'issues')} from ${s.issues_from_files === 1 ? 'its file' : 'their files'}.`
        : `The files had nothing for the blank fields (${count(s.files_read, 'ComicInfo.xml', 'ComicInfo.xml files')} read).`);
    if (s.metron_asked > 0) {
        parts.push(s.fields_from_metron > 0
            ? `Metron filled ${count(s.fields_from_metron, 'credit', 'credits')} in ${count(s.issues_from_metron, 'issue', 'issues')}${s.files_rewritten > 0 ? `, written into ${count(s.files_rewritten, 'file', 'files')}` : ''}.`
            : `Metron had no Inker, Editor or Translator for the ${count(s.metron_asked, 'issue', 'issues')} asked.`);
    }
    if (s.metron_unavailable) {
        parts.push(`${count(s.metron_left, 'locked Metron issue is', 'locked Metron issues are')} still missing Inker, Editor or Translator: add a Metron login in Settings → Metadata to fill them.`);
    } else if (s.metron_left > 0) {
        parts.push(`${count(s.metron_left, 'issue was', 'issues were')} left for later by Metron's daily budget or rate limit: run it again tomorrow.`);
    }
    if (s.failed > 0) parts.push(`${count(s.failed, 'issue', 'issues')} couldn't be done; the log says why.`);
    return parts.join(' ');
}
