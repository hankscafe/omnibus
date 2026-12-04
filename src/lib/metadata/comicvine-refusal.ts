// src/lib/metadata/comicvine-refusal.ts
//
// A ComicVine 401/403, named. ComicVine sits behind Cloudflare, so "Request failed with status code
// 403" can mean five different things, and only the reply's body and headers tell them apart:
//   - Cloudflare challenging the server's IP (`cf-mitigated: challenge`, a "Just a moment..." page).
//     A browser passes it; an app can't. Usual cause: traffic leaving through a VPN, a proxy or a
//     hosting provider's network.
//   - A Cloudflare block ("error code: 1010" and the like): by IP address or by how a request looks.
//   - ComicVine's own bot filter ("Anonymous Bot or Scraper Blocked"): no User-Agent, or a scraper's.
//   - ComicVine's "API Key Blocked ... due to malicious use" page. Despite the wording, ComicVine sends
//     it for a blocked IP address whatever the key (seen 2026-12-04 from a VPN with a made-up key).
//   - A 403 that says nothing.
// A 401 is ComicVine saying the API key is invalid. Anything else is left to the caller.
// Engine parity: omnibus-engine/src/comicvine_refusal.rs classifies the same way, with the same words.

export type ComicVineRefusal =
    | { kind: 'invalid-key' }
    | { kind: 'cloudflare-challenge' }
    | { kind: 'cloudflare-block'; code: string }
    | { kind: 'bot-filter' }
    | { kind: 'api-key-blocked' }
    | { kind: 'unexplained-403' };

const CHALLENGE_PAGE = /Just a moment|challenge-platform|cf_chl_/i;
const CLOUDFLARE_ERROR_CODE = /error code[^0-9]{0,4}(\d{4})(?!\d)|cf-error-code[^0-9]{0,40}(\d{4})(?!\d)/i;
const BOT_FILTER_PAGE = /Anonymous Bot or Scraper Blocked/i;
const KEY_BLOCKED_PAGE = /API Key Blocked|blocked due to malicious use/i;

/** Which refusal a ComicVine reply is, from its status, its `cf-mitigated` header and its body. */
export function classifyComicVineRefusal(status: number, cfMitigated: string | null | undefined, body: string): ComicVineRefusal | null {
    if (status === 401) return { kind: 'invalid-key' };
    if (status !== 403) return null;
    if (cfMitigated?.toLowerCase() === 'challenge' || CHALLENGE_PAGE.test(body)) return { kind: 'cloudflare-challenge' };
    const blocked = CLOUDFLARE_ERROR_CODE.exec(body);
    if (blocked) return { kind: 'cloudflare-block', code: blocked[1] ?? blocked[2] };
    if (BOT_FILTER_PAGE.test(body)) return { kind: 'bot-filter' };
    if (KEY_BLOCKED_PAGE.test(body)) return { kind: 'api-key-blocked' };
    return { kind: 'unexplained-403' };
}

/** What the refusal means, and what to look at - for Test Connection and the logs. */
export function describeComicVineRefusal(refusal: ComicVineRefusal): string {
    switch (refusal.kind) {
        case 'invalid-key':
            return 'ComicVine says the API key is invalid (HTTP 401). Copy it again from comicvine.gamespot.com/api and save it in Settings → Metadata.';
        case 'cloudflare-challenge':
            return "ComicVine's Cloudflare protection is challenging this server's IP address (HTTP 403), and an app can't answer that challenge. It usually means Omnibus's traffic goes out through a VPN, a proxy or a hosting provider's network. The same IP can still work in a browser.";
        case 'cloudflare-block':
            return `ComicVine's Cloudflare protection blocked this server (HTTP 403, Cloudflare error ${refusal.code}). Cloudflare blocks by IP address or by how a request looks; a VPN, a proxy or a hosting provider's IP address is the usual cause.`;
        case 'bot-filter':
            return `ComicVine's bot filter blocked the request (HTTP 403). It blocks requests with no User-Agent or a scraper's. Omnibus sends "Omnibus/1.0", so a proxy or a custom User-Agent header may be replacing it.`;
        case 'api-key-blocked':
            return `ComicVine blocked the request for "malicious use" (HTTP 403, "API Key Blocked"). Despite its wording, ComicVine sends this for a blocked IP address whatever the key, so the usual cause is a VPN or proxy address that someone else overused. Run Omnibus outside the VPN or switch VPN servers; if it still happens, the key itself may be blocked.`;
        case 'unexplained-403':
            return "ComicVine refused the request (HTTP 403) without saying why. If ComicVine works in your browser, its Cloudflare protection may be blocking this server's IP address.";
    }
}

/** A header from axios's response headers: an AxiosHeaders (`get`) or a plain object, any case. */
function headerValue(headers: unknown, name: string): string | undefined {
    if (!headers || typeof headers !== 'object') return undefined;
    const getter = (headers as { get?: unknown }).get;
    if (typeof getter === 'function') {
        const value: unknown = getter.call(headers, name);
        if (value !== undefined && value !== null) return String(value);
    }
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
        if (key.toLowerCase() === name && value !== undefined && value !== null) return String(value);
    }
    return undefined;
}

/** The reply's body as text: axios hands over a string, parsed JSON, or bytes. Capped. */
function bodyText(data: unknown): string {
    let text = '';
    if (typeof data === 'string') text = data;
    else if (Buffer.isBuffer(data)) text = data.toString('utf8');
    else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString('utf8');
    else if (data && typeof data === 'object') {
        try { text = JSON.stringify(data); } catch { text = ''; }
    }
    return text.slice(0, 64 * 1024);
}

/** For an error thrown by a ComicVine request: the sentence that says why ComicVine refused it, or null. */
export function comicVineRefusalMessage(error: unknown): string | null {
    const response = (error as { response?: { status?: unknown; headers?: unknown; data?: unknown } } | null | undefined)?.response;
    if (!response || typeof response.status !== 'number') return null;
    const refusal = classifyComicVineRefusal(response.status, headerValue(response.headers, 'cf-mitigated'), bodyText(response.data));
    return refusal ? describeComicVineRefusal(refusal) : null;
}
