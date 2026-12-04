// src/app/api/admin/test/route.ts
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import axios from 'axios';
import { getErrorMessage, errorResponseStatus } from '@/lib/utils/error';
import { decryptSecret } from '@/lib/encryption';
import { Logger } from '@/lib/logger';
import { Mailer } from '@/lib/mailer';
import { testAnnasArchiveKey } from '@/lib/annas-test';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { authFromSettings, metronGet } from '@/lib/metron/client';
import { createTransmissionRpc } from '@/lib/transmission';
import { comicVineRefusalMessage } from '@/lib/metadata/comicvine-refusal';

export async function POST(request: Request) {
  let type = 'unknown';

  try {
    // --- SECURITY ENFORCEMENT ---
    const setupStatus = await prisma.systemSetting.findUnique({ where: { key: 'setup_complete' } });
    if (setupStatus?.value === 'true') {
        const authOptions = await getAuthOptions();
        const session = await getServerSession(authOptions);
        if (session?.user?.role !== 'ADMIN') {
            return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
        }
    }

    const body = await request.json();
    type = body.type || 'unknown';
    const { config } = body;

    const headers: any = {
        'User-Agent': 'Omnibus/1.0',
        'Content-Type': 'application/json'
    };

    if (config.custom_headers) {
        try {
            const hData = typeof config.custom_headers === 'string' 
                 ? JSON.parse(config.custom_headers) 
                 : config.custom_headers;
                 
            if (Array.isArray(hData)) {
                // Fetch the real headers from the DB once to avoid multiple queries
                const dbHeaders = await prisma.customHeader.findMany();
                
                hData.forEach((h: any) => { 
                     if (h.key && h.value) {
                         // If masked, pull the real value using the ID
                         if (h.value === '********') {
                             const realHeader = dbHeaders.find(eh => eh.id === h.id);
                             if (realHeader) headers[h.key] = realHeader.value;
                         } else {
                             headers[h.key] = h.value;
                         }
                     } 
                 });
            }
        } catch (e) { }
    }

    const getRealValue = async (key: string, providedValue: string) => {
        if (providedValue === '********') {
            const setting = await prisma.systemSetting.findUnique({ where: { key } });
            return setting?.value || "";
        }
        return providedValue;
    };

    // --- PUSHOVER TEST ---
    if (type === 'pushover') {
        const realToken = await getRealValue('pushover_token', config.pushover_token);

        if (!realToken || !config.pushover_user) {
            return NextResponse.json({ success: false, message: 'Missing Token or User Key.' });
        }
        const res = await axios.post('https://api.pushover.net/1/messages.json', {
            token: realToken, // <-- USE REAL TOKEN
            user: config.pushover_user,
            title: "Omnibus Test",
            message: "✅ Pushover connection successful!"
        });
        return NextResponse.json({ success: res.status === 200, message: "Push notification sent successfully." });
    }

    // --- TELEGRAM TEST ---
    if (type === 'telegram') {
        const realToken = await getRealValue('telegram_bot_token', config.telegram_bot_token);

        if (!realToken || !config.telegram_chat_id) {
            return NextResponse.json({ success: false, message: 'Missing Bot Token or Chat ID.' });
        }
        const res = await axios.post(`https://api.telegram.org/bot${realToken}/sendMessage`, { // <-- USE REAL TOKEN
            chat_id: config.telegram_chat_id,
            text: "*Omnibus Test*\n✅ Telegram connection successful!",
            parse_mode: 'Markdown'
        });
        return NextResponse.json({ success: res.status === 200, message: "Telegram message sent successfully." });
    }

    // --- APPRISE TEST ---
    if (type === 'apprise') {
        const realAppriseUrl = await getRealValue('apprise_url', config.apprise_url); // <-- ADDED
        
        if (!realAppriseUrl) {
            return NextResponse.json({ success: false, message: 'Missing Apprise URL.' });
        }
        
        const res = await axios.post(realAppriseUrl, { // <-- UPDATED
            title: "Omnibus Test",
            body: "✅ Apprise connection successful!",
            format: 'markdown'
        });
        
        return NextResponse.json({ success: res.status === 200, message: "Apprise notification sent successfully." });
    }

    // --- SMTP TEST ---
    if (type === 'smtp' || type === 'smtp_digest') {
        const { smtp_host, smtp_port, smtp_user, smtp_pass, smtp_from, test_email } = config;
        if (!smtp_host || !smtp_port || !test_email) {
            return NextResponse.json({ success: false, message: 'Missing Host, Port, or Test Email.' });
        }

        const realPass = await getRealValue('smtp_pass', smtp_pass);
        
        let nodemailer;
        try {
            nodemailer = await import('nodemailer');
        } catch (e) {
            return NextResponse.json({ success: false, message: "Missing 'nodemailer' package. Please run 'npm install nodemailer' in your terminal." });
        }

        const transporter = nodemailer.createTransport({
            host: smtp_host,
            port: parseInt(smtp_port),
            secure: parseInt(smtp_port) === 465,
            auth: smtp_user ? {
                user: smtp_user,
                pass: realPass
            } : undefined
        });

        if (type === 'smtp') {
            await transporter.sendMail({
                from: smtp_from || 'omnibus@localhost',
                to: test_email,
                subject: "Omnibus SMTP Test",
                text: "If you are reading this, your Omnibus SMTP configuration is working perfectly!"
            });
            return NextResponse.json({ success: true, message: `Test email sent to ${test_email}` });
        } else {
            const dummyComics = [
                {
                    name: "Batman",
                    issues: ["#132", "#133"],
                    coverUrl: "https://comicvine.gamespot.com/a/uploads/scale_large/6/67663/8856799-132a.jpg",
                    publisher: "DC Comics",
                    year: "2016",
                    description: "The Dark Knight faces his greatest challenge as Gotham descends into chaos..."
                },
                {
                    name: "Amazing Spider-Man",
                    issues: ["#24"],
                    coverUrl: "https://comicvine.gamespot.com/a/uploads/scale_large/12/124259/9002237-large-1191590.jpg",
                    publisher: "Marvel",
                    year: "2022",
                    description: "Peter Parker's life takes a dramatic turn after a startling revelation..."
                }
            ];

            const dummyManga = [
                {
                    name: "Chainsaw Man",
                    issues: ["Vol. 12"],
                    coverUrl: "https://comicvine.gamespot.com/a/uploads/scale_large/11136/111365313/8660341-c11.jpg",
                    publisher: "Shueisha",
                    year: "2018",
                    description: "Denji's a poor young man who'll do anything for money..."
                }
            ];

            const payload = await Mailer.buildWeeklyDigestPayload(dummyComics, dummyManga);

            await transporter.sendMail({
                from: smtp_from || 'omnibus@localhost',
                to: test_email,
                subject: "Omnibus Weekly Digest (Test)",
                html: payload.html,
                attachments: payload.attachments
            });

            return NextResponse.json({ success: true, message: `Weekly digest test sent to ${test_email}` });
        }
    }

    // --- CLIENTS TEST ---
    if (type === 'clients') {
        const { clientType, url, user, pass, apiKey } = config;
        const cleanUrl = url?.replace(/\/$/, "");

        if (!cleanUrl) return NextResponse.json({ success: false, message: 'Missing Client URL' });

        if (clientType === 'qbit') {
            // API key first (qBittorrent >= 5.2): stateless Bearer auth that never touches the
            // login endpoint, so it can't trigger qBittorrent's failed-login IP ban (issue #193).
            // '********' means "unchanged" — re-read the stored key, same pattern as SAB below.
            const realApiKey = (apiKey === '********')
                ? await decryptSecret((await prisma.downloadClient.findFirst({ where: { url: config.url } }))?.apiKey ?? null) || ""
                : (apiKey || "");

            if (realApiKey.trim()) {
                try {
                    const verRes = await axios.get(`${cleanUrl}/api/v2/app/version`, {
                        headers: { ...headers, Authorization: `Bearer ${realApiKey.trim()}` },
                        timeout: 5000
                    });
                    return NextResponse.json({ success: true, message: `qBittorrent Connected via API key! (${verRes.data})` });
                } catch (e) {
                    const status = errorResponseStatus(e);
                    if (status === 401 || status === 403) {
                        throw new Error("qBittorrent rejected the API key. Re-copy it from qBittorrent → Preferences → WebUI → API Key (generating a new key invalidates the old one), and confirm qBittorrent is v5.2 or newer.");
                    }
                    throw e;
                }
            }

            const loginParams = new URLSearchParams();
            loginParams.append('username', user || '');

            const realPass = (pass === '********')
                ? await decryptSecret((await prisma.downloadClient.findFirst({ where: { url: config.url } }))?.pass ?? null) || ""
                : pass;

            loginParams.append('password', realPass || '');

            const qbitHeaders = {
                ...headers,
                'Content-Type': 'application/x-www-form-urlencoded',
                // Strict qBittorrent CSRF configs return 403 on login without these.
                Referer: cleanUrl,
                Origin: cleanUrl
            };

            let authRes;
            try {
                authRes = await axios.post(`${cleanUrl}/api/v2/auth/login`, loginParams, {
                    headers: qbitHeaders,
                    timeout: 5000
                });
            } catch (e) {
                // qBittorrent 5.2 rewrote the login responses (measured against 5.2.3):
                // wrong credentials are now HTTP 401 (older versions: 200 + "Fails."), and the
                // failed-login IP ban stays 403. Name each instead of leaking the bare code.
                if (errorResponseStatus(e) === 401) {
                    throw new Error("qBittorrent rejected that username/password (HTTP 401). Verify the WebUI credentials (qBittorrent → Tools → Options → Web UI) — and note: until a permanent password is set there, qBittorrent generates a TEMPORARY password on every restart (printed in its startup log), so yesterday's password stops working. (Several failed attempts in a row will get this IP temporarily banned.)");
                }
                if (errorResponseStatus(e) === 403) {
                    throw new Error("qBittorrent refused the login (HTTP 403). It has banned this IP after failed login attempts — restart qBittorrent (or wait ~1 hour), verify the username/password, then test ONCE. Tip: with qBittorrent 5.2+ use an API key instead (Preferences → WebUI → API Key); API keys never trigger login bans.");
                }
                throw e;
            }

            // Cookie-first success detection: ≤5.1 answers 200 + "Ok." + an SID cookie; 5.2+
            // answers 204 + EMPTY body + a renamed QBT_SID_<port> cookie. The old body === 'Ok.'
            // check read 5.2's empty body as bad credentials (issue #193).
            const setCookies: string[] = ([] as string[]).concat(authRes.headers['set-cookie'] || []);
            const hasSession = setCookies.some(c => /^(SID|QBT_SID[^=]*)=/.test(c.split(';')[0].trim()));
            if (hasSession || String(authRes.data).trim() === 'Ok.') {
                return NextResponse.json({ success: true, message: 'qBittorrent Connected Successfully!' });
            }
            if (String(authRes.data).trim() === 'Fails.') {
                // Pre-5.2 wrong-credentials shape: HTTP 200, body "Fails.".
                throw new Error("Authentication failed. Check username/password. (Careful: several failed attempts in a row will get this IP temporarily banned by qBittorrent.)");
            }
            throw new Error("qBittorrent answered the login but returned no session cookie — a reverse proxy in front of qBittorrent may be stripping cookies.");
        }
        else if (clientType === 'sab') {
            const realApiKey = (apiKey === '********')
                ? await decryptSecret((await prisma.downloadClient.findFirst({ where: { url: config.url } }))?.apiKey ?? null) || ""
                : apiKey;

            const res = await axios.get(`${cleanUrl}/api`, {
                params: { mode: 'version', apikey: realApiKey, output: 'json' },
                headers,
                timeout: 5000
            });
            if (res.data && res.data.version) {
                return NextResponse.json({ success: true, message: `SABnzbd Connected! (v${res.data.version})` });
            } else {
                throw new Error("Invalid API Key or response.");
            }
        }
        else if (clientType === 'nzbget') {
            const realPass = (pass === '********') 
                ? await decryptSecret((await prisma.downloadClient.findFirst({ where: { url: config.url } }))?.pass ?? null) || ""
                : pass;
            const auth = Buffer.from(`${user || ''}:${realPass || ''}`).toString('base64');
            const res = await axios.post(`${cleanUrl}/jsonrpc`, { method: "version", params: [] }, { headers: { ...headers, Authorization: `Basic ${auth}` }, timeout: 5000 });
            if (res.data && res.data.result) {
                return NextResponse.json({ success: true, message: `NZBGet Connected! (v${res.data.result})` });
            } else {
                throw new Error("Invalid credentials or response.");
            }
        }
        else if (clientType === 'deluge') {
            const realPass = (pass === '********') 
                ? await decryptSecret((await prisma.downloadClient.findFirst({ where: { url: config.url } }))?.pass ?? null) || ""
                : pass;
            const authRes = await axios.post(`${cleanUrl}/json`, { method: "auth.login", params: [realPass || ''], id: 1 }, { headers, timeout: 5000 });
            if (authRes.data && authRes.data.result) {
                return NextResponse.json({ success: true, message: `Deluge Connected!` });
            } else {
                throw new Error("Deluge Authentication Failed. Check password.");
            }
        }
        else if (clientType === 'transmission') {
            const realPass = (pass === '********')
                ? await decryptSecret((await prisma.downloadClient.findFirst({ where: { url: config.url } }))?.pass ?? null) || ''
                : pass;
            const rpc = createTransmissionRpc({ url: cleanUrl, user, pass: realPass }, headers, 5000);
            const session = await rpc('session_get');
            if (session.version) {
                return NextResponse.json({ success: true, message: `Transmission Connected! (${session.version})` });
            }
            throw new Error('Transmission responded without a version. Check the RPC endpoint and credentials.');
        }
        
        return NextResponse.json({ success: true, message: 'Client Ping Sent.' });
    }

    // --- DISCORD WEBHOOK TEST ---
    if (type === 'webhook') {
      let realUrl = config.url;
      
      // Fetch the real URL from the database if masked
      if (realUrl === '********') {
          const dbHook = await prisma.discordWebhook.findUnique({ where: { id: config.id } });
          realUrl = dbHook?.url;
      }

      if (!realUrl) return NextResponse.json({ success: false, message: 'Missing Webhook URL' });

      const payload: any = {
        content: null,
        embeds: [{
            title: "🔔 Omnibus Notification Test",
            description: `This is a test notification for the **${config.name || 'Unnamed'}** webhook. Connection is verified!`,
            color: 3447003,
            footer: { text: "Omnibus" },
            timestamp: new Date().toISOString()
        }]
      };

      if (config.botUsername) payload.username = config.botUsername;
      if (config.botAvatarUrl) payload.avatar_url = config.botAvatarUrl;

      // Make sure we use realUrl here!
      await axios.post(realUrl, payload, { timeout: 10000 });

      return NextResponse.json({ success: true, message: 'Test notification delivered!' });
    }

    // --- PROWLARR TEST ---
    if (type === 'prowlarr') {
      const url = config.prowlarr_url?.replace(/\/$/, '');
      
      const key = await getRealValue('prowlarr_key', config.prowlarr_key);
      
      if (!url || !key) return NextResponse.json({ success: false, message: 'Missing URL/Key' });

      const res = await axios.get(`${url}/api/v1/indexer`, { 
          headers: { 'X-Api-Key': key, ...headers },
          timeout: 10000
      });

      if (typeof res.data === 'string' && res.data.includes('<!DOCTYPE html>')) {
          return NextResponse.json({ success: false, message: "Connection Blocked: Cloudflare Access detected." });
      }

      return NextResponse.json({ success: true, message: `Connected to Prowlarr (${res.data.length} indexers).` });
    }

    // --- ANNA'S ARCHIVE (fast_download API key) ---
    if (type === 'annas_archive') {
        // The key lives in HosterAccount (encrypted), not SystemSetting.
        const account = await prisma.hosterAccount.findFirst({ where: { hoster: 'annas_archive', isActive: true } });
        const key = account?.apiKey ? await decryptSecret(account.apiKey) : "";
        const result = await testAnnasArchiveKey(key, config.annas_archive_base_url);
        return NextResponse.json({ success: result.success, message: result.message });
    }

    // --- CLOUDFLARE SOLVER TEST (FlareSolverr / Byparr / Trawl) ---
    if (type === 'flaresolverr') {
        const url = config.flaresolverr_url?.replace(/\/$/, '');
        const solverName = config.solver_type === 'byparr' ? 'Byparr' : config.solver_type === 'trawl' ? 'Trawl' : 'FlareSolverr';
        if (!url) return NextResponse.json({ success: false, message: `Missing ${solverName} URL` });

        // FlareSolverr's root returns JSON {msg, version} (Trawl mirrors the shape); Byparr's root
        // redirects to its Swagger docs.
        const res = await axios.get(url, { timeout: 10000 });
        if (res.data && res.data.msg) {
            return NextResponse.json({ success: true, message: `${solverName} Connected! (v${res.data.version || 'Unknown'})` });
        }
        return NextResponse.json({ success: true, message: `${solverName} is reachable.` });
    }

    // --- MAPPING LOGIC ---
    if (type === 'mapping') {
        const { remote, local } = config;
        if (!remote || !local) return NextResponse.json({ success: false, message: "Both paths required." });
        const result = `${remote}/test.cbz`.replace(remote, local);
        return NextResponse.json({ success: true, message: `Logic Verified: ${result}` });
    }
    
    // --- PATHS ---
    if (type === 'paths') {
        return NextResponse.json({ success: true, message: "Paths checked (Simulated)" });
    }

    // --- COMICVINE ---
    if (type === 'comicvine') {
      const apiKey = await getRealValue('cv_api_key', config.cv_api_key);

      if (!apiKey) return NextResponse.json({ success: false, message: 'Missing API Key' });
      await axios.get(`https://comicvine.gamespot.com/api/types/`, {
        params: { api_key: apiKey, format: 'json' },
        headers: { ...headers },
        timeout: 10000
      });
      return NextResponse.json({ success: true, message: 'ComicVine Connected!' });
    }

    // --- METRON.CLOUD ---
    if (type === 'metron') {
      // The values on the form (a masked field falls back to the saved one): an API token wins, else
      // username + password - the same rule every Metron request uses.
      const auth = authFromSettings(
        await getRealValue('metron_api_token', config.metron_api_token ?? ''),
        config.metron_user,
        await getRealValue('metron_pass', config.metron_pass ?? '')
      );
      if (!auth) return NextResponse.json({ success: false, message: 'Missing API token, or Username and Password' });

      // Through the shared Metron client: only Metron's own headers go to metron.cloud (never the
      // admin's custom headers), one attempt, uncached - a test must reach the server.
      await metronGet('https://metron.cloud/api/series/', { auth, pace: 'interactive', cache: false, maxAttempts: 1, timeoutMs: 10000 });
      return NextResponse.json({ success: true, message: 'Metron.Cloud Connected!' });
    }

    return NextResponse.json({ success: false, message: 'Unknown test type' });

  } catch (error: unknown) {
    // A ComicVine 401/403 says which refusal it was (a bad key, Cloudflare, the bot filter) instead
    // of "Request failed with status code 403".
    const refusal = type === 'comicvine' ? comicVineRefusalMessage(error) : null;
    const msg = refusal || getErrorMessage(error) || "Connection Failed";
    // --- UPDATED: Include the test type in the terminal output ---
    Logger.log(`[Test API] ${type.toUpperCase()} Test Error: ${msg}`, 'error');
    
    if (type === 'metron' && ((error as any)?.status === 401 || (error as any)?.response?.status === 401)) {
        return NextResponse.json({ success: false, message: "Invalid Metron.Cloud credentials.", code: "UNAUTHORIZED" });
    }
    return NextResponse.json({ success: false, message: msg, code: "CONNECTION_ERROR" });
  }
}