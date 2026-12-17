// src/types/api/interactive-search.ts
//
// GET /api/search/interactive?q=<text>[&year=<yyyy>][&isManga=true] - the Interactive Search dialog's live
// release search. The route forwards it to the engine's /api/search/interactive and passes the engine's
// reply through as it is.

/** One release, as the engine serializes it (ProwlarrResult in omnibus-engine/src/prowlarr.rs - Prowlarr's
 *  hits and GetComics' downloads share it). */
export interface InteractiveSearchResult {
    guid: string;
    title: string;
    /** Bytes; 0 when unknown. */
    size: number;
    indexer: string;
    seeders: number;
    peers: number;
    infoUrl: string;
    downloadUrl: string;
    /** 'torrent' or 'usenet' from Prowlarr; 'ddl' for GetComics. */
    protocol: string;
    /** "N/A" for a GetComics download. */
    publishDate: string;
    infoHash: string | null;
    /** Prowlarr only: the query of the search ladder that found it, and its rung (0 = the exact term). */
    matchedQuery?: string;
    queryRung?: number;
    /** Prowlarr's grab count, when the indexer gives one (Usenet indexers do); absent otherwise. The engine
     *  passes it through since beta.045 - every Usenet row read "Grabs: 0" before. (A direct download has no
     *  age either: its publishDate is "N/A", and the dialog shows "-".) */
    grabs?: number;
}

/** The reply, or `{ error }` (with a 4xx/5xx). */
export interface InteractiveSearchReply {
    prowlarr?: InteractiveSearchResult[];
    getcomics?: InteractiveSearchResult[];
    error?: string;
    /** beta.057: a source the search couldn't fully use (GetComics rate limiting us), said in the dialog. */
    notice?: string;
}
