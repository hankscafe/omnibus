// src/lib/download-clients.ts
import axios from 'axios';
import FormData from 'form-data';
import { prisma } from '@/lib/db';
import { Logger } from './logger';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { getErrorMessage, errorResponseStatus } from './utils/error';
import { HosterEngine } from './hosters';
import { decryptSecret } from './encryption';
import { assertSafeFetchUrl, assertSafeRedirect, isTrustedConfiguredOrigin } from './utils/ssrf';
import { looksLikeHtmlPage } from './utils/content-sniff';
import { ENGINE_URL, engineHeaders, engineFetchLong } from '@/lib/engine';
import { writeUnlessClosed } from '@/lib/request-guard';
import { startDirectDownloadHeartbeat } from '@/lib/stuck-downloads';
import { HeldDownloadError, heldKindOf, sendDownloadFailedAlert, settleHeldFailure } from '@/lib/held-downloads';
import { armServicePause, clearServicePauseIfArmedBefore, serviceOfHoster } from '@/lib/service-pause';
import { createTransmissionRpc, getTransmissionTorrents, mapTransmissionDownloads } from '@/lib/transmission';

async function getNetworkHeaders() {
    const customHeaders = await prisma.customHeader.findMany();
    const headers: Record<string, string> = {};
    customHeaders.forEach((h: any) => {
        if (h.key && h.value) headers[h.key.trim()] = h.value.trim();
    });
    return headers;
}

// ---------------------------------------------------------------------------
// qBittorrent auth (issue #193) — ONE helper for every qbit call site.
//
// Two modes, decided by whether an API key is configured:
//  - API key (qBittorrent >= 5.2): stateless `Authorization: Bearer qbt_...`. No login call is
//    made at all, so it can never trip qBittorrent's failed-login IP ban (the opaque 403 that
//    made #193 undiagnosable).
//  - Username/password (older qBittorrent): POST /auth/login for a SID cookie. Three fixes over
//    the old inline copies of this flow:
//      1. The login carries Referer+Origin — strict qBittorrent CSRF configs 403 without them.
//      2. The response BODY is checked: qbit answers WRONG credentials with HTTP 200 "Fails."
//         and no cookie, which previously sailed through and surfaced later as a misleading 403
//         on the next API call.
//      3. A hard 403 on the login itself is translated into the real story — qBittorrent bans
//         the caller's IP after consecutive failed logins, and every attempt during the ban
//         returns 403 regardless of credentials.
//    The SID is extracted cleanly instead of forwarding the raw set-cookie array (attributes
//    and all) as the Cookie header.
// ---------------------------------------------------------------------------
export async function qbitAuthHeaders(
    client: { user?: string | null; pass?: string | null; apiKey?: string | null },
    cleanUrl: string,
    baseHeaders: Record<string, string>,
    timeoutMs: number,
): Promise<Record<string, string>> {
    const apiKey = (client.apiKey || '').trim();
    if (apiKey) {
        return { ...baseHeaders, Authorization: `Bearer ${apiKey}` };
    }

    let loginRes;
    try {
        loginRes = await axios.post(`${cleanUrl}/api/v2/auth/login`,
            new URLSearchParams({ username: client.user || '', password: client.pass || '' }),
            { headers: { ...baseHeaders, 'Content-Type': 'application/x-www-form-urlencoded', Referer: cleanUrl, Origin: cleanUrl }, timeout: timeoutMs }
        );
    } catch (e) {
        // qBittorrent 5.2 rewrote the login responses (measured against 5.2.3): wrong credentials
        // are now HTTP 401 (older versions answered 200 + "Fails."), and the failed-login IP ban
        // stays 403 (now with an explicit body). Both are axios throws — name each.
        if (errorResponseStatus(e) === 401) {
            throw new Error('qBittorrent rejected the username/password (HTTP 401). Check the WebUI credentials in qBittorrent under Tools → Options → Web UI — and note qBittorrent uses a TEMPORARY password (printed in its startup log) that changes on every restart until a permanent one is set. Repeated failed attempts will get this IP temporarily banned.');
        }
        if (errorResponseStatus(e) === 403) {
            throw new Error('qBittorrent refused the login (HTTP 403) — it has banned this IP after failed login attempts. Restart qBittorrent (or wait ~1 hour), verify the credentials, then try again. Tip: with qBittorrent 5.2+ an API key (Preferences → WebUI → API Key) avoids login bans entirely.');
        }
        throw e;
    }

    // Success detection must be COOKIE-FIRST, not body-first: qBittorrent ≤5.1 answers a login
    // with 200 + "Ok." + an `SID` cookie, while 5.2+ answers 204 + EMPTY body + a renamed
    // `QBT_SID_<port>` cookie. Matching the body against "Ok." (the old check) reads 5.2's empty
    // body as a credential failure — the issue #193 "Authentication failed" with correct
    // credentials. A session cookie of either shape IS the success signal.
    const setCookies: string[] = ([] as string[]).concat(loginRes.headers['set-cookie'] || []);
    const sid = setCookies.map(c => c.split(';')[0].trim()).find(c => /^(SID|QBT_SID[^=]*)=/.test(c));
    if (sid) {
        return { ...baseHeaders, Cookie: sid };
    }

    if (String(loginRes.data).trim() === 'Fails.') {
        // Pre-5.2 wrong-credentials shape: HTTP 200, body "Fails.", no cookie.
        throw new Error('qBittorrent rejected the username/password (login returned "Fails."). Check the WebUI credentials in qBittorrent under Tools → Options → Web UI. Repeated failed attempts will get this IP temporarily banned.');
    }
    throw new Error('qBittorrent answered the login but returned no session cookie — a reverse proxy in front of qBittorrent may be stripping cookies.');
}

