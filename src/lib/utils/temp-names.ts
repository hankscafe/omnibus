// src/lib/utils/temp-names.ts
//
// The names the app gives its temp files, the same shapes the engine uses (converter.rs
// temp_sibling / kept_original_path), so one set of patterns (src/lib/temp-sweep.ts) knows them all.
import path from 'path';
import crypto from 'crypto';

/** A file name cut to at most 120 bytes, so a hidden name built from it plus a suffix fits in 255. */
export function cappedName(target: string): string {
    let short = '';
    for (const ch of path.basename(target)) {
        if (Buffer.byteLength(short + ch) > 120) break;
        short += ch;
    }
    return short;
}

/**
 * Where to build a replacement for `target` before moving it into place: beside it (same mount, so
 * the move is a rename), unique per call, hidden and ending in ".tmp" so no scan or watched-folder
 * walk takes a half-written archive for a comic. ".<name>.<tag>-<12 hex>.tmp", the engine's shape.
 */
export function tempSibling(target: string, tag: string): string {
    return path.join(path.dirname(target), `.${cappedName(target)}.${tag}-${crypto.randomBytes(6).toString('hex')}.tmp`);
}
