import { describe, it, expect, vi } from 'vitest';
import { HosterEngine } from '@/lib/hosters';
import axios from 'axios';
import { loggerLog } from '../helpers/setup-global';

// 1. Hoist the mocks
const mocks = vi.hoisted(() => ({
    findFirstHoster: vi.fn(),
    log: vi.fn(),
    noteHosterLimit: vi.fn()
}));

// 2. Mock Axios and Database
vi.mock('axios');
vi.mock('@/lib/db', () => ({
    prisma: { hosterAccount: { findFirst: mocks.findFirstHoster } }
}));
vi.mock('@/lib/utils/system-flags', () => ({ noteHosterLimit: mocks.noteHosterLimit }));

describe('Download Pipeline: Hoster Engine', () => {

    it('should resolve Pixeldrain links, attach Premium API headers, and trace debug logs', async () => {
        mocks.findFirstHoster.mockResolvedValueOnce({ apiKey: 'premium_key_123', isActive: true });
        vi.mocked(axios.head).mockResolvedValueOnce({ status: 200 } as any);

        const result = await HosterEngine.resolveLink('https://pixeldrain.com/u/FILE123', 'pixeldrain');

        expect(result.success).toBe(true);
        expect(result.directUrl).toBe('https://pixeldrain.com/api/file/FILE123');
        expect(result.headers?.Authorization).toContain('Basic ');

        // NEW: Assert our new debug logs traced the execution
        expect(loggerLog).toHaveBeenCalledWith(
            expect.stringContaining('[Hoster Engine] Attempting to resolve pixeldrain link...'),
            'info'
        );
        expect(loggerLog).toHaveBeenCalledWith(
            expect.stringContaining('[Pixeldrain Debug] Performing HEAD request to verify file availability'),
            'debug'
        );
    });

    // A 429 is PixelDrain's download limit: typed as `limited`, stamped for System Health, and its text
    // fits whether a key is set. It never says "rate limited" - that phrase routes a failure as a
    // GetComics 429 (queue.ts, download.rs). Any other failure says what it was and stamps nothing.
    it('names a Pixeldrain 429 as its download limit, stamps it, and passes any other failure on', async () => {
        mocks.noteHosterLimit.mockClear();
        mocks.findFirstHoster.mockResolvedValue(null);
        const http = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

        vi.mocked(axios.head).mockRejectedValueOnce(http(429));
        const free = await HosterEngine.resolveLink('https://pixeldrain.com/u/FILE123', 'pixeldrain');
        expect(free.success).toBe(false);
        expect(free.limited).toBe(true);
        expect(free.error).toMatch(/free download limit is used up/);
        expect(free.error).toMatch(/API key/);
        expect(free.error).not.toMatch(/rate limited/i);
        expect(mocks.noteHosterLimit).toHaveBeenCalledWith('pixeldrain');
        expect(loggerLog).toHaveBeenCalledWith('[Pixeldrain] The availability check answered HTTP 429.', 'info');

        // With a key set, it doesn't tell the admin to add one.
        mocks.findFirstHoster.mockResolvedValueOnce({ apiKey: 'premium_key_123', isActive: true });
        vi.mocked(axios.head).mockRejectedValueOnce(http(429));
        const keyed = await HosterEngine.resolveLink('https://pixeldrain.com/u/FILE123', 'pixeldrain');
        expect(keyed.limited).toBe(true);
        expect(keyed.error).toMatch(/with the API key/);
        expect(keyed.error).not.toMatch(/free download limit|rate limited/i);

        mocks.noteHosterLimit.mockClear();
        vi.mocked(axios.head).mockRejectedValueOnce(http(404));
        const missing = await HosterEngine.resolveLink('https://pixeldrain.com/u/FILE123', 'pixeldrain');
        expect(missing.error).toBe('Pixeldrain Error: Request failed with status code 404');
        expect(missing.limited).toBeUndefined();
        expect(mocks.noteHosterLimit).not.toHaveBeenCalled();
    });

    it('should block Annas Archive automated downloads if no API key is present', async () => {
        mocks.findFirstHoster.mockResolvedValueOnce(null); // No premium account configured

        const result = await HosterEngine.resolveLink('https://annas-archive.org/md5/12345', 'annas_archive');

        // Omnibus should block it and return an error so the user has to solve the captcha manually
        expect(result.success).toBe(false);
        expect(result.error).toBe("Anna's Archive requires a Premium API Key for automated downloads. Add one under Settings → Downloads → Hoster Accounts.");
        expect(axios.get).not.toHaveBeenCalled();
    });

    it('should successfully download from Annas Archive if an API key is present', async () => {
        mocks.findFirstHoster.mockResolvedValueOnce({ apiKey: 'anna_key_123', isActive: true });
        
        vi.mocked(axios.get).mockResolvedValueOnce({
            data: { download_url: 'https://fast.annas-archive.org/file.cbz' }
        } as any);

        const result = await HosterEngine.resolveLink('https://annas-archive.org/md5/12345', 'annas_archive');

        expect(result.success).toBe(true);
        expect(result.directUrl).toBe('https://fast.annas-archive.org/file.cbz');
    });
});

