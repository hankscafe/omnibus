// src/lib/hosters/index.ts
import { prisma } from '@/lib/db';
import { Logger } from '../logger';
import { decryptSecret } from '../encryption';
import { resolveMediaFire } from './mediafire';
import { resolvePixeldrain } from './pixeldrain';
import { resolveMega } from './mega';
import { resolveRootz } from './rootz';
import { resolveVikingfile } from './vikingfile';
import { resolveTerabox } from './terabox';
import { resolveAnnasArchive } from './annas-archive';
import { getErrorMessage } from '@/lib/utils/error';
import { noteHosterLimit } from '@/lib/utils/system-flags';

export interface HosterResolveResult {
    success: boolean;
    directUrl?: string;
    headers?: Record<string, string>;
    isMegaStream?: boolean;
    megaFileNode?: any;
    fileName?: string;
    error?: string;
    // The hoster refused for its download limit (PixelDrain's free cap). Typed, so nothing reads the
    // limit from the message text: a message saying "rate limited" would be routed as a GetComics 429.
    limited?: boolean;
}

export const HosterEngine = {
    async resolveLink(url: string, hoster: string): Promise<HosterResolveResult> {
        Logger.log(`[Hoster Engine] Attempting to resolve ${hoster} link...`, 'info');

        const account = await prisma.hosterAccount.findFirst({
            where: { hoster, isActive: true }
        });
        if (account) {
            // Credentials are encrypted at rest; the per-hoster resolvers need the plaintext.
            account.password = await decryptSecret(account.password);
            account.apiKey = await decryptSecret(account.apiKey);
        }

        Logger.log(`[Hoster Engine Debug] Account configuration for ${hoster}: ${account ? 'Active (Premium)' : 'None (Anonymous)'}`, 'debug');

        try {
            let result: HosterResolveResult;

            switch (hoster) {
                case 'mediafire':
                    result = await resolveMediaFire(url, account);
                    break;
                case 'pixeldrain':
                    result = await resolvePixeldrain(url, account);
                    break;
                case 'mega':
                    result = await resolveMega(url, account);
                    break;
                case 'rootz':
                    result = await resolveRootz(url, account);
                    break;
                case 'vikingfile':
                    result = await resolveVikingfile(url, account);
                    break;
                case 'terabox':
                    result = await resolveTerabox(url, account);
                    break;
                case 'annas_archive':
                    result = await resolveAnnasArchive(url, account);
                    break;
                default:
                    result = { success: false, error: `No resolver found for hoster: ${hoster}` };
            }

            Logger.log(`[Hoster Engine Debug] Resolution result for ${hoster}: ${result.success ? 'Success' : 'Failed'}`, 'debug');
            if (result.limited) await noteHosterLimit(hoster);
            return result;

        } catch (error) {
            Logger.log(`[Hoster Engine Debug] Uncaught exception during resolution: ${getErrorMessage(error)}`, 'debug');
            Logger.log(`[Hoster Engine] Resolution failed for ${hoster}: ${getErrorMessage(error)}`, 'error');
            return { success: false, error: getErrorMessage(error) };
        }
    }
};