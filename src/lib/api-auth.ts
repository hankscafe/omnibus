// src/lib/api-auth.ts
import { prisma } from './db';
import crypto from 'crypto';
import { Logger } from './logger';
import type { User } from '@prisma/client';

/// Which kind of key a request carried: an admin API key (Settings → Access & Security, admins
/// only), a user's profile key for reading apps (OpdsKey, any signed-in user), or the legacy key.
export type ApiKeyType = 'ADMIN_KEY' | 'OPDS_KEY' | 'LEGACY_ADMIN';

export interface ApiKeyResult {
    valid: boolean;
    user: User | null;
    keyType: ApiKeyType | null;
    error?: string;
    /// Set on a refusal that isn't a 401: 403 for a valid key of the wrong kind (#304).
    status?: number;
}

export interface ValidateApiKeyOptions {
    /// #304: true on the endpoints meant for admin API keys (/api/v1/stats, /api/cron). A profile
    /// key is made by any signed-in user for a reading app, so there it gets 403, whoever owns it.
    /// The OPDS and Komga routes - what profile keys are for - leave this off.
    adminOnly?: boolean;
}

export const PROFILE_KEY_REFUSED =
    "This endpoint takes an API key from Settings → Access & Security. A profile key for a reading app can't be used here.";

/// Constant-time equality for shared secrets. Guards length first (timingSafeEqual throws on unequal
/// buffer lengths), then compares in constant time so the endpoint can't be used as a byte-by-byte
/// timing oracle for NEXTAUTH_SECRET. Mirrors the engine's constant-time secrets_match.
export function secretsMatch(provided: string | null | undefined, expected: string | null | undefined): boolean {
    if (!provided || !expected) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function validateApiKey(req: Request, options: ValidateApiKeyOptions = {}): Promise<ApiKeyResult> {
    const authHeader = req.headers.get('authorization') || '';
    const tokenFromBearer = authHeader.startsWith('Bearer ') ? authHeader.replace('Bearer ', '').trim() : null;
    
    // Parse HTTP Basic Auth for OPDS/External Apps
    let basicAuthPassword = null;
    if (authHeader.toLowerCase().startsWith('basic ')) {
        try {
            // Safely grab everything after "Basic " regardless of casing
            const base64Credentials = authHeader.substring(6).trim();
            const credentials = Buffer.from(base64Credentials, 'base64').toString('utf-8');
            
            // Split by the FIRST colon to safely separate username and password
            const colonIndex = credentials.indexOf(':');
            if (colonIndex > -1) {
                basicAuthPassword = credentials.substring(colonIndex + 1).trim();
            }
        } catch (e) { }
    }

    const apiKeyHeader = req.headers.get('x-api-key')?.trim();
    const url = new URL(req.url);
    const apiKeyQuery = url.searchParams.get('apiKey')?.trim();

    const providedKey = apiKeyHeader || tokenFromBearer || basicAuthPassword || apiKeyQuery;
    
    if (!providedKey) {
        Logger.log(`[API Auth Debug] Authentication rejected: No token found in headers or query parameters.`, 'debug');
        return { valid: false, user: null, keyType: null };
    }

    Logger.log(`[API Auth Debug] Validating provided key (Prefix: ${providedKey.substring(0, 10)}...)`, 'debug');
    const keyHash = crypto.createHash('sha256').update(providedKey).digest('hex');

    try {
        // 1. Check Admin API Keys
        const adminKey = await prisma.apiKey.findUnique({
            where: { keyHash },
            include: { user: true }
        });

        if (adminKey) {
            Logger.log(`[API Auth Debug] Key matched ADMIN scope (User: ${adminKey.user.username})`, 'debug');
            if (adminKey.expiresAt && new Date() > adminKey.expiresAt) {
                Logger.log(`[API Auth Debug] Key validation failed: Key has expired`, 'debug');
                return { valid: false, user: null, keyType: null, error: "API Key has expired." };
            }
            prisma.apiKey.update({ where: { id: adminKey.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
            return { valid: true, user: adminKey.user, keyType: 'ADMIN_KEY' };
        }

        // 2. Check User OPDS Keys
        const opdsKey = await prisma.opdsKey.findUnique({
            where: { keyHash },
            include: { user: true }
        });

        if (opdsKey) {
            if (opdsKey.expiresAt && new Date() > opdsKey.expiresAt) {
                Logger.log(`[API Auth Debug] OPDS key validation failed: Key has expired`, 'debug');
                return { valid: false, user: null, keyType: null, error: "OPDS Key has expired." };
            }
            if (options.adminOnly) {
                Logger.log(`[API Auth Debug] Refused a profile key on an admin-only endpoint (User: ${opdsKey.user.username})`, 'debug');
                return { valid: false, user: null, keyType: null, status: 403, error: PROFILE_KEY_REFUSED };
            }
            prisma.opdsKey.update({ where: { id: opdsKey.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
            return { valid: true, user: opdsKey.user, keyType: 'OPDS_KEY' };
        }

    } catch (e) {
        // Ignore crypto/db errors to allow fallback checking
    }

    // 3. Legacy Check
    try {
        const legacySetting = await prisma.systemSetting.findUnique({ where: { key: 'omnibus_api_key' } });
        if (legacySetting?.value) {
            // Constant-time compare (hash both to equal-length buffers) so the legacy key can't be
            // recovered byte-by-byte via response timing.
            const provided = Buffer.from(keyHash, 'hex');
            const legacy = crypto.createHash('sha256').update(legacySetting.value.trim()).digest();
            if (provided.length === legacy.length && crypto.timingSafeEqual(provided, legacy)) {
                return { valid: true, user: null, keyType: 'LEGACY_ADMIN' };
            }
        }
    } catch (e) {}

    return { valid: false, user: null, keyType: null, error: "Invalid API Key." };
}