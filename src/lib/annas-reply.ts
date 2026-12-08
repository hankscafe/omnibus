// src/lib/annas-reply.ts
//
// Reading a reply from Anna's Archive's member API, /dyn/api/fast_download.json. Shared by the key
// test (annas-test.ts) and the download resolver (hosters/annas-archive.ts), so both name AA's answers
// the same way. AA answers a refusal with a non-2xx status and a JSON body whose `error` says why:
// 400 "Invalid md5", 401 "Invalid secret key", 403 "Not a member", 404 "Record not found", 429 "No
// downloads left" (see annas-test.ts for the order AA checks them in). A browser-check page
// (Cloudflare or DDoS-Guard) comes back as HTML instead. The caller must ask axios to resolve every
// status (`validateStatus: () => true`); by default axios rejects a non-2xx reply and AA's reason is
// lost (#277: "Request failed with status code 401").

export type AnnasReplyKind =
    | 'link'          // a fast-download link
    | 'challenge'     // an HTML browser-check page instead of the API
    | 'bad_md5'       // 400 Invalid md5
    | 'bad_key'       // 401 Invalid secret key
    | 'not_member'    // 403 Not a member
    | 'no_record'     // 404 Record not found
    | 'no_downloads'  // 429 No downloads left
    | 'other';

export interface AnnasReply {
    kind: AnnasReplyKind;
    status: number;
    /** AA's own `error` text; '' when the reply had none. */
    error: string;
    downloadUrl?: string;
    downloadsLeft?: number;
    downloadsPerDay?: number;
}

export function readAnnasReply(status: number, body: unknown): AnnasReply {
    if (typeof body === 'string' && /<!DOCTYPE html|<html[\s>]/i.test(body)) {
        return { kind: 'challenge', status, error: '' };
    }
    const data: Record<string, unknown> = body && typeof body === 'object' ? body as Record<string, unknown> : {};
    const error = typeof data.error === 'string' ? data.error : '';
    const info = data.account_fast_download_info as { downloads_left?: unknown; downloads_per_day?: unknown } | undefined;
    const reply: AnnasReply = {
        kind: 'other',
        status,
        error,
        downloadsLeft: typeof info?.downloads_left === 'number' ? info.downloads_left : undefined,
        downloadsPerDay: typeof info?.downloads_per_day === 'number' ? info.downloads_per_day : undefined,
    };
    if (typeof data.download_url === 'string' && data.download_url) return { ...reply, kind: 'link', downloadUrl: data.download_url };
    if (status === 429 || /no downloads left/i.test(error)) return { ...reply, kind: 'no_downloads' };
    if (status === 404 || /record not found/i.test(error)) return { ...reply, kind: 'no_record' };
    if (status === 403 || /not a member/i.test(error)) return { ...reply, kind: 'not_member' };
    if (status === 401 || /secret key/i.test(error)) return { ...reply, kind: 'bad_key' };
    if (status === 400 || /invalid md5/i.test(error)) return { ...reply, kind: 'bad_md5' };
    return reply;
}
