// When a save of the web reader's position finishes an issue (POST /api/progress).
//
// A long issue counts as finished within FINISHED_SLACK_PAGES of its end, so a back-cover ad or a
// letters page doesn't keep it "in progress". That slack swallowed a short file whole: a 1-2 page
// file was finished on page 0 - where it opens - so the reader's automatic save ~2 s after opening
// marked it read (beta.061). A short file is finished on its last page instead, and never on its
// first, so opening it never finishes it.
//
// A save past the last page (page >= total) is an explicit finish and always counts: Mark as Read,
// Next Issue, turning past the last page, and the series page's read toggle (100 of 100).
// KOReader and the Komga apps keep their own rules (koreader-progress.ts, the Komga read-progress
// route); this is only the web reader's.

/** Pages before the end that still count as finished, for an issue longer than SHORT_FILE_PAGES. */
export const FINISHED_SLACK_PAGES = 2;
/** At or under this many pages only the last page finishes a file, and never its first. */
export const SHORT_FILE_PAGES = 3;

export function isFinishedAt(page: number, total: number): boolean {
    if (page >= total) return true;
    if (total <= SHORT_FILE_PAGES) return page > 0 && page >= total - 1;
    return page >= total - FINISHED_SLACK_PAGES;
}