export const DownloadService = {
  async addDownload(rawClient: any, downloadUrl: string, title: string, seedTimeLimit: number, seedRatio: number = 0, isManga: boolean = false) {
    // Credentials are encrypted at rest; decrypt into a local copy before use.
    const client = { ...rawClient, pass: await decryptSecret(rawClient.pass), apiKey: await decryptSecret(rawClient.apiKey) };
    const cleanUrl = client.url.replace(/\/$/, '');
    const categoryString = client.category || 'comics';
    // The category field is an ordered list: first = comics, optional second = manga. Route manga to the
    // second entry when present so comics and manga land in their own category/label in the download client;
    // everything else (and manga when only one category is configured) uses the first. The active-downloads
    // filter still accepts the whole list, so both categories remain visible.
    const categoryList = categoryString.split(',').map((c: string) => c.trim()).filter(Boolean);
    const primaryCategory = (isManga && categoryList[1]) ? categoryList[1] : (categoryList[0] || 'comics');
    const networkHeaders = await getNetworkHeaders();

    Logger.log(`[Download Service Debug] Preparing to add download to ${client.name} (${client.type}): Title: "${title}", URL: "${downloadUrl.substring(0, 60)}...", Category: ${primaryCategory}`, 'debug');

    const baseConfig = {
      headers: { 'User-Agent': 'Omnibus/1.0', ...networkHeaders },
      timeout: 30000 
    };

    try {
      let fileBuffer: Buffer | null = null;
      
      // --- THE FIX: Let Omnibus fetch the file into memory for ALL clients except magnets, so the
      // download client receives the .nzb/.torrent bytes instead of a URL it may not be able to reach.
      // NOTE: this is a plain fetch — it does NOT route through FlareSolverr (only the engine's
      // GetComics/Anna's fetch+stream paths do). A Cloudflare-fronted indexer link falls through to
      // the raw-URL hand-off below.
      if (!downloadUrl.startsWith('magnet:')) {
        try {
            // SSRF guard: indexer/scraped URLs are untrusted — never let Omnibus fetch an internal host, and
            // re-validate each redirect hop. On block/failure we fall through to handing the raw URL to the
            // download client (whose own fetch happens outside Omnibus's network).
            // Issue #197 exception: a URL on the admin-configured Prowlarr origin is first-party
            // infrastructure (Prowlarr download links point back at Prowlarr itself, usually a LAN
            // host) — without this, the pre-fetch never engages for Prowlarr NZBs and NZBGet gets a
            // URL whose redirect target (the indexer) blocks downloader user-agents behind Cloudflare.
            // Redirect hops are still validated: a hop to an internal target aborts the fetch.
            const prowlarrUrl = (await prisma.systemSetting.findUnique({ where: { key: 'prowlarr_url' } }))?.value;
            if (!isTrustedConfiguredOrigin(downloadUrl, [prowlarrUrl])) {
                assertSafeFetchUrl(downloadUrl);
            }
            const fileRes = await axios.get(downloadUrl, { responseType: 'arraybuffer', ...baseConfig, maxRedirects: 5, beforeRedirect: assertSafeRedirect });
            const candidate = Buffer.from(fileRes.data);
            // Issue #197 layer 2: a Cloudflare/login HTML page is never a valid .nzb/.torrent —
            // handing it over produces NZBGet's "Fetch: success / Scan: skipped". Discard and
            // fall through to the URL instead (the client may still have its own way in).
            if (looksLikeHtmlPage(candidate)) {
                Logger.log(`[Proxy] Fetched content for "${title}" is an HTML page (Cloudflare or indexer block?) — not handing it to the client as a file; using URL instead.`, 'warn');
            } else {
                fileBuffer = candidate;
            }
        } catch (err) { Logger.log(`[Proxy] File fetch skipped/failed (${getErrorMessage(err)}), using URL instead.`, 'info'); }
      }

      if (client.type === 'qbit') {
        // API key (Bearer) or username/password (SID cookie) — see qbitAuthHeaders.
        const authHeaders = await qbitAuthHeaders(client, cleanUrl, baseConfig.headers, baseConfig.timeout);
        const form = new FormData();
        if (fileBuffer) form.append('torrents', fileBuffer, 'comic.torrent');
        else form.append('urls', downloadUrl);
        form.append('category', primaryCategory);
        if (seedTimeLimit > 0) form.append('seeding_time_limit', seedTimeLimit.toString());
        if (seedRatio > 0) form.append('ratio_limit', seedRatio.toString());

        await axios.post(`${cleanUrl}/api/v2/torrents/add`, form, {
          ...baseConfig, headers: { ...authHeaders, ...form.getHeaders() }
        });
      }
            else if (client.type === 'transmission') {
                const rpc = createTransmissionRpc(client, baseConfig.headers, baseConfig.timeout);
                const session = await rpc('session_get');
                const rpcVersion = Number(session.rpc_version);
                const args: Record<string, unknown> = fileBuffer
                    ? { metainfo: fileBuffer.toString('base64') }
                    : { filename: downloadUrl };
                if (rpcVersion >= 17) args.labels = [primaryCategory];
                const addResult = await rpc('torrent_add', args);
                const addedTorrent = addResult.torrent_added || addResult.torrent_duplicate;
                const torrentId = addedTorrent?.hash_string || addedTorrent?.id;
                if (torrentId !== undefined && (seedRatio > 0 || (rpcVersion >= 16 && rpcVersion < 17))) {
                    const setArgs: Record<string, unknown> = { ids: [torrentId] };
                    if (rpcVersion >= 16 && rpcVersion < 17) setArgs.labels = [primaryCategory];
                    if (seedRatio > 0) {
                        setArgs.seed_ratio_limit = seedRatio;
                        setArgs.seed_ratio_mode = 1;
                    }
                    await rpc('torrent_set', setArgs);
                }
            }
      else if (client.type === 'deluge') {
        const authRes = await axios.post(`${cleanUrl}/json`, { method: "auth.login", params: [client.pass], id: 1 }, baseConfig);
        const cookie = authRes.headers['set-cookie'];
        // Don't force download_location to the category string (it previously set the save path to e.g.
        // "comics", a stray relative folder). Let Deluge use its configured default — or its per-label
        // download location, now that we tag the torrent with the category as a label below.
        const options: any = {};
        if (seedRatio > 0) { options.stop_at_ratio = true; options.stop_ratio = seedRatio; }
        // Deluge's magnet method is core.add_torrent_magnet — "add_torrent_magents" was a typo, so every
        // magnet add hit an unknown method, and Deluge returns JSON-RPC errors with HTTP 200 (axios won't
        // throw), so the request was logged as success and wedged in DOWNLOADING with no recovery.
        const method = downloadUrl.startsWith('magnet:') ? "core.add_torrent_magnet" : "core.add_torrent_url";
        const addRes = await axios.post(`${cleanUrl}/json`, { method: method, params: [[downloadUrl], options], id: 2 }, { ...baseConfig, headers: { ...baseConfig.headers, Cookie: cookie } });
        // Surface HTTP-200 JSON-RPC errors explicitly so a failed add doesn't masquerade as success.
        if (addRes.data?.error) throw new Error(`Deluge add failed: ${JSON.stringify(addRes.data.error)}`);

        // Tag the torrent with the configured category as a Deluge *label* (Label plugin), so the
        // active-downloads view can filter a shared Deluge instance by category the same way qBit/SAB/NZBGet
        // do with their native categories. Best-effort: if the Label plugin is disabled, Deluge returns the
        // error in a 200 body (axios won't throw) and the torrent is simply left unlabeled — no add failure.
        const delugeTorrentId = addRes.data?.result;
        const delugeLabel = primaryCategory.toLowerCase().replace(/[^a-z0-9_-]/g, '');
        if (delugeTorrentId && typeof delugeTorrentId === 'string' && delugeLabel) {
            const labelHeaders = { ...baseConfig.headers, Cookie: cookie };
            try { await axios.post(`${cleanUrl}/json`, { method: "label.add", params: [delugeLabel], id: 3 }, { ...baseConfig, headers: labelHeaders }); } catch (e) {}
            try { await axios.post(`${cleanUrl}/json`, { method: "label.set_torrent", params: [delugeTorrentId, delugeLabel], id: 4 }, { ...baseConfig, headers: labelHeaders }); } catch (e) {}
        }
      }
      else if (client.type === 'sab') {
          if (fileBuffer) {
              const safeName = (title || "download").replace(/[\\/:*?"<>|]/g, "_").slice(0, 200);
              const form = new FormData();
              form.append("apikey", client.apiKey || "");
              form.append("mode", "addfile");
              form.append("cat", primaryCategory);
              form.append("nzbname", safeName);
              form.append("output", "json");
              form.append("name", fileBuffer, { filename: `${safeName}.nzb`, contentType: 'application/x-nzb' });

              try {
                  await axios.post(`${cleanUrl}/api`, form, {
                      ...baseConfig,
                      headers: { ...baseConfig.headers, ...form.getHeaders() }
                  });
              } catch (e) {
                  Logger.log(`[SABnzbd] addfile failed, falling back to addurl...`, 'warn');
                  await axios.get(`${cleanUrl}/api`, { params: { mode: 'addurl', name: downloadUrl, nzbname: title, cat: primaryCategory, apikey: client.apiKey, output: 'json' }, ...baseConfig });
              }
          } else {
              await axios.get(`${cleanUrl}/api`, { params: { mode: 'addurl', name: downloadUrl, nzbname: title, cat: primaryCategory, apikey: client.apiKey, output: 'json' }, ...baseConfig });
          }
      }
      else if (client.type === 'nzbget') {
          const auth = Buffer.from(`${client.user}:${client.pass}`).toString('base64');
          
          // --- THE FIX: Convert the Omnibus buffer to Base64 so NZBGet receives the raw file data
          const nzbContent = fileBuffer ? fileBuffer.toString('base64') : downloadUrl;
          
          await axios.post(`${cleanUrl}/jsonrpc`, { 
              method: "append", 
              params: [title, nzbContent, primaryCategory, 0, false, false, "", 0, "SCORE", []] 
          }, { 
              ...baseConfig, 
              headers: { ...baseConfig.headers, Authorization: `Basic ${auth}` } 
          });
      }

      Logger.log(`[${client.type.toUpperCase()}] SUCCESS: Added ${title}`, 'success');
      return { success: true };
    } catch (error: unknown) {
      Logger.log(`[Download Service] Failed: ${getErrorMessage(error)}`, 'error');
      throw error;
    }
  },

  // --- Method to cancel and wipe active downloads ---
  async removeDownload(rawClient: any, downloadId: string) {
      // Credentials are encrypted at rest; decrypt into a local copy before use.
      const client = { ...rawClient, pass: await decryptSecret(rawClient.pass), apiKey: await decryptSecret(rawClient.apiKey) };
      const cleanUrl = client.url.replace(/\/$/, '');
      const networkHeaders = await getNetworkHeaders();
      const baseConfig = { headers: { 'User-Agent': 'Omnibus/1.0', ...networkHeaders }, timeout: 15000 };

      try {
          if (client.type === 'qbit') {
              const authHeaders = await qbitAuthHeaders(client, cleanUrl, baseConfig.headers, baseConfig.timeout);
              await axios.get(`${cleanUrl}/api/v2/torrents/delete`, {
                  params: { hashes: downloadId, deleteFiles: true },
                  headers: authHeaders
              });
          }
          else if (client.type === 'transmission') {
              const rpc = createTransmissionRpc(client, baseConfig.headers, baseConfig.timeout);
              await rpc('torrent_remove', { ids: [downloadId], delete_local_data: true });
          }
          else if (client.type === 'sab') {
              await axios.get(`${cleanUrl}/api`, {
                  params: { mode: 'queue', name: 'delete', value: downloadId, del_files: 1, apikey: client.apiKey, output: 'json' },
                  ...baseConfig
              });
              // Failed/finished jobs live in HISTORY where the queue delete no-ops (issue #198
              // companion fix). Best-effort: SAB deletes a failed job's files with del_files=1
              // but never a completed job's, so this can't eat a finished download.
              await axios.get(`${cleanUrl}/api`, {
                  params: { mode: 'history', name: 'delete', value: downloadId, del_files: 1, apikey: client.apiKey, output: 'json' },
                  ...baseConfig
              }).catch(() => {});
          }
          else if (client.type === 'deluge') {
              const authRes = await axios.post(`${cleanUrl}/json`, { method: "auth.login", params: [client.pass], id: 1 }, baseConfig);
              const cookie = authRes.headers['set-cookie'];
              await axios.post(`${cleanUrl}/json`, { 
                  method: "core.remove_torrent", params: [downloadId, true], id: 2 
              }, { headers: { ...baseConfig.headers, Cookie: cookie } });
          }
          else if (client.type === 'nzbget') {
              const auth = Buffer.from(`${client.user}:${client.pass}`).toString('base64');
              // GroupDelete removes the item and associated files
              await axios.post(`${cleanUrl}/jsonrpc`, {
                  method: "editqueue", params: ["GroupDelete", 0, "", [parseInt(downloadId)]]
              }, { headers: { ...baseConfig.headers, Authorization: `Basic ${auth}` } });
              // Items that failed or finished are parked in HISTORY, out of GroupDelete's reach
              // (issue #198 companion fix). HistoryDelete clears the record (NZBIDs stay stable
              // from queue to history); leftover files are handled by the filesystem cleanup.
              await axios.post(`${cleanUrl}/jsonrpc`, {
                  method: "editqueue", params: ["HistoryDelete", 0, "", [parseInt(downloadId)]]
              }, { headers: { ...baseConfig.headers, Authorization: `Basic ${auth}` } }).catch(() => {});
          }

          Logger.log(`[${client.type.toUpperCase()}] SUCCESS: Removed cancelled download ${downloadId}`, 'success');
          return true;
      } catch (error: unknown) {
          Logger.log(`[Download Service] Failed to remove cancelled download ${downloadId}: ${getErrorMessage(error)}`, 'error');
          return false;
      }
  },

  /**
   * Downloads one link for a request. `inLoop`: the queue's hoster loop is trying candidates in turn and
   * settles the outcome itself once - a failure here is thrown without a Stalled write or an alert.
   * Otherwise (the download check's retry, Retry, an Interactive Search grab) a throttle or a block a
   * later pass may get through holds the request for its service's pause and returns false
   * (held-downloads.ts); any other failure parks it Stalled, alerts once, and throws.
   */
  async downloadDirectFile(url: string, filename: string, targetPath: string, requestId: string, hoster?: string, opts: { inLoop?: boolean } = {}) {
      const startedAt = Date.now();
      // A PixelDrain or Mega download that went through ends that service's pause (GetComics' is ended
      // by the engine, which streams its links).
      const clearOwnPause = async () => {
          const service = serviceOfHoster(hoster);
          if (service && service !== 'getcomics') await clearServicePauseIfArmedBefore(service, startedAt);
      };
      const diskSetting = await prisma.systemSetting.findUnique({ where: { key: 'is_disk_full' } });
      if (diskSetting?.value === 'true') {
          throw new Error("Download aborted: Disk Space is Critically Full (< 2GB).");
      }

      const extMatch = url.split(/[#?]/)[0].split('.').pop();
      const ext = (extMatch && extMatch.length <= 4) ? extMatch : 'cbz';
      let finalFilename = filename.toLowerCase().endsWith(`.${ext}`) ? filename : `${filename}.${ext}`;
      
      const getComicsFolder = path.join(targetPath, 'GetComics');
      let filePath = path.join(getComicsFolder, finalFilename);
      let partFilePath = `${filePath}.part`; 

      let finalDownloadUrl = url;

      // beta.024: while the download runs it says so on its request every few minutes; each Downloading
      // write below stamps it too. A stamp gone stale means nothing runs it any more (the app restarted
      // mid-download), and the download check parks it to be downloaded again (stuck-downloads.ts).
      const stopHeartbeat = startDirectDownloadHeartbeat(requestId);
      try {
          try {
              if (!fs.existsSync(getComicsFolder)) {
                  fs.mkdirSync(getComicsFolder, { recursive: true });
              }
          } catch (mkdirErr) {}

          let resolvedHoster: any = null;

          // GetComics links (the direct CDN or the Cloudflare-gated main server) are streamed by the
          // engine, which handles the warm-up/solver; the HosterEngine only resolves third-party
          // mirrors. `unknown` is a held/manual link. Legacy `getcomics` kept for un-migrated callers.
          const isGetComics = hoster === 'getcomics_direct' || hoster === 'getcomics_main' || hoster === 'getcomics';
          if (hoster && !isGetComics && hoster !== 'unknown') {
              // beta.011: every status write here is skipped for a request closed meanwhile (cancelled,
              // marked completed) - and a download whose request is closed doesn't start.
              if (!(await writeUnlessClosed(requestId, { status: 'DOWNLOADING', progress: 0, directDownloadAt: new Date() }))) return false;

              // #209: a mirror button behind GetComics' own /dls/ redirect arrives as that redirect
              // link; follow it through the engine (Cloudflare-aware) before the hoster's resolver,
              // which needs the mirror's real URL. A failure throws → the caller tries the next candidate.
              const { resolveHosterUrl } = await import('./hosters/getcomics-redirect');
              const hosterUrl = await resolveHosterUrl(url, hoster);
              resolvedHoster = await HosterEngine.resolveLink(hosterUrl, hoster);
              
              if (resolvedHoster.success) {
                  if (resolvedHoster.directUrl) {
                      finalDownloadUrl = resolvedHoster.directUrl;
                      Logger.log(`[Internal DL] Successfully resolved ${hoster} to direct stream URL.`, 'success');
                  } else if (resolvedHoster.isMegaStream) {
                      Logger.log(`[Internal DL] Successfully resolved Mega folder/file.`, 'success');
                  }
                  
                  if (resolvedHoster.fileName) {
                      const newExtMatch = resolvedHoster.fileName.split('.').pop();
                      const newExt = (newExtMatch && newExtMatch.length <= 4) ? newExtMatch : 'cbz';
                      finalFilename = filename.toLowerCase().endsWith(`.${newExt}`) ? filename : `${filename}.${newExt}`;
                      filePath = path.join(getComicsFolder, finalFilename);
                      partFilePath = `${filePath}.part`;
                  }
              } else if (hoster === 'annas_archive') {
                  // Anna's Archive without a usable premium key (or a key/quota error) can't be resolved
                  // automatically — the file sits behind a slow-download CAPTCHA wall only a human can
                  // pass. Hold the /md5/ link for manual pickup instead of throwing into a STALLED retry
                  // loop (parity with the Cloudflare-gated GetComics manual-hold below). #277: the request
                  // says WHY (no key, a refused key, no membership, no downloads left today...), in
                  // Request Management and the log - it used to say "needs a premium API key" for all of them.
                  const reason = resolvedHoster.error || "Anna's Archive gave no fast-download link.";
                  Logger.log(`[Internal DL] Holding the Anna's Archive link for a manual download (${reason}): ${url}`, 'warn');
                  await writeUnlessClosed(requestId, { status: 'MANUAL_DDL', downloadLink: url, activeDownloadName: finalFilename, statusNote: `Held for a manual download. ${reason}` }).catch(() => {});
                  return false;
              } else if (resolvedHoster.limited && serviceOfHoster(hoster)) {
                  // beta.035: the hoster's download limit (PixelDrain's daily one) pauses it until the
                  // limit resets: its links are skipped meanwhile, and a request left only with them waits.
                  const service = serviceOfHoster(hoster)!;
                  await armServicePause(service, 'quota');
                  throw new HeldDownloadError(`Failed to resolve ${hoster} link: ${resolvedHoster.error}`, 'quota', service);
              } else {
                  throw new Error(`Failed to resolve ${hoster} link: ${resolvedHoster.error}`);
              }
          }

          // Non-Mega downloads (a plain GetComics URL or a resolved direct HTTP URL) are streamed by
          // the Rust engine: it owns the byte pump, the 45s stall-watchdog, progress, the small-file
          // guard, and the .part -> final rename. Hoster resolution (above) and the Mega SDK stream
          // (below) stay in Node, as does the failure alert in the catch block.
          if (!resolvedHoster?.isMegaStream) {
              // SSRF guard on the (possibly hoster-resolved) URL before streaming it. Mega uses its own SDK,
              // not a URL fetch. The Rust engine re-validates internally, but block here too so a poisoned
              // scrape never even reaches the engine call.
              assertSafeFetchUrl(finalDownloadUrl);
              if (!(await writeUnlessClosed(requestId, { activeDownloadName: finalFilename, status: 'DOWNLOADING', progress: 0, downloadLink: url, directDownloadAt: new Date() }))) {
                  Logger.log(`[Internal DL] Not downloading ${finalFilename}: its request was closed.`, 'info');
                  return false;
              }
              Logger.log(`[Internal DL] Streaming via engine: ${finalFilename}`, 'info');

              const streamRes = await engineFetchLong(ENGINE_URL + '/api/download/stream', {
                  method: 'POST',
                  headers: engineHeaders({ 'Content-Type': 'application/json' }),
                  body: JSON.stringify({
                      request_id: requestId,
                      url: finalDownloadUrl,
                      headers: resolvedHoster?.headers || {},
                      dest_path: filePath,
                      ext
                  })
              });
              if (!streamRes.ok) throw new Error(`Engine stream endpoint returned ${streamRes.status}`);
              const result = await streamRes.json();
              if (!result.success) {
                  // beta.035: GetComics' Cloudflare check still stood after the solver ran. A later pass
                  // may get through, so the request is held (the third blocked pass makes it a manual
                  // download). Checked before the manual-download marker, which it never carries.
                  if (/Cloudflare blocked/i.test(result.error || '')) {
                      throw new HeldDownloadError(result.error, 'cloudflare', 'getcomics');
                  }
                  // A Cloudflare-gated GetComics /dls/ link the engine couldn't clear automatically
                  // (the engine emits the distinct "manual download required" marker). Rather than fail
                  // into a STALLED retry loop on a link only a human can pass, hold it as MANUAL_DDL so
                  // the admin dashboard surfaces a one-click "Link" to download it in a browser, where
                  // the Cloudflare challenge can be solved interactively.
                  if (/manual download required/i.test(result.error || '')) {
                      Logger.log(`[Internal DL] GetComics link is Cloudflare-gated and couldn't be solved; holding for manual download: ${url}`, 'warn');
                      await writeUnlessClosed(requestId, { status: 'MANUAL_DDL', downloadLink: url, activeDownloadName: finalFilename }).catch(() => {});
                      return false;
                  }
                  throw new Error(result.error || "Engine download failed");
              }

              Logger.log(`[Internal DL] Download complete (engine). Handing off to Importer...`, 'success');
              // Done: the importer owns the request from here, however long it takes.
              await writeUnlessClosed(requestId, { directDownloadAt: null }).catch(() => {});
              await clearOwnPause();
              return true;
          }

          if (fs.existsSync(partFilePath)) {
              try { fs.unlinkSync(partFilePath); } catch (e) {}
          }

          if (!(await writeUnlessClosed(requestId, { activeDownloadName: finalFilename, status: 'DOWNLOADING', progress: 0, downloadLink: url, directDownloadAt: new Date() }))) {
              Logger.log(`[Internal DL] Not downloading ${finalFilename}: its request was closed.`, 'info');
              return false;
          }

          Logger.log(`[Internal DL] Starting download: ${finalFilename}`, 'info');

          // Only Mega reaches here — every other hoster is streamed by the engine above (which returns
          // or throws before this point). The Mega SDK stream stays in Node because its JS-only SDK
          // can't be driven from the Rust engine.
          const megaFileNode = resolvedHoster?.megaFileNode;
          if (!megaFileNode) throw new Error("Mega stream requested but no file node was resolved.");

          const megaStream = megaFileNode.download();
          const writer = fs.createWriteStream(partFilePath);
          const totalLength = megaFileNode.size || 0;

          let downloadedBytes = 0;
          let lastUpdate = 0;

          let stallTimer: NodeJS.Timeout | null = null;
          const resetStallTimer = () => {
              if (stallTimer) clearTimeout(stallTimer);
              stallTimer = setTimeout(() => {
                  Logger.log(`[Internal DL] Data stream stalled for 45 seconds. Killing connection to trigger retry.`, 'error');
                  megaStream.destroy(new Error("Download stalled"));
              }, 45000);
          };

          resetStallTimer();

          const dataStream = megaStream;

          dataStream.on('data', (chunk: Buffer) => {
              resetStallTimer(); 
              downloadedBytes += chunk.length;
              if (totalLength) {
                  const percent = Math.round((downloadedBytes / totalLength) * 100);
                  const now = Date.now();
                  if (percent % 5 === 0 && now - lastUpdate > 2000) {
                      lastUpdate = now;
                      writeUnlessClosed(requestId, { progress: percent }).catch(() => {});
                  }
              }
          });

          try {
              await pipeline(dataStream, writer);
          } finally {
              if (stallTimer) clearTimeout(stallTimer); 
          }

          const stats = fs.statSync(partFilePath);
          if (stats.size < 500000) {
             throw new Error(`Downloaded file is suspiciously small (${Math.round(stats.size/1024)}kb). Aborting.`);
          }

          if (fs.existsSync(filePath)) {
              try { fs.unlinkSync(filePath); } catch(e) {
                   Logger.log(`[Internal DL] Warning: Could not overwrite existing file (might be locked by Windows).`, 'warn');
              }
          }

          try {
              fs.renameSync(partFilePath, filePath);
          } catch (renameErr) {
              const timestampedPath = filePath.replace(`.${ext}`, `_${Date.now()}.${ext}`);
              fs.renameSync(partFilePath, timestampedPath);
          }

          Logger.log(`[Internal DL] Download complete. Handing off to Importer...`, 'success');
          await writeUnlessClosed(requestId, { directDownloadAt: null }).catch(() => {});
          await clearOwnPause();
          return true;
      } catch (error: unknown) {
          if (fs.existsSync(partFilePath)) try { fs.unlinkSync(partFilePath); } catch (e) {}

          // beta.035: Mega's bandwidth limit ("Bandwidth limit reached: N seconds until it resets", the
          // seconds on the error as timeLimit) pauses Mega for that long.
          let failure: unknown = error;
          if (hoster === 'mega' && /Bandwidth limit reached/i.test(getErrorMessage(error))) {
              const seconds = Number((error as { timeLimit?: unknown } | null)?.timeLimit);
              await armServicePause('mega', 'quota', Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null);
              failure = new HeldDownloadError(getErrorMessage(error), 'quota', 'mega');
          }

          Logger.log(`[Internal DL] Download Failed: ${getErrorMessage(failure)}`, 'error');

          // beta.035: the hoster loop settles the outcome once - one request failing on four hosters
          // used to park it Stalled and alert four times.
          if (opts.inLoop) throw failure;

          // A throttle or a block a later pass may get through: held for its service's pause, no alert,
          // and false - never a throw, which Retry's catch answers by dropping the link.
          const kind = heldKindOf(failure);
          if (kind) {
              await settleHeldFailure({ requestId, kind, link: url, hoster, title: finalFilename }).catch(() => {});
              return false;
          }

          // A request closed while it downloaded is neither stalled nor announced as a failure.
          const stalled = await writeUnlessClosed(requestId, { status: 'STALLED', progress: 0 }).catch(() => false);
          if (!stalled) throw failure;

          await sendDownloadFailedAlert(requestId, finalFilename);
          throw failure;
      } finally {
          stopHeartbeat();
      }
  },

  async getAllActiveDownloads() {
    const clients = await prisma.downloadClient.findMany();
    if (clients.length === 0) return [];
    
    const networkHeaders = await getNetworkHeaders();
    const baseHeaders = { 'User-Agent': 'Omnibus/1.0', ...networkHeaders };

    // Query every client concurrently — one dead/slow client (15s per-request timeouts) must not block
    // the others (the importer + the 15s dashboard poll both call this).
    const perClient = await Promise.allSettled(clients.map(async (rawClient) => {
      const downloads: any[] = [];
      // Credentials are encrypted at rest; decrypt into a local copy before use.
      const client = { ...rawClient, pass: await decryptSecret(rawClient.pass), apiKey: await decryptSecret(rawClient.apiKey) };
      try {
        const cleanUrl = client.url?.replace(/\/$/, '');
        if (!cleanUrl) return downloads;

        const categoryString = client.category || 'comics';
        const allowedCategories = categoryString.toLowerCase().split(',').map(c => c.trim());
        const isAllowedCategory = (cat: string) => {
            if (!cat) return false;
            return allowedCategories.includes(cat.toLowerCase());
        };

        if (client.type === 'qbit') {
          // This poll runs every 15s from the dashboard — during a qbit login ban the old inline
          // login turned every tick into an opaque 403; qbitAuthHeaders names the cause (and the
          // Bearer path never logs in at all).
          const authHeaders = await qbitAuthHeaders(client, cleanUrl, baseHeaders, 15000);

          const listRes = await axios.get(`${cleanUrl}/api/v2/torrents/info`, {
            params: { filter: 'all' },
            headers: authHeaders,
            timeout: 15000
          });

          if (Array.isArray(listRes.data)) {
            const validTorrents = listRes.data.filter((t: any) => isAllowedCategory(t.category));
            Logger.log(`[Download Service Debug] [qBit] Fetched ${listRes.data.length} total torrents. ${validTorrents.length} matched allowed categories (${allowedCategories.join(', ')}).`, 'debug');
            
            downloads.push(...validTorrents.map((t: any) => ({
              id: t.hash, name: t.name, progress: (t.progress * 100).toFixed(1),
              status: t.state, clientName: client.name, size: (t.size / 1024 / 1024).toFixed(2) + " MB"
            })));
          }
        }
                else if (client.type === 'transmission') {
                    const rpc = createTransmissionRpc(client, baseHeaders, 15000);
                    const torrents = await getTransmissionTorrents(rpc);
                    downloads.push(...mapTransmissionDownloads(torrents, categoryString, client.name));
                }
        else if (client.type === 'deluge') {
            const authRes = await axios.post(`${cleanUrl}/json`, { method: "auth.login", params: [client.pass], id: 1 }, { headers: baseHeaders, timeout: 15000 });
            const cookie = authRes.headers['set-cookie'];
            // Request the Label-plugin `label` field so a shared Deluge can be filtered by category, like qBit/SAB.
            const listRes = await axios.post(`${cleanUrl}/json`, { method: "web.update_ui", params: [["name", "progress", "state", "total_size", "label"], {}], id: 2 }, { headers: { ...baseHeaders, Cookie: cookie }, timeout: 15000 });
            if (listRes.data.result?.torrents) {
                const torrents = listRes.data.result.torrents;
                const entries = Object.keys(torrents).map(hash => ({ hash, ...torrents[hash] }));
                // Deluge "categories" are Label-plugin labels. Only filter when labels are actually in use, so a
                // Deluge without the Label plugin (no torrent carries a label) still lists downloads instead of
                // showing nothing — while a shared instance (labels present) is correctly narrowed to the category.
                const labelsInUse = entries.some((t: any) => t.label && String(t.label).trim() !== '');
                const visible = labelsInUse ? entries.filter((t: any) => isAllowedCategory(t.label)) : entries;
                downloads.push(...visible.map((t: any) => ({
                    id: t.hash, name: t.name, progress: t.progress.toFixed(1),
                    status: t.state, clientName: client.name, size: (t.total_size / 1024 / 1024).toFixed(2) + " MB"
                })));
            }
        }
        else if (client.type === 'sab') {
            const queueRes = await axios.get(`${cleanUrl}/api`, { params: { mode: 'queue', apikey: client.apiKey, output: 'json' }, headers: baseHeaders, timeout: 15000 });
            if (queueRes.data.queue?.slots) {
                const validSlots = queueRes.data.queue.slots.filter((s: any) => isAllowedCategory(s.cat));
                Logger.log(`[Download Service Debug] [SABnzbd] Fetched ${queueRes.data.queue.slots.length} queue items. ${validSlots.length} matched allowed categories.`, 'debug');
                downloads.push(...validSlots.map((s: any) => ({ id: s.nzo_id, name: s.filename, progress: s.percentage, status: s.status, clientName: client.name, size: s.size })));
            }
            try {
                const historyRes = await axios.get(`${cleanUrl}/api`, { params: { mode: 'history', limit: 20, apikey: client.apiKey, output: 'json' }, headers: baseHeaders, timeout: 15000 });
                if (historyRes.data.history?.slots) {
                    const validHistory = historyRes.data.history.slots.filter((s: any) => isAllowedCategory(s.category));
                    Logger.log(`[Download Service Debug] [SABnzbd] Fetched ${historyRes.data.history.slots.length} history items. ${validHistory.length} matched allowed categories.`, 'debug');
                    downloads.push(...validHistory.map((s: any) => ({
                        id: s.nzo_id, name: s.name, progress: s.status === 'Completed' ? "100.0" : "0.0", status: s.status, clientName: client.name, size: s.size
                    })));
                }
            } catch (e) { }
        }
        else if (client.type === 'nzbget') {
            const auth = Buffer.from(`${client.user}:${client.pass}`).toString('base64');
            const listRes = await axios.post(`${cleanUrl}/jsonrpc`, { method: "listgroups", params: [] }, { headers: { ...baseHeaders, Authorization: `Basic ${auth}` }, timeout: 15000 });
            if (Array.isArray(listRes.data.result)) {
                const validGroups = listRes.data.result.filter((g: any) => isAllowedCategory(g.Category));
                downloads.push(...validGroups.map((g: any) => ({ id: String(g.NZBID), name: g.NZBName, progress: ((g.DownloadedSizeMB / g.FileSizeMB) * 100).toFixed(1), status: g.Status, clientName: client.name, size: g.FileSizeMB + " MB" })));
            }
            try {
                const historyRes = await axios.post(`${cleanUrl}/jsonrpc`, { method: "history", params: [] }, { headers: { ...baseHeaders, Authorization: `Basic ${auth}` }, timeout: 15000 });
                if (Array.isArray(historyRes.data.result)) {
                    const validHistory = historyRes.data.result.filter((g: any) => isAllowedCategory(g.Category));
                    downloads.push(...validHistory.map((g: any) => ({
                        id: String(g.NZBID), name: g.Name, progress: g.Status.includes('SUCCESS') ? "100.0" : "0.0", status: g.Status, clientName: client.name, size: g.FileSizeMB + " MB"
                    })));
                }
            } catch (e) { }
        }
      } catch (err) {
          // Surface a broken/mis-authed client instead of silently contributing zero downloads — that made
          // the importer/cron lookup fail later as a generic "not found" rather than an auth problem.
          Logger.log(`[Download Service] Could not list active downloads from "${rawClient?.name || 'client'}": ${getErrorMessage(err)}`, 'warn');
      }
      return downloads;
    }));
    return perClient.flatMap(r => r.status === 'fulfilled' ? r.value : []);
  }
};