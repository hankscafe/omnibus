// src/lib/hosters/annas-archive.ts
import axios from 'axios';
import { Logger } from '../logger';
import { getErrorMessage } from '@/lib/utils/error';
import { readAnnasReply, type AnnasReply } from '../annas-reply';

export async function resolveAnnasArchive(url: string, account?: any) {
    try {
        Logger.log(`[Anna's Archive Debug] Evaluating URL: ${url}`, 'debug');

        // Anna's Archive URLs usually look like: https://annas-archive.org/md5/239847239847239847239847
        const md5Match = url.match(/\/md5\/([a-zA-Z0-9]+)/i);
        if (!md5Match) {
            Logger.log(`[Anna's Archive Debug] Failed to extract MD5 hash from URL.`, 'debug');
            return { success: false, error: "Invalid Anna's Archive URL format. Missing MD5." };
        }

        const md5 = md5Match[1];
        Logger.log(`[Anna's Archive Debug] Successfully extracted MD5: ${md5}`, 'debug');

        // If the user has a premium API key configured in the Hosters tab
        if (account?.apiKey) {
            Logger.log(`[Anna's Archive] Using premium API key for fast download of ${md5}`, 'info');
            Logger.log(`[Anna's Archive Debug] Calling fast_download API endpoint...`, 'debug');
            
            // Anna's Archive's fast-download JSON API (members only). The endpoint is
            // /dyn/api/fast_download.json — the older /api/fast_download path no longer resolves.
            // Follow whatever mirror the /md5/ link used (its origin); AA rotates domains frequently
            // (.org/.se/.li are dead; .gl is current as of mid-2026).
            let apiOrigin = 'https://annas-archive.gl';
            try { apiOrigin = new URL(url).origin; } catch { /* malformed URL — keep the default mirror */ }
            // #277: every status resolves, so a refusal's reason (AA's JSON `error`) reaches the admin
            // instead of axios' "Request failed with status code 401".
            const apiRes = await axios.get(`${apiOrigin}/dyn/api/fast_download.json`, {
                headers: { 'User-Agent': 'Omnibus/1.0' },
                params: {
                    key: account.apiKey,
                    md5: md5
                },
                timeout: 15000,
                validateStatus: () => true,
            });

            Logger.log(`[Anna's Archive Debug] API responded with status: ${apiRes.status}`, 'debug');

            // Success → { download_url, account_fast_download_info: { downloads_left, downloads_per_day } }
            // Refusal → another status + { download_url: null, error: "..." }.
            const reply = readAnnasReply(apiRes.status, apiRes.data);
            if (reply.kind === 'link' && reply.downloadUrl) {
                if (typeof reply.downloadsLeft === 'number') {
                    Logger.log(`[Anna's Archive] Fast download resolved (${reply.downloadsLeft} download(s) left today).`, 'info');
                }
                return {
                    success: true,
                    directUrl: reply.downloadUrl
                };
            }
            return { success: false, error: annasRefusal(reply) };
        }

        // If no API key is provided, we return false.
        // Omnibus will then drop the link into the MANUAL_DDL queue so the user can click it and solve the CAPTCHAs in their browser.
        Logger.log(`[Anna's Archive Debug] No Premium API Key configured. Dropping to manual resolution queue.`, 'debug');
        return {
            success: false,
            error: `Anna's Archive requires a Premium API Key for automated downloads. Add one under ${KEY_SETTING}.`
        };

    } catch (error) {
        Logger.log(`[Anna's Archive Debug] Request failed: ${getErrorMessage(error)}`, 'debug');
        return { success: false, error: `Anna's Archive: ${getErrorMessage(error)}` };
    }
}

const KEY_SETTING = 'Settings → Downloads → Hoster Accounts';

/** #277: what a refused fast-download request says - AA's own reason, and what it means here. */
export function annasRefusal(reply: AnnasReply): string {
    switch (reply.kind) {
        case 'challenge':
            return "Anna's Archive answered with a browser-check page (Cloudflare or DDoS-Guard) instead of its API.";
        case 'bad_key':
            return `Anna's Archive refused the API key (${reply.error || 'Invalid secret key'}). Check the key under ${KEY_SETTING}.`;
        case 'not_member':
            return `Anna's Archive: ${reply.error || 'Not a member'}. The key's account has no active membership, which fast downloads need.`;
        case 'no_record':
            return `Anna's Archive has no fast download for this file (${reply.error || 'Record not found'}).`;
        case 'no_downloads':
            return "Anna's Archive: no fast downloads left today. They come back as older ones age out (it counts the last 18 hours).";
        case 'bad_md5':
            return `Anna's Archive refused the link's md5 (${reply.error || 'Invalid md5'}).`;
        default:
            return reply.error
                ? `Anna's Archive: ${reply.error}`
                : `Anna's Archive answered HTTP ${reply.status} without a download link.`;
    }
}