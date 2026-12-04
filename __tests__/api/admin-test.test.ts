import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/admin/test/route';
import { makePostJson } from '../helpers/request';

const mocks = vi.hoisted(() => ({
    post: vi.fn(),
    get: vi.fn(),
    findUniqueSetting: vi.fn(),
    getServerSession: vi.fn(),
}));

vi.mock('axios', () => ({ default: { post: mocks.post, get: mocks.get } }));
vi.mock('next-auth/next', () => ({ getServerSession: mocks.getServerSession }));
vi.mock('@/lib/metron/client', () => ({ authFromSettings: vi.fn(), metronGet: vi.fn() }));
vi.mock('@/lib/db', () => ({
    prisma: { systemSetting: { findUnique: mocks.findUniqueSetting } },
}));

const createReq = makePostJson('http://localhost/api/admin/test');
const config = {
    clientType: 'transmission', url: 'http://transmission:9091', user: 'rpc-user', pass: 'rpc-pass',
};

describe('Admin Transmission connection test', () => {
    beforeEach(() => {
        mocks.post.mockReset();
        mocks.findUniqueSetting.mockResolvedValue({ value: 'true' });
        mocks.getServerSession.mockResolvedValue({ user: { role: 'ADMIN' } });
    });

    it('succeeds when the daemon returns its version', async () => {
        mocks.post.mockResolvedValueOnce({ data: { result: 'success', arguments: { version: '4.0.6' } } });

        const response = await POST(createReq({ type: 'clients', config }));

        expect(await response.json()).toEqual({ success: true, message: 'Transmission Connected! (4.0.6)' });
        expect(mocks.post).toHaveBeenCalledWith(
            'http://transmission:9091/transmission/rpc',
            { method: 'session-get', arguments: {}, tag: 1 },
            expect.objectContaining({ auth: { username: 'rpc-user', password: 'rpc-pass' } }),
        );
    });

    it('fails when the daemon responds without a version', async () => {
        mocks.post.mockResolvedValueOnce({ data: { jsonrpc: '2.0', result: {} } });

        const response = await POST(createReq({ type: 'clients', config }));

        expect(await response.json()).toEqual({
            success: false,
            message: 'Transmission responded without a version. Check the RPC endpoint and credentials.',
            code: 'CONNECTION_ERROR',
        });
    });
});

// Settings → Metadata → ComicVine → Test Connection used to show only "Request failed with status
// code 403" (a Discord report, 2026-12-04). It now says which refusal it was.
describe('Admin ComicVine connection test', () => {
    const refused = (status: number, headers: Record<string, string>, data: unknown) =>
        Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, headers, data } });

    beforeEach(() => {
        mocks.get.mockReset();
        mocks.findUniqueSetting.mockResolvedValue({ value: 'true' });
        mocks.getServerSession.mockResolvedValue({ user: { role: 'ADMIN' } });
    });

    it('connects with Omnibus/1.0 as the User-Agent', async () => {
        mocks.get.mockResolvedValueOnce({ status: 200, data: { status_code: 1 } });

        const response = await POST(createReq({ type: 'comicvine', config: { cv_api_key: 'abc' } }));

        expect(await response.json()).toEqual({ success: true, message: 'ComicVine Connected!' });
        expect(mocks.get).toHaveBeenCalledWith('https://comicvine.gamespot.com/api/types/',
            expect.objectContaining({ headers: expect.objectContaining({ 'User-Agent': 'Omnibus/1.0' }) }));
    });

    it("names a Cloudflare challenge on the server's IP", async () => {
        mocks.get.mockRejectedValueOnce(refused(403, { 'cf-mitigated': 'challenge' }, '<title>Just a moment...</title>'));

        const body = await (await POST(createReq({ type: 'comicvine', config: { cv_api_key: 'abc' } }))).json();

        expect(body.success).toBe(false);
        expect(body.message).toMatch(/Cloudflare protection is challenging this server's IP address \(HTTP 403\)/);
    });

    it('names a bad API key', async () => {
        mocks.get.mockRejectedValueOnce(refused(401, {}, { error: 'Invalid API Key', status_code: 100 }));

        const body = await (await POST(createReq({ type: 'comicvine', config: { cv_api_key: 'abc' } }))).json();

        expect(body.message).toMatch(/API key is invalid \(HTTP 401\)/);
    });

    it('keeps the plain message for a failure that is not a refusal', async () => {
        mocks.get.mockRejectedValueOnce(new Error('timeout of 10000ms exceeded'));

        const body = await (await POST(createReq({ type: 'comicvine', config: { cv_api_key: 'abc' } }))).json();

        expect(body.message).toBe('timeout of 10000ms exceeded');
    });
});