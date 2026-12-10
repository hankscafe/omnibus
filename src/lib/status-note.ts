// src/lib/status-note.ts
//
// Request.statusNote: WHY a request is where it is, shown to admins in Request Management - the
// sources a search tried (NOT_FOUND), a stall's reason, a review's reason, an import that can't run.
//
// A note belongs to the status it was written with. db.ts runs every request write through
// withStatusNoteRule: a write that changes the status without a note of its own clears it, so a
// request that moves on (a new search, a download, an import, a cancel) never carries a stale reason,
// and no write site has to remember to clear it. Kept free of imports: db.ts depends on it.

/** What a NOT_FOUND request says when the engine sent no per-source summary (an older engine). */
export const NOT_FOUND_FALLBACK_NOTE = 'Searched every enabled source; none had it.';

type WithNote<T> = T & { statusNote?: string | null; statusNoteAt?: Date | null; reviewHeld?: boolean; directDownloadAt?: Date | null; heldFor?: string | null };

export function withStatusNoteRule<T>(data: T): WithNote<T> {
    if (!data || typeof data !== 'object') return data as WithNote<T>;
    const out: Record<string, unknown> = { ...(data as Record<string, unknown>) };
    if ('status' in out && !('statusNote' in out)) {
        out.statusNote = null;
        out.statusNoteAt = null;
    } else if ('statusNote' in out && !('statusNoteAt' in out)) {
        out.statusNoteAt = out.statusNote == null ? null : new Date();
    }
    // beta.023: a review held for a person (Request.reviewHeld) is held by the status written with it.
    if ('status' in out && !('reviewHeld' in out)) out.reviewHeld = false;
    // beta.024: so is a running direct download's stamp (Request.directDownloadAt): a request that moved
    // on is never taken for a download nothing runs (stuck-downloads.ts).
    if ('status' in out && !('directDownloadAt' in out)) out.directDownloadAt = null;
    // beta.035: and so is a hold for a paused service (Request.heldFor, held-downloads.ts).
    if ('status' in out && !('heldFor' in out)) out.heldFor = null;
    return out as WithNote<T>;
}

// beta.022: Request.importFailures counts the failed imports of the download a request has (importer.ts).
// A write that points the request at another download - a new downloadLink - without a count of its own
// starts it over: those failures were the old download's. Applied by db.ts beside the note rule.
export function withImportCountRule<T>(data: T): T & { importFailures?: number } {
    if (!data || typeof data !== 'object') return data as T & { importFailures?: number };
    if ('downloadLink' in data && !('importFailures' in data)) return { ...data, importFailures: 0 };
    return data as T & { importFailures?: number };
}

/** A reason written for an alert (Markdown bold for Discord) as a plain note; null when there is none. */
export function plainNote(text: string | null | undefined): string | null {
    const plain = (text ?? '').replace(/\*\*/g, '').trim();
    return plain ? plain : null;
}
