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
});
