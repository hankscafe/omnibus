// MangaBaka coverage check's report (v1.4.12-beta.053): the finding types and the summary, kept apart from the
// client in mangabaka.ts so the Settings card can import them (no server-only imports here).

export interface BakaSeries { id: number; title: string | null; url: string }

export interface BakaEdition {
    id: string;
    title: string | null;
    /** ISO 639-1, e.g. "en". */
    language: string | null;
    publisher: string | null;
    edition: string | null;
    /** "paperback", "hardcover", "digital"… */
    medium: string | null;
    volumes: number | null;
}

export interface WorksSummary {
    /** All the edition's volumes, as MangaBaka counts them. */
    total: number | null;
    /** Volumes looked at (the first page only - never the whole list). */
    looked: number;
    withDate: number;
    withIsbn: number;
    withCover: number;
    first: { volume: string | null; releaseDate: string | null; isbn: string | null } | null;
}

export interface Base { seriesId: string; name: string }
export type ProbeFinding =
    | (Base & { status: 'found'; baka: BakaSeries; editions: number; english: BakaEdition | null; englishEditions: number; works: WorksSummary | null; missing: string[] })
    | (Base & { status: 'not_found' })
    | (Base & { status: 'paused'; retryAfterS: number })
    | (Base & { status: 'error'; detail: string });

export interface ProbeSummary {
    checked: number;
    found: number;
    notFound: number;
    failed: number;
    withEnglish: number;
    withPrint: number;
    withDates: number;
    withIsbns: number;
    withCovers: number;
    missing: string[];
}

export function summarizeProbe(findings: ProbeFinding[]): ProbeSummary {
    const found = findings.filter((f): f is Extract<ProbeFinding, { status: 'found' }> => f.status === 'found');
    const english = found.filter(f => f.english);
    return {
        checked: findings.filter(f => f.status !== 'paused').length,
        found: found.length,
        notFound: findings.filter(f => f.status === 'not_found').length,
        failed: findings.filter(f => f.status === 'error').length,
        withEnglish: english.length,
        withPrint: english.filter(f => f.english?.medium !== 'digital').length,
        withDates: english.filter(f => (f.works?.withDate ?? 0) > 0).length,
        withIsbns: english.filter(f => (f.works?.withIsbn ?? 0) > 0).length,
        withCovers: english.filter(f => (f.works?.withCover ?? 0) > 0).length,
        missing: [...new Set(found.flatMap(f => f.missing))].sort(),
    };
}
