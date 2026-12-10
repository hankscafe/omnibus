// src/lib/hosters/pixeldrain.ts
import axios from 'axios';
import { Logger } from '../logger';
import { getErrorMessage, errorResponseStatus } from '@/lib/utils/error';

// PixelDrain's download limit (a 429), worded for whether an API key is set. Neither may say "rate
// limited": that phrase routes a failure as a GetComics 429 (queue.ts, the engine's download.rs).
export const PIXELDRAIN_LIMIT_FREE = "PixelDrain's free download limit is used up (HTTP 429). A PixelDrain API key under Settings → Downloads → Hoster Accounts lifts it.";
export const PIXELDRAIN_LIMIT_WITH_KEY = "PixelDrain refused the download with the API key (HTTP 429): the account's transfer limit is used up for now.";

export async function resolvePixeldrain(url: string, account?: any) {
    try {
        Logger.log(`[Pixeldrain Debug] Evaluating URL: ${url}`, 'debug');

        // A standard Pixeldrain URL looks like: https://pixeldrain.com/u/FILE_ID
        const fileIdMatch = url.match(/\/u\/([a-zA-Z0-9]+)/);
        if (!fileIdMatch) {
            Logger.log(`[Pixeldrain Debug] Failed to extract File ID from URL.`, 'debug');
            return { success: false, error: "Invalid Pixeldrain URL format." };
        }

        const fileId = fileIdMatch[1];
        Logger.log(`[Pixeldrain Debug] Extracted File ID: ${fileId}`, 'debug');
        
        // Pixeldrain's direct download API endpoint
        const directUrl = `https://pixeldrain.com/api/file/${fileId}`;

        // If the user provided an API key in settings, we inject it via Basic Auth
        const headers: any = {
            'User-Agent': 'Omnibus/1.0'
        };

        if (account?.apiKey) {
            const auth = Buffer.from(`:${account.apiKey}`).toString('base64');
            headers['Authorization'] = `Basic ${auth}`;
            Logger.log(`[Pixeldrain] Using premium API key for file ${fileId}`, 'info');
        } else {
            Logger.log(`[Pixeldrain Debug] No API key provided. Attempting free-tier download.`, 'debug');
        }

        Logger.log(`[Pixeldrain Debug] Performing HEAD request to verify file availability...`, 'debug');
        // Do a quick HEAD request to ensure the file is still alive and we aren't blocked
        const check = await axios.head(directUrl, { headers, timeout: 10000 });
        Logger.log(`[Pixeldrain Debug] HEAD request returned status: ${check.status}`, 'debug');
        
        if (check.status === 200) {
            return { 
                success: true, 
                directUrl,
                headers: account?.apiKey ? { 'Authorization': headers['Authorization'] } : undefined 
            };
        }

        return { success: false, error: 'File not accessible on Pixeldrain.' };
    } catch (error) {
        Logger.log(`[Pixeldrain Debug] Request failed: ${getErrorMessage(error)}`, 'debug');
        const status = errorResponseStatus(error);
        // Which status PixelDrain answers a used-up limit with isn't pinned down; a field log settles it.
        if (status !== undefined) Logger.log(`[Pixeldrain] The availability check answered HTTP ${status}.`, 'info');
        if (status === 429) {
            return { success: false, limited: true, error: account?.apiKey ? PIXELDRAIN_LIMIT_WITH_KEY : PIXELDRAIN_LIMIT_FREE };
        }
        return { success: false, error: `Pixeldrain Error: ${getErrorMessage(error)}` };
    }
}