import { describe, it, expect, vi, beforeEach } from 'vitest';

// db.ts instantiates a PrismaClient at module load; stub @prisma/client so importing the module
// doesn't require a generated client or a DB connection.
// The extension it is given is kept, to run its request write rules.
vi.mock('@prisma/client', () => ({
    PrismaClient: class { $extends(ext: unknown) { mocks.extension = ext; return this; } }
}));

const mocks = vi.hoisted(() => ({ decryptSecret: vi.fn(), extension: null as unknown }));
vi.mock('@/lib/encryption', () => ({ decryptSecret: mocks.decryptSecret }));

import { decryptSettingRow } from '@/lib/db';

// Regression guard for the beta.058 GCM migration: encryptSecret started emitting enc:v2: (GCM), but
// this read-side extension only recognized enc:v1: (CBC), so newly-saved secret settings (cv_api_key,
// prowlarr_key, …) came back as the raw encrypted blob — "the API key won't save / doesn't work".
describe('db: SystemSetting decrypt-on-read extension', () => {
    beforeEach(() => {
        mocks.decryptSecret.mockImplementation(async (v: string) => `PLAIN(${v})`);
    });

    it('decrypts a current-format (enc:v2: GCM) secret-key value', async () => {
        const out = await decryptSettingRow({ key: 'cv_api_key', value: 'enc:v2:iv:tag:ct' });
        expect(out.value).toBe('PLAIN(enc:v2:iv:tag:ct)');
        expect(mocks.decryptSecret).toHaveBeenCalledWith('enc:v2:iv:tag:ct');
    });

    it('still decrypts a legacy (enc:v1: CBC) secret-key value', async () => {
        const out = await decryptSettingRow({ key: 'prowlarr_key', value: 'enc:v1:iv:ct' });
        expect(out.value).toBe('PLAIN(enc:v1:iv:ct)');
    });

    it('passes a plaintext secret-key value through untouched', async () => {
        const row = { key: 'cv_api_key', value: 'raw-plaintext-key' };
        expect(await decryptSettingRow(row)).toEqual(row);
        expect(mocks.decryptSecret).not.toHaveBeenCalled();
    });

    it('decrypts the Metron API token (Metron beta 3)', async () => {
        const out = await decryptSettingRow({ key: 'metron_api_token', value: 'enc:v2:iv:tag:ct' });
        expect(out.value).toBe('PLAIN(enc:v2:iv:tag:ct)');
    });

    it('does not decrypt non-secret keys, even if they look encrypted', async () => {
        const row = { key: 'metron_user', value: 'enc:v2:not-a-secret' };
        expect(await decryptSettingRow(row)).toEqual(row);
        expect(mocks.decryptSecret).not.toHaveBeenCalled();
    });

    it('returns the row unchanged if decryption throws (e.g. the encryption key rotated)', async () => {
        mocks.decryptSecret.mockRejectedValueOnce(new Error('Decryption failed'));
        const row = { key: 'cv_api_key', value: 'enc:v2:tampered' };
        expect(await decryptSettingRow(row)).toEqual(row);
    });

    it('uses the keyHint when the row carries no key (findUnique/findFirst path)', async () => {
        const out = await decryptSettingRow({ value: 'enc:v2:x' }, 'cv_api_key');
        expect(out.value).toBe('PLAIN(enc:v2:x)');
    });
});

// Every request write goes through the rules in status-note.ts: a status change without a note clears
// the old note, and (beta.022) a write that points the request at another download starts its
// failed-import count over.
describe('db: request write rules', () => {
    type Handler = (a: { args: Record<string, unknown>; query: (args: unknown) => unknown }) => unknown;
    const request = () => (mocks.extension as { query: { request: Record<string, Handler> } }).query.request;
    const sent = (method: string, args: Record<string, unknown>) => {
        const query = vi.fn((a: unknown) => a);
        request()[method]({ args, query });
        return query.mock.calls[0][0] as Record<string, Record<string, unknown>>;
    };

    it('starts the import count over on update, updateMany and upsert that change the download', () => {
        expect(sent('update', { where: { id: 'r1' }, data: { downloadLink: 'hash_2' } }).data).toEqual({ downloadLink: 'hash_2', importFailures: 0 });
        expect(sent('updateMany', { where: {}, data: { downloadLink: 'hash_2' } }).data).toEqual({ downloadLink: 'hash_2', importFailures: 0 });
        expect(sent('upsert', { where: { id: 'r1' }, create: {}, update: { downloadLink: 'hash_2' } }).update).toEqual({ downloadLink: 'hash_2', importFailures: 0 });
    });

    it('still clears the note of a status change', () => {
        expect(sent('update', { where: { id: 'r1' }, data: { status: 'DOWNLOADING' } }).data).toEqual({ status: 'DOWNLOADING', statusNote: null, statusNoteAt: null, reviewHeld: false, directDownloadAt: null, heldFor: null });
    });
});
