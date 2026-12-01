// #304: POST /api/cron (the external heartbeat that also purges old job logs) takes admin API keys
// only. A profile key - made by any signed-in user for a reading app - is refused with 403.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '../../src/app/api/cron/route';

const mocks = vi.hoisted(() => ({
    validateApiKey: vi.fn(),
    jobLogDeleteMany: vi.fn(),
    log: vi.fn(),
}));

vi.mock('../../src/lib/api-auth', () => ({ validateApiKey: mocks.validateApiKey }));
vi.mock('../../src/lib/db', () => ({ prisma: { jobLog: { deleteMany: mocks.jobLogDeleteMany } } }));
vi.mock('../../src/lib/logger', () => ({ Logger: { log: mocks.log } }));

const cronRequest = (key: string) =>
    new NextRequest('http://localhost/api/cron', { method: 'POST', headers: { 'x-api-key': key } });

describe('API Route: POST /api/cron', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.jobLogDeleteMany.mockResolvedValue({ count: 0 });
    });

    it('asks for an admin API key: a reading-app profile key is not enough', async () => {
        mocks.validateApiKey.mockResolvedValueOnce({ valid: true, user: null, keyType: 'ADMIN_KEY' });
        const req = cronRequest('admin_key');

        await POST(req);

        expect(mocks.validateApiKey).toHaveBeenCalledWith(req, { adminOnly: true });
    });

    it('answers a refused profile key with 403 and the reason, and purges nothing', async () => {
        const reason = 'This endpoint takes an API key from Settings → Access & Security.';
        mocks.validateApiKey.mockResolvedValueOnce({ valid: false, user: null, keyType: null, status: 403, error: reason });

        const res = await POST(cronRequest('omn_reader_key'));

        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe(reason);
        expect(mocks.jobLogDeleteMany).not.toHaveBeenCalled();
    });

    it('answers an invalid key with 401 and purges nothing', async () => {
        mocks.validateApiKey.mockResolvedValueOnce({ valid: false, user: null, keyType: null, error: 'Invalid API Key.' });

        const res = await POST(cronRequest('nope'));

        expect(res.status).toBe(401);
        expect((await res.json()).error).toBe('Invalid API Key.');
        expect(mocks.jobLogDeleteMany).not.toHaveBeenCalled();
    });

    it('with an admin API key, purges job logs older than 7 days', async () => {
        mocks.validateApiKey.mockResolvedValueOnce({ valid: true, user: null, keyType: 'ADMIN_KEY' });

        const res = await POST(cronRequest('admin_key'));

        expect(res.status).toBe(200);
        expect((await res.json()).success).toBe(true);
        expect(mocks.jobLogDeleteMany).toHaveBeenCalledTimes(1);
        const cutoff = mocks.jobLogDeleteMany.mock.calls[0][0].where.createdAt.lt as Date;
        const daysBack = (Date.now() - cutoff.getTime()) / 86_400_000;
        expect(daysBack).toBeGreaterThan(6.9);
        expect(daysBack).toBeLessThan(7.1);
    });
});
