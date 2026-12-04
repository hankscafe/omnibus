// __tests__/lib/comicvine-refusal.test.ts
// A ComicVine 401/403 names its cause: a bad API key, a Cloudflare challenge on the server's IP, a
// Cloudflare block (with its error number), ComicVine's own bot filter, or a 403 that says nothing.
// It used to reach the logs and Settings → Test Connection only as "Request failed with status code
// 403". The bodies below are what each one really sends (probed 2026-12-04); the engine's
// comicvine_refusal.rs tests classify the same cases.
import { describe, it, expect } from 'vitest';
import {
    classifyComicVineRefusal, describeComicVineRefusal, comicVineRefusalMessage,
} from '@/lib/metadata/comicvine-refusal';

const CHALLENGE_PAGE = '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title>';
const BOT_FILTER_PAGE = '<html> <body> \t<h1>Wordpress RSS Reader, Anonymous Bot or Scraper Blocked</h1> \t<p> \t\tSorry we do not allow';
const INVALID_KEY = '{"error":"Invalid API Key","limit":0,"offset":0,"number_of_page_results":0,"number_of_total_results":0,"status_code":100,"results":[]}';
// What a user's server behind a VPN got on 2026-12-04, with a made-up key; the same request from
// elsewhere got INVALID_KEY. So ComicVine sends it for a blocked IP address, whatever the key.
const KEY_BLOCKED_PAGE = '<html> <body> <h1>API Key Blocked</h1> <p> Your API key was blocked due to malicious use. </p>';

describe('classifyComicVineRefusal', () => {
    it.each([
        { name: 'a 401 (bad key)', status: 401, cf: null, body: INVALID_KEY, expected: { kind: 'invalid-key' } },
        { name: 'a challenge flagged by cf-mitigated', status: 403, cf: 'challenge', body: '', expected: { kind: 'cloudflare-challenge' } },
        { name: 'a challenge page with no header', status: 403, cf: null, body: CHALLENGE_PAGE, expected: { kind: 'cloudflare-challenge' } },
        { name: 'a Cloudflare block (text)', status: 403, cf: null, body: 'error code: 1010', expected: { kind: 'cloudflare-block', code: '1010' } },
        { name: 'a Cloudflare block (page)', status: 403, cf: null, body: '<span class="cf-error-code">1020</span>', expected: { kind: 'cloudflare-block', code: '1020' } },
        { name: "ComicVine's bot filter", status: 403, cf: null, body: BOT_FILTER_PAGE, expected: { kind: 'bot-filter' } },
        { name: "ComicVine's API Key Blocked page", status: 403, cf: null, body: KEY_BLOCKED_PAGE, expected: { kind: 'api-key-blocked' } },
        { name: 'the same block, its sentence alone', status: 403, cf: null, body: 'Your API key was blocked due to malicious use.', expected: { kind: 'api-key-blocked' } },
        { name: 'the same block, its title alone', status: 403, cf: null, body: '<h1>API Key Blocked</h1>', expected: { kind: 'api-key-blocked' } },
        { name: 'a bare 403', status: 403, cf: null, body: 'Forbidden', expected: { kind: 'unexplained-403' } },
        { name: 'a 404', status: 404, cf: null, body: '{"error":"Object Not Found"}', expected: null },
        { name: 'a rate limit', status: 420, cf: null, body: '', expected: null },
        { name: 'a 500', status: 500, cf: null, body: 'error code: 1010', expected: null },
    ])('$name', ({ status, cf, body, expected }) => {
        expect(classifyComicVineRefusal(status, cf, body)).toEqual(expected);
    });
});

describe('describeComicVineRefusal', () => {
    it('says what each refusal means and what to look at', () => {
        expect(describeComicVineRefusal({ kind: 'invalid-key' })).toMatch(/API key is invalid \(HTTP 401\).*Settings → Metadata/);
        expect(describeComicVineRefusal({ kind: 'cloudflare-challenge' })).toMatch(/Cloudflare protection is challenging this server's IP address \(HTTP 403\).*VPN, a proxy or a hosting provider/);
        expect(describeComicVineRefusal({ kind: 'cloudflare-block', code: '1010' })).toMatch(/Cloudflare protection blocked this server \(HTTP 403, Cloudflare error 1010\)/);
        expect(describeComicVineRefusal({ kind: 'bot-filter' })).toMatch(/bot filter blocked the request \(HTTP 403\).*"Omnibus\/1\.0"/);
        expect(describeComicVineRefusal({ kind: 'api-key-blocked' })).toMatch(/blocked the request for "malicious use" \(HTTP 403, "API Key Blocked"\).*a blocked IP address whatever the key.*VPN or proxy address/);
        expect(describeComicVineRefusal({ kind: 'unexplained-403' })).toMatch(/refused the request \(HTTP 403\) without saying why/);
    });
});

describe('comicVineRefusalMessage (a thrown axios error)', () => {
    const axiosError = (status: number, headers: unknown, data: unknown) =>
        Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, headers, data } });

    it('reads the cf-mitigated header from a plain header object, any case', () => {
        expect(comicVineRefusalMessage(axiosError(403, { 'CF-Mitigated': 'challenge' }, ''))).toMatch(/challenging this server's IP address/);
    });

    it('reads it through AxiosHeaders.get', () => {
        const headers = { get: (name: string) => (name.toLowerCase() === 'cf-mitigated' ? 'challenge' : undefined) };
        expect(comicVineRefusalMessage(axiosError(403, headers, ''))).toMatch(/challenging this server's IP address/);
    });

    it('reads a text body, a parsed JSON body, and a Buffer body', () => {
        expect(comicVineRefusalMessage(axiosError(403, {}, 'error code: 1010'))).toMatch(/Cloudflare error 1010/);
        expect(comicVineRefusalMessage(axiosError(401, {}, JSON.parse(INVALID_KEY)))).toMatch(/API key is invalid/);
        // A 403 is named by its words, so they must be read from a parsed body too: axios parses any
        // JSON reply. (This body is made up; the probes saw the bot filter only as HTML.)
        expect(comicVineRefusalMessage(axiosError(403, {}, { error: 'Anonymous Bot or Scraper Blocked' }))).toMatch(/bot filter/);
        expect(comicVineRefusalMessage(axiosError(403, {}, Buffer.from(BOT_FILTER_PAGE)))).toMatch(/bot filter/);
    });

    it('is null for anything that is not a 401/403 reply', () => {
        expect(comicVineRefusalMessage(axiosError(404, {}, ''))).toBeNull();
        expect(comicVineRefusalMessage(new Error('connect ETIMEDOUT'))).toBeNull();
        expect(comicVineRefusalMessage('a string')).toBeNull();
        expect(comicVineRefusalMessage(null)).toBeNull();
    });
});