// #277 follow-up: Anna's Archive answers every refusal with a non-2xx status and a JSON `error` saying
// why. axios rejects a non-2xx reply unless the call says otherwise, so the resolver used to report
// "Request failed with status code 401" for each of them, and the download path then held the link
// as "needs a premium API key" whatever the reason was.
describe("Anna's Archive refusals name AA's reason", () => {
    const AA_LINK = 'https://annas-archive.gl/md5/d6e1dc51a50726f00ec438af21952a45';

    // What real axios does: a status the call's validateStatus refuses (by default anything outside
    // 2xx) rejects with the reply attached; any other status resolves.
    const aaAnswers = (status: number, data: unknown) => {
        vi.mocked(axios.get).mockImplementationOnce(async (_url: string, config?: any) => {
            const accepts = config?.validateStatus ?? ((s: number) => s >= 200 && s < 300);
            if (!accepts(status)) {
                throw Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
            }
            return { status, data } as any;
        });
    };
    const resolveWithKey = async () => {
        mocks.findFirstHoster.mockResolvedValueOnce({ apiKey: 'anna_key_123', isActive: true });
        return HosterEngine.resolveLink(AA_LINK, 'annas_archive');
    };

    it('a refused key says so, in AA words, and where the key lives', async () => {
        aaAnswers(401, { download_url: null, error: 'Invalid secret key' });
        const result = await resolveWithKey();
        expect(result.success).toBe(false);
        expect(result.error).toBe("Anna's Archive refused the API key (Invalid secret key). Check the key under Settings → Downloads → Hoster Accounts.");
    });

    it('an account without membership says so', async () => {
        aaAnswers(403, { download_url: null, error: 'Not a member' });
        const result = await resolveWithKey();
        expect(result.error).toBe("Anna's Archive: Not a member. The key's account has no active membership, which fast downloads need.");
    });

    it('a file AA has no fast download for says so', async () => {
        aaAnswers(404, { download_url: null, error: 'Record not found' });
        const result = await resolveWithKey();
        expect(result.error).toBe("Anna's Archive has no fast download for this file (Record not found).");
    });

    it("a day's allowance used up says so, and when downloads come back", async () => {
        aaAnswers(429, { download_url: null, error: 'No downloads left' });
        const result = await resolveWithKey();
        expect(result.error).toBe("Anna's Archive: no fast downloads left today. They come back as older ones age out (it counts the last 18 hours).");
    });

    it("a link whose md5 AA refuses says so", async () => {
        aaAnswers(400, { download_url: null, error: 'Invalid md5' });
        const result = await resolveWithKey();
        expect(result.error).toBe("Anna's Archive refused the link's md5 (Invalid md5).");
    });

    it('a browser-check page instead of the API says so', async () => {
        aaAnswers(403, '<!DOCTYPE html><html><head><title>DDoS-Guard</title></head></html>');
        const result = await resolveWithKey();
        expect(result.error).toBe("Anna's Archive answered with a browser-check page (Cloudflare or DDoS-Guard) instead of its API.");
    });

    it("any other refusal passes AA's own text on, or the status when there is none", async () => {
        aaAnswers(500, { download_url: null, error: 'Internal error' });
        expect((await resolveWithKey()).error).toBe("Anna's Archive: Internal error");

        aaAnswers(502, '');
        expect((await resolveWithKey()).error).toBe("Anna's Archive answered HTTP 502 without a download link.");

        aaAnswers(200, {});
        expect((await resolveWithKey()).error).toBe("Anna's Archive answered HTTP 200 without a download link.");
    });

    it('a request that never got an answer says what happened', async () => {
        vi.mocked(axios.get).mockRejectedValueOnce(new Error('timeout of 15000ms exceeded'));
        const result = await resolveWithKey();
        expect(result.success).toBe(false);
        expect(result.error).toBe("Anna's Archive: timeout of 15000ms exceeded");
    });

    it('still hands back the fast-download link when AA gives one', async () => {
        aaAnswers(200, { download_url: 'https://fast.example/file.cbz', account_fast_download_info: { downloads_left: 7, downloads_per_day: 25 } });
        const result = await resolveWithKey();
        expect(result).toEqual({ success: true, directUrl: 'https://fast.example/file.cbz' });
    });
});