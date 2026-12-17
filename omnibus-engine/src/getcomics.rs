use reqwest::Client;
use scraper::{ElementRef, Html, Selector};
 
use std::collections::{HashMap, HashSet};
use crate::prowlarr::ProwlarrResult;
use serde::Serialize;
use base64::{Engine as _, engine::general_purpose::STANDARD};

#[derive(Debug, Serialize, Clone)]
pub struct DeepLinkResult {
    pub url: String,
    pub hoster: String,
    /// #209: the button named this hoster but its link is GetComics' own /dls/ redirect — the URL
    /// must be followed (resolve_redirect) before the hoster's resolver can use it.
    #[serde(default)]
    pub via_redirect: bool,
}

/// One hoster's slot in the priority list (order preserved, plus its enabled flag).
#[derive(Debug, Clone)]
pub struct HosterPref {
    pub hoster: String,
    pub enabled: bool,
}

/// Default hoster order. Both GetComics variants sit at the TOP — `getcomics_direct` (the comicfiles
/// CDN) first, then `getcomics_main` (the getcomics.org/dls/ "main server"). The /dls/ direct download
/// succeeds for the majority of issues; only the subset behind a live Cloudflare challenge falls
/// through to the download-time manual-hold. It deliberately outranks the third-party mirrors because
/// those (rootz/vikingfile/terabox) are far less reliable to resolve. This matches the original single
/// `getcomics`-first ordering. Mirrors the Node `DEFAULT_HOSTER_ORDER`.
fn default_hoster_prefs() -> Vec<HosterPref> {
    // rootz/vikingfile/terabox are listed but DISABLED by default — they're Cloudflare/JS/app-gated and
    // can't be resolved by scraping, so they're off out of the box (kept toggleable so a user can try).
    [("getcomics_direct", true), ("getcomics_main", true), ("mediafire", true), ("mega", true),
     ("pixeldrain", true), ("rootz", false), ("vikingfile", false), ("terabox", false)]
        .iter().map(|(h, en)| HosterPref { hoster: h.to_string(), enabled: *en }).collect()
}

/// Migrates a legacy single `getcomics` entry into the split scheme: `getcomics_direct` keeps the
/// original slot + enabled flag, and the gated `getcomics_main` is inserted right after it (same
/// enabled flag, so both stay high-priority — the legacy `getcomics` was first). Idempotent; configs
/// already on the split scheme pass through untouched. Mirrors the Node `migrateHosterPrefs`.
fn migrate_legacy_getcomics(prefs: &mut Vec<HosterPref>) {
    if let Some(idx) = prefs.iter().position(|p| p.hoster == "getcomics") {
        let enabled = prefs[idx].enabled;
        prefs[idx].hoster = "getcomics_direct".to_string();
        if !prefs.iter().any(|p| p.hoster == "getcomics_main") {
            prefs.insert(idx + 1, HosterPref { hoster: "getcomics_main".to_string(), enabled });
        }
    }
}

/// Parses the `hoster_priority` setting into an ordered, migrated preference list (mirrors the Node
/// `enabledHostersFromSetting`/`migrateHosterPrefs` helpers): unset → defaults; empty array → none;
/// string array → all enabled in that order; object array → each entry's `enabled` flag (default true).
pub async fn hoster_prefs(db: &sqlx::AnyPool) -> Vec<HosterPref> {
    let hp: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'hoster_priority'"#)
        .fetch_optional(db).await.ok().flatten();
    let Some(val) = hp else { return default_hoster_prefs(); };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&val) else { return default_hoster_prefs(); };
    let Some(arr) = parsed.as_array() else { return default_hoster_prefs(); };
    if arr.is_empty() { return Vec::new(); }
    let mut prefs: Vec<HosterPref> = if arr[0].is_string() {
        arr.iter().filter_map(|v| v.as_str().map(|s| HosterPref { hoster: s.to_string(), enabled: true })).collect()
    } else {
        arr.iter().filter_map(|v| {
            let h = v.get("hoster").and_then(|h| h.as_str())?.to_string();
            let enabled = v.get("enabled").and_then(|e| e.as_bool()).unwrap_or(true);
            Some(HosterPref { hoster: h, enabled })
        }).collect()
    };
    migrate_legacy_getcomics(&mut prefs);
    prefs
}

/// The set of currently-enabled hosters, priority order preserved (Node's `enabledHosters`).
pub async fn enabled_hosters(db: &sqlx::AnyPool) -> Vec<String> {
    hoster_prefs(db).await.into_iter().filter(|p| p.enabled).map(|p| p.hoster).collect()
}

/// Whether GetComics is usable as a source at all — either the fast direct CDN (`getcomics_direct`)
/// or the gated main server (`getcomics_main`) is enabled. The split replaced the single legacy
/// `getcomics` key, which is still accepted for un-migrated callers.
pub async fn is_getcomics_enabled(db: &sqlx::AnyPool) -> bool {
    enabled_hosters(db).await.iter().any(|h| h == "getcomics_direct" || h == "getcomics_main" || h == "getcomics")
}

/// Records a Cloudflare-block timestamp so the rest of the app can back off / surface it in the UI.
async fn mark_cloudflare_flag(db: &sqlx::AnyPool) {
    mark_time_flag(db, "cloudflare_block_time").await;
}

/// Records a GetComics 429 timestamp (same shape as cloudflare_block_time / metron_rate_limit_time)
/// so the app can surface "GetComics is rate limiting us" instead of silent empty searches.
pub(crate) async fn mark_getcomics_rate_limit_flag(db: &sqlx::AnyPool) {
    mark_time_flag(db, "getcomics_rate_limit_time").await;
}

/// Zeroes a time flag (recovery transition — the health panel treats '0'/absent as clear).
async fn clear_time_flag(db: &sqlx::AnyPool, key: &str) {
    let _ = sqlx::query(
        r#"INSERT INTO "SystemSetting" (key, value) VALUES ($1, '0') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#,
    )
    .bind(key)
    .execute(db)
    .await;
}

async fn mark_time_flag(db: &sqlx::AnyPool, key: &str) {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis().to_string())
        .unwrap_or_default();
    let _ = sqlx::query(
        r#"INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#,
    )
    .bind(key)
    .bind(now_ms)
    .execute(db)
    .await;
}

/// Parses a human size fragment ("Size : 350 MB", "1.2 GB", "900 kb", "1.2 GiB") to bytes.
/// GetComics prints these in the search-result teaser and per download section (Kapowarr reads the
/// same text). None when no size is present or the unit is unrecognized.
pub(crate) fn parse_size_bytes(text: &str) -> Option<i64> {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"(?i)size\s*[:\-]\s*([0-9][0-9.,]*)\s*([kmgt])i?b\b").unwrap());
    let caps = re.captures(text)?;
    let num: f64 = caps[1].replace(',', "").parse().ok()?;
    let mult = match caps[2].to_lowercase().as_str() {
        "k" => 1024f64,
        "m" => 1024f64 * 1024.0,
        "g" => 1024f64 * 1024.0 * 1024.0,
        "t" => 1024f64 * 1024.0 * 1024.0 * 1024.0,
        _ => return None,
    };
    Some((num * mult) as i64)
}

/// LARGEST size mentioned in a blob of article text — multi-part posts list one size per download
/// section, and the demotion decision below should key on the biggest thing the page offers.
pub(crate) fn max_size_bytes(text: &str) -> Option<i64> {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"(?i)size\s*[:\-]\s*[0-9][0-9.,]*\s*[kmgt]i?b\b").unwrap());
    re.find_iter(text)
        .filter_map(|m| parse_size_bytes(m.as_str()))
        .max()
}

/// Which Cloudflare solver the engine talks to. FlareSolverr and Byparr share the `/v1` request
/// shape, but differ in the `maxTimeout` UNIT: FlareSolverr expects milliseconds, Byparr expects
/// seconds. `solver_config` encodes that difference so the rest of the engine doesn't have to.
#[derive(Debug, Clone)]
pub struct SolverConfig {
    /// "flaresolverr" | "byparr".
    pub kind: String,
    /// Value to place in the `maxTimeout` JSON field (ms for FlareSolverr, seconds for Byparr).
    pub payload_timeout: u64,
    /// How long the engine waits for the solver's HTTP response (always real wall-clock ms).
    pub http_timeout_ms: u64,
}

/// Reads the solver type + solve budget and derives the per-solver request parameters.
/// `flaresolverr_timeout` is in seconds (admin-tunable, clamped 30–600); `solver_type` selects the
/// backend (default `flaresolverr`). GetComics' Cloudflare Turnstile can need far longer than the old
/// 60s, so the default budget is 300s.
pub async fn solver_config(db: &sqlx::AnyPool) -> SolverConfig {
    let secs = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'flaresolverr_timeout'"#)
        .fetch_optional(db).await.ok().flatten();
    let kind = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'solver_type'"#)
        .fetch_optional(db).await.ok().flatten();
    derive_solver_config(kind, secs)
}

/// Pure half of [`solver_config`] (unit-tested). Three backends share the /v1 shape but differ in
/// the `maxTimeout` UNIT: FlareSolverr and Trawl take MILLISECONDS, Byparr takes SECONDS — sending
/// ms to Byparr would read 300000 as ~83 hours. Trawl (Camoufox-based, FlareSolverr-compatible) is
/// sessionless like Byparr (it manages its own session cache), which solver_request_get handles by
/// only wrapping `kind == "flaresolverr"` in sessions. The engine's own HTTP timeout is always the
/// budget + a 15s margin so it never cuts the solver off before the solver's own budget elapses.
pub(crate) fn derive_solver_config(kind_setting: Option<String>, secs_setting: Option<String>) -> SolverConfig {
    let secs = secs_setting
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(300)
        .clamp(30, 600);
    let kind = kind_setting
        .map(|s| s.trim().to_lowercase())
        .filter(|s| s == "byparr" || s == "flaresolverr" || s == "trawl")
        .unwrap_or_else(|| "flaresolverr".to_string());
    let payload_timeout = if kind == "byparr" { secs } else { secs * 1000 };
    SolverConfig { kind, payload_timeout, http_timeout_ms: secs * 1000 + 15_000 }
}

// ==== Solver health (2026-07-26 field incident): a wedged FlareSolverr — nodriver loop crash,
// climbing "Task queue depth" — left every solve request queued until our budget+margin timeout,
// turning each gated link into a ~15-minute grind before MANUAL_DDL. Two guards, both process-
// local (an engine restart forgets them, which is fine — so does a fixed solver):
//   * a circuit breaker: consecutive TRANSPORT failures (timeout/connect on /v1) pause all solve
//     attempts for a cooldown and stamp `solver_unresponsive_time` for the health panel;
//   * a negative clearance cache: a DEFINITIVE "ran the whole budget, could not solve" verdict
//     skips re-solving that host for a TTL (the success side already has the 600s clearance
//     cache — this is its mirror).

pub(crate) const SOLVER_BREAKER_THRESHOLD: u32 = 2;
pub(crate) const SOLVER_BREAKER_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(600);
pub(crate) const SOLVER_NEGATIVE_TTL: std::time::Duration = std::time::Duration::from_secs(600);

#[derive(Default)]
pub(crate) struct SolverHealth {
    transport_failures: u32,
    breaker_until: Option<std::time::Instant>,
    negative_hosts: std::collections::HashMap<String, std::time::Instant>,
}

impl SolverHealth {
    /// Records a transport failure; returns true exactly when this one OPENED the breaker
    /// (the caller stamps the health flag on that transition only).
    pub(crate) fn record_transport_failure(&mut self, now: std::time::Instant) -> bool {
        self.transport_failures += 1;
        if self.transport_failures >= SOLVER_BREAKER_THRESHOLD && self.breaker_until.is_none() {
            self.breaker_until = Some(now + SOLVER_BREAKER_COOLDOWN);
            return true;
        }
        false
    }

    /// Records a healthy /v1 response; returns true exactly when this CLOSED an open breaker
    /// (the caller clears the health flag on that transition only).
    pub(crate) fn record_healthy_transport(&mut self) -> bool {
        self.transport_failures = 0;
        self.breaker_until.take().is_some()
    }

    /// A definitive "solver ran its budget and could not solve" for this host.
    pub(crate) fn mark_unsolvable(&mut self, host: &str, now: std::time::Instant) {
        self.negative_hosts.insert(host.to_string(), now + SOLVER_NEGATIVE_TTL);
    }

    /// Why solving should be SKIPPED right now — breaker open or host negative-cached — or None.
    /// An elapsed breaker half-opens (state cleared, the next attempt probes for real).
    pub(crate) fn skip_reason(&mut self, host: &str, now: std::time::Instant) -> Option<String> {
        if let Some(until) = self.breaker_until {
            if now < until {
                return Some(format!(
                    "solver circuit is open after {} consecutive transport failures; solve attempts resume in {}s",
                    self.transport_failures,
                    (until - now).as_secs()
                ));
            }
            self.breaker_until = None;
            self.transport_failures = 0;
        }
        if let Some(until) = self.negative_hosts.get(host) {
            if now < *until {
                return Some(format!(
                    "solver recently failed to solve this host's challenge (ran its full budget); skipping re-solves for another {}s",
                    (*until - now).as_secs()
                ));
            }
            self.negative_hosts.remove(host);
        }
        None
    }
}

fn solver_health() -> &'static std::sync::Mutex<SolverHealth> {
    static S: std::sync::OnceLock<std::sync::Mutex<SolverHealth>> = std::sync::OnceLock::new();
    S.get_or_init(|| std::sync::Mutex::new(SolverHealth::default()))
}

/// True for the solver's definitive challenge-timeout verdict — the "Error solving the challenge.
/// Timeout after N seconds" body FlareSolverr (and compatibles) return with their 500 after
/// burning the whole budget. Distinct from transport failures (solver unreachable) and from
/// no-cookie successes (unexpected shape).
pub(crate) fn is_challenge_timeout_response(data: &serde_json::Value) -> bool {
    let status = data.get("status").and_then(|v| v.as_str()).unwrap_or("");
    let message = data.get("message").and_then(|v| v.as_str()).unwrap_or("");
    status.eq_ignore_ascii_case("error") && message.contains("Error solving the challenge")
}

/// The longest Retry-After a GetComics call waits out in place. Sleeping out a longer ban inside a
/// search or a download would stall the whole queue, so the call gives up and a later retry comes back.
const MAX_429_WAIT_S: u64 = 90;

/// How long to wait before sending again after GetComics' `attempt`-th 429 (0-based): its
/// Retry-After seconds when it sent a number, else 5 s doubling. None = longer than MAX_429_WAIT_S.
pub(crate) fn wait_after_429(retry_after: Option<&str>, attempt: u32) -> Option<u64> {
    let wait = retry_after
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(5 * 2u64.pow(attempt));
    (wait <= MAX_429_WAIT_S).then_some(wait)
}

/// Bounded 429 handling (Kapowarr-parity), shared by the page fetch and the /dls/ redirect (#287):
/// sends `request`, and while GetComics answers 429, waits (wait_after_429) and sends again, twice
/// at most. Every 429 stamps the rate-limit flag for the health panel. Still 429 after that, or asked
/// to wait longer than MAX_429_WAIT_S: an error that says "rate limited (429)". A rate limit means
/// the source yields nothing THIS round; it is never a blocklist event, and the download side keeps
/// such a request for a later retry instead of holding it for a manual click.
async fn send_with_429_backoff<F>(db: &sqlx::AnyPool, what: &str, request: F) -> anyhow::Result<reqwest::Response>
where
    F: Fn() -> reqwest::RequestBuilder,
{
    let mut res = request().send().await?;
    for attempt in 0..2u32 {
        if res.status() != 429 {
            return Ok(res);
        }
        mark_getcomics_rate_limit_flag(db).await;
        let asked = res.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(|s| s.trim().to_string());
        let Some(wait) = wait_after_429(asked.as_deref(), attempt) else {
            let asked_ms = asked.as_deref().and_then(|s| s.parse::<i64>().ok()).map(|s| s * 1000);
            crate::service_pause::arm_getcomics_rate_limit(db, asked_ms).await;
            anyhow::bail!("GetComics rate limited (429) {}; it asked for {}s, deferring", what, asked.unwrap_or_default());
        };
        log::warn!("[GetComics] 429 rate limited {}; backing off {}s (attempt {}/2).", what, wait, attempt + 1);
        tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
        res = request().send().await?;
    }
    if res.status() == 429 {
        mark_getcomics_rate_limit_flag(db).await;
        let asked_ms = res.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|s| s.trim().parse::<i64>().ok()).map(|s| s * 1000);
        crate::service_pause::arm_getcomics_rate_limit(db, asked_ms).await;
        anyhow::bail!("GetComics rate limited (429) {} after backoff retries", what);
    }
    Ok(res)
}

/// An automated GetComics search that didn't run because GetComics is rate limiting us (beta.057): it is
/// skipped while the pause runs, and a search whose every page fetch failed while a pause runs ends the same
/// way. The search handler reads it (`paused_until_of`): the request is searched again when it ends.
#[derive(Debug)]
pub struct SearchPaused {
    /// When the pause ends (epoch ms).
    pub until: i64,
}

impl std::fmt::Display for SearchPaused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "GetComics is rate limiting searches (paused until {})", self.until)
    }
}

impl std::error::Error for SearchPaused {}

/// The pause end a source's search failed with, when it failed because GetComics is rate limiting us.
pub fn paused_until_of<T>(answer: &anyhow::Result<T>) -> Option<i64> {
    answer.as_ref().err().and_then(|e| e.downcast_ref::<SearchPaused>()).map(|p| p.until)
}

/// beta.057: a search that fetched no page at all, and failed at least one, couldn't search - it is an error
/// ("search failed" in the note), not "nothing found".
pub(crate) fn could_not_search(fetched_any: bool, fetch_failed: bool) -> bool {
    !fetched_any && fetch_failed
}

/// A GetComics search results page: page 1 is `/?s=<query>`, later pages `/page/<n>/?s=<query>`.
/// Kapowarr moved to `?s=…&paged=<n>` (its #391), but its old form had no slash before the `?`, which
/// this one has, so the form stays until a live check shows page 2 broken (fetch_html logs a redirect,
/// and the search stops on a page that repeats the one before it).
pub(crate) fn search_page_url(query: &str, page: i32) -> String {
    let page_path = if page <= 1 { "/".to_string() } else { format!("/page/{}/", page) };
    format!("https://getcomics.org{}?s={}", page_path, urlencoding::encode(query))
}

/// True when a results page lists exactly the posts the page before it listed, in the same order: the
/// site ignored the page number, so later pages can't add anything. Two empty pages are no repeat -
/// an empty page already ends the paging.
pub(crate) fn page_repeats_previous(previous: &[String], current: &[String]) -> bool {
    !current.is_empty() && previous == current
}

async fn fetch_html(client: &Client, db: &sqlx::AnyPool, url: &str, flaresolverr: Option<&str>) -> anyhow::Result<String> {
    let res = send_with_429_backoff(db, &format!("for {}", url), || client.get(url)).await?;
    if reqwest::Url::parse(url).ok().as_ref() != Some(res.url()) {
        log::info!("[GetComics] {} redirected to {}", url, res.url());
    }
    // 403 is Cloudflare's modern challenge status; 503 is the legacy "Just a moment…" interstitial.
    // The GetComics path once caught only 403, so a 503 interstitial on a SEARCH page sailed past the
    // solver entirely (2026-07 worklist item 2). Both now route through the shared session-wrapped
    // solver call.
    if res.status() == 403 || res.status() == 503 {
        if let Some(html) = replay_kept_clearance_on_page(client, url, "GetComics").await {
            return Ok(html);
        }
        if let Some(flare_url) = flaresolverr.filter(|f| !f.is_empty()) {
            let sc = solver_config(db).await;
            log::warn!("[GetComics] {} detected for {}; attempting {} bypass...", res.status(), url, sc.kind);
            match solver_request_get(client, db, flare_url, url, &sc).await {
                Ok(data) => {
                    if let Some(html) = data["solution"]["response"].as_str() {
                        log::info!("[GetComics] {} bypass successful for {}", sc.kind, url);
                        keep_page_solve(url, &data, "GetComics").await;
                        log::debug!("[GetComics Debug] solver response length: {}", html.len());
                        return Ok(html.to_string());
                    }
                    mark_cloudflare_flag(db).await;
                }
                Err(e) => {
                    log::warn!("[GetComics] {} request failed: {}", sc.kind, e);
                    mark_cloudflare_flag(db).await;
                }
            }
        } else {
            // No FlareSolverr configured — record the block so the app can back off.
            mark_cloudflare_flag(db).await;
        }
    }
    Ok(res.text().await?)
}

/// A solved Cloudflare challenge: the cookie header + UA to replay, plus — when the solver reports
/// it — the URL its browser actually LANDED on after clearing the challenge and following redirects,
/// and the status it saw there. Kapowarr-parity (2026-07 review): for one-shot signed /dls/ links the
/// landed URL, not the original hop, is the fetchable one, because the solve itself may have consumed
/// the original signed link in the solver's own browser.
#[derive(Debug, Clone)]
pub struct SolverClearance {
    pub cookie: String,
    pub user_agent: String,
    pub solved_url: Option<String>,
    pub solved_status: Option<u16>,
    /// Whether the cookies include cf_clearance - the one that gets past a challenge. Only a clearance
    /// with it is kept for the site (clearance.rs); a page that isn't challenged answers without it.
    pub has_cf_clearance: bool,
    /// When cf_clearance expires, in Unix seconds: FlareSolverr's `expiry`, Byparr's `expires` (-1 for a
    /// session cookie). The kept clearance lasts until shortly before it.
    pub cf_clearance_expiry: Option<f64>,
}

/// Extracts the cookie header (cf_clearance et al.), browser User-Agent, and the solver's landed
/// URL/status from a FlareSolverr `solution` payload. Returns None if no cookies were present.
/// Pure (no I/O) so it can be unit-tested.
fn parse_flaresolverr_clearance(data: &serde_json::Value) -> Option<SolverClearance> {
    let solution = data.get("solution")?;
    let user_agent = solution.get("userAgent").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let cookies = solution.get("cookies")?.as_array()?;
    let cookie = cookies
        .iter()
        .filter_map(|c| Some(format!("{}={}", c.get("name")?.as_str()?, c.get("value")?.as_str()?)))
        .collect::<Vec<_>>()
        .join("; ");
    if cookie.is_empty() { return None; }
    let cf_clearance = cookies.iter().find(|c| c.get("name").and_then(|n| n.as_str()) == Some("cf_clearance"));
    let cf_clearance_expiry = cf_clearance
        .and_then(|c| c.get("expiry").or_else(|| c.get("expires")))
        .and_then(|v| v.as_f64());
    let solved_url = solution.get("url").and_then(|v| v.as_str()).map(str::trim)
        .filter(|s| !s.is_empty()).map(|s| s.to_string());
    let solved_status = solution.get("status").and_then(|v| v.as_u64()).map(|s| s as u16);
    Some(SolverClearance { cookie, user_agent, solved_url, solved_status, has_cf_clearance: cf_clearance.is_some(), cf_clearance_expiry })
}

/// A challenged page (403/503) fetched again with the site's kept Cloudflare clearance (clearance.rs):
/// its body when the challenge is gone; None when there is no kept clearance, or it no longer passes
/// (then it is dropped).
pub(crate) async fn replay_kept_clearance_on_page(client: &Client, url: &str, tag: &str) -> Option<String> {
    let host = crate::clearance::host_key(url)?;
    let kept = crate::clearance::cache().get(&host).await?;
    let mut request = client.get(url).header("Cookie", &kept.cookie);
    if !kept.user_agent.is_empty() {
        request = request.header("User-Agent", &kept.user_agent);
    }
    let res = match request.send().await {
        Ok(r) => r,
        Err(e) => { log::debug!("[{tag}] Replaying the kept clearance on {url} failed: {e}"); return None; }
    };
    if res.status() == 403 || res.status() == 503 {
        log::info!("[{tag}] The kept Cloudflare clearance for {host} no longer passes; dropping it.");
        crate::clearance::cache().evict_if_same(&host, kept.minted_at).await;
        return None;
    }
    log::info!("[{tag}] Reused the kept Cloudflare clearance for {host} on a page (solved on {}, {}s left).",
        kept.source.label(), kept.secs_left(std::time::Instant::now()));
    res.text().await.ok()
}

/// Keeps the clearance a page solve brought back, so the site's next pages and downloads reuse it.
pub(crate) async fn keep_page_solve(url: &str, data: &serde_json::Value, tag: &str) {
    let (Some(host), Some(raw)) = (crate::clearance::host_key(url), parse_flaresolverr_clearance(data)) else { return };
    if let Some(kept) = crate::clearance::from_solve(&raw, crate::clearance::Source::SearchPage) {
        log::info!("[{tag}] Keeping the Cloudflare clearance for {host} for {}s.", kept.secs_left(std::time::Instant::now()));
        crate::clearance::cache().put(&host, kept).await;
    }
}

/// POSTs one command to a solver /v1 endpoint and parses the JSON body.
async fn solver_post(client: &Client, target: &str, payload: &serde_json::Value, timeout_ms: u64) -> anyhow::Result<serde_json::Value> {
    let res = client.post(target)
        .json(payload)
        .timeout(std::time::Duration::from_millis(timeout_ms))
        .send().await?;
    Ok(res.json().await?)
}

/// Runs a solver `request.get` for `url`, returning the raw JSON response. For FlareSolverr the
/// solve is wrapped in an explicit sessions.create/destroy pair: a created session reuses a warm
/// browser, which Kapowarr's author measured as "orders of magnitude faster" than the temporary
/// browser a sessionless request spins up — and a cold browser is exactly what times out on
/// GetComics' Turnstile (the "status=ok, cookies=0" failures in our logs). Byparr keeps the
/// sessionless shape (no session API). Session create failure degrades to sessionless; the destroy
/// is best-effort and runs even when the solve fails so FlareSolverr doesn't leak browsers.
pub(crate) async fn solver_request_get(client: &Client, db: &sqlx::AnyPool, flare_url: &str, url: &str, sc: &SolverConfig) -> anyhow::Result<serde_json::Value> {
    let target = if flare_url.ends_with("/v1") { flare_url.to_string() } else { format!("{}/v1", flare_url) };
    let host = reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();

    // Fail fast while the breaker is open or the host's challenge was just declared unsolvable —
    // a wedged solver queues requests forever, and re-solving a definitively failed challenge
    // seconds later burns the full budget for the same verdict.
    {
        let mut health = solver_health().lock().unwrap_or_else(|p| p.into_inner());
        if let Some(reason) = health.skip_reason(&host, std::time::Instant::now()) {
            anyhow::bail!("{reason}");
        }
    }

    let session_id = if sc.kind == "flaresolverr" {
        match solver_post(client, &target, &serde_json::json!({ "cmd": "sessions.create" }), 20_000).await {
            Ok(d) => d.get("session").and_then(|s| s.as_str()).map(|s| s.to_string()),
            Err(e) => { log::debug!("[Solver] sessions.create failed, degrading to sessionless solve: {e}"); None }
        }
    } else {
        // Byparr has no session API; Trawl is FlareSolverr-compatible but manages its own
        // session cache internally — both take the sessionless shape.
        None
    };
    let mut payload = serde_json::json!({ "cmd": "request.get", "url": url, "maxTimeout": sc.payload_timeout });
    if let Some(sid) = &session_id {
        payload["session"] = serde_json::Value::String(sid.clone());
    }
    let result = solver_post(client, &target, &payload, sc.http_timeout_ms).await;
    if let Some(sid) = &session_id {
        if let Err(e) = solver_post(client, &target, &serde_json::json!({ "cmd": "sessions.destroy", "session": sid }), 20_000).await {
            log::debug!("[Solver] sessions.destroy failed (ignored): {e}");
        }
    }

    // Health accounting on the request.get outcome (transitions only touch the DB flag, and the
    // std Mutex is never held across an await).
    match &result {
        Err(e) => {
            let opened = {
                let mut health = solver_health().lock().unwrap_or_else(|p| p.into_inner());
                health.record_transport_failure(std::time::Instant::now())
            };
            if opened {
                log::warn!(
                    "[Solver] {} at {} stopped answering ({e}) — that's {} consecutive transport failures, pausing ALL solve attempts for {}s and flagging the health panel. If this persists, RESTART the solver container (a wedged FlareSolverr shows climbing 'Task queue depth' in its own log).",
                    sc.kind, target, SOLVER_BREAKER_THRESHOLD, SOLVER_BREAKER_COOLDOWN.as_secs()
                );
                mark_time_flag(db, "solver_unresponsive_time").await;
            }
        }
        Ok(data) => {
            let closed = {
                let mut health = solver_health().lock().unwrap_or_else(|p| p.into_inner());
                health.record_healthy_transport()
            };
            if closed {
                log::info!("[Solver] {} is answering again — solve attempts resume.", sc.kind);
                clear_time_flag(db, "solver_unresponsive_time").await;
            }
            if is_challenge_timeout_response(data) {
                {
                    let mut health = solver_health().lock().unwrap_or_else(|p| p.into_inner());
                    health.mark_unsolvable(&host, std::time::Instant::now());
                }
                log::warn!(
                    "[Solver] {} ran its full budget but could NOT solve the challenge for {} — this challenge variant may be beyond your solver build. Consider upgrading FlareSolverr to v3.5.0+ (adds Turnstile solving) or switching Solver Backend to Trawl or Byparr in Settings → Downloads. Skipping re-solves for this host for {}s.",
                    sc.kind, host, SOLVER_NEGATIVE_TTL.as_secs()
                );
            }
        }
    }
    result
}

/// Solves a Cloudflare challenge for `url` via the configured solver (FlareSolverr or Byparr — they
/// share the `/v1` request shape; `sc` carries the per-solver `maxTimeout` unit) and returns the
/// clearance to replay on a direct request — plus the solver's landed URL, which callers should
/// prefer for one-shot signed links. cf_clearance is IP+UA-bound, so the caller MUST send the
/// returned User-Agent and run with the same outbound IP as the solver.
pub async fn flaresolverr_clearance(client: &Client, db: &sqlx::AnyPool, flare_url: &str, url: &str, sc: &SolverConfig) -> anyhow::Result<SolverClearance> {
    let data = solver_request_get(client, db, flare_url, url, sc).await?;
    match parse_flaresolverr_clearance(&data) {
        Some(c) => Ok(c),
        None => {
            // Surface WHY so an unsolved challenge (status=error, no solution) can be told apart from a
            // solver that returns cookies in an unexpected shape (status=ok but cookies=0) — from the
            // engine log alone. The full raw response goes to debug for deeper inspection.
            let status = data.get("status").and_then(|v| v.as_str()).unwrap_or("none");
            let message = data.get("message").and_then(|v| v.as_str()).unwrap_or("");
            let cookie_count = data.get("solution").and_then(|s| s.get("cookies")).and_then(|c| c.as_array()).map(|a| a.len());
            log::debug!("[GetComics Debug] FlareSolverr clearance response (no usable cookies): {}",
                serde_json::to_string(&data).map(|s| s.chars().take(600).collect::<String>()).unwrap_or_default());
            Err(anyhow::anyhow!(
                "FlareSolverr returned no usable cookies (status={status}, cookies={cookie_count:?}{})",
                if message.is_empty() { String::new() } else { format!(", message=\"{message}\"") }
            ))
        }
    }
}

/// Interactive query fan-out (parity with performSearch's uniqueSearches): for each query, generate
/// the raw form, a symbol-cleaned form, a trailing-year-stripped form, a trailing-issue-stripped form,
/// AND a zero-padding-stripped form — de-duplicated in order. The de-pad matters because the modal
/// pads issue numbers to 3 digits ("Wolverine 003 2024") while GetComics titles single issues as
/// "#3", so a literal "003" WordPress search misses the post; searching the un-padded "3" form too
/// (4-digit years left intact) makes the real issue surface. The padded form is still searched, so
/// posts titled "#003" are covered as well.
pub(crate) fn interactive_query_variants(queries: &[String]) -> Vec<String> {
    let re_trailing_year = regex::Regex::new(r"\s\d{4}$").unwrap();
    let re_trailing_issue = regex::Regex::new(r"\s#?\d+(?:\.\d+)?$").unwrap();
    let re_pad = regex::Regex::new(r"\b0+(\d{1,3})\b").unwrap();
    let clean_sym = |s: &str| s.replace([':', '-', '&', '/', '\\'], " ").split_whitespace().collect::<Vec<_>>().join(" ");
    let depad = |s: &str| re_pad.replace_all(s, "$1").to_string();
    let mut seen: HashSet<String> = HashSet::new();
    let mut list: Vec<String> = Vec::new();
    for q in queries {
        let no_year = re_trailing_year.replace(q, "").trim().to_string();
        let no_issue = re_trailing_issue.replace(&no_year, "").trim().to_string();
        for base in [q.to_string(), clean_sym(q), no_year.clone(), clean_sym(&no_year), no_issue.clone(), clean_sym(&no_issue)] {
            for cand in [base.clone(), depad(&base)] {
                let c = cand.trim().to_string();
                if !c.is_empty() && seen.insert(c.clone()) { list.push(c); }
            }
        }
    }
    list
}

/// Searches GetComics across the given queries (parity with getcomics.ts search/performSearch at
/// beta.035). Baseline relevance filters (series-name word enforcement + ±1-year guard) apply to
/// BOTH automated and interactive searches; automation additionally applies the strict
/// pack/TPB/variant/issue-number/annual guards and returns only the single best match for the first
/// query with survivors. Interactive fans each query out into the upstream variant set (raw,
/// symbol-cleaned, year-stripped, issue-stripped), aggregates across ALL pages and queries, and
/// de-dupes by URL. `dynamic_year` is the (possibly issue-release-overridden) request year used for
/// issue queries; `series_year` is the original series year used for pack queries.
/// `allow_packs_override == Some(false)` suppresses pack acceptance for isolated-issue automation.
/// Detects a multi-issue/volume RANGE in a release title ("#0 – 9", "Vol. 1 – 4"). Returns the first
/// inclusive (start, end), or None for a single issue. A both-ends-look-like-years span (e.g. "2008-2010")
/// is read as a release-date range, not an issue range, and the end must exceed the start. Kept in
/// lock-step with issue-parser.ts parseIssueRange.
pub fn parse_issue_range(title: &str) -> Option<(u32, u32)> {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r"(?i)(?:#|issues?\s*#?|vol(?:ume)?\.?\s*|v\.?\s*)?(\d{1,4})\s*(?:[-–—]|\bto\b)\s*#?(\d{1,4})").unwrap()
    });
    for cap in re.captures_iter(title) {
        let start = match cap.get(1).and_then(|m| m.as_str().parse::<u32>().ok()) { Some(v) => v, None => continue };
        let end = match cap.get(2).and_then(|m| m.as_str().parse::<u32>().ok()) { Some(v) => v, None => continue };
        let both_look_like_years = (1900..=2099).contains(&start) && (1900..=2099).contains(&end);
        if both_look_like_years { continue; }
        if end > start { return Some((start, end)); }
    }
    None
}

const GC_STOP_WORDS: [&str; 12] = ["the", "a", "an", "of", "and", "or", "vol", "volume", "issue", "black", "white", "blood"];
const GC_OPEN_VARIANT_KEYWORDS: [&str; 7] = ["variant", "special edition", "director's cut", "directors cut", "facsimile", "black and white", "extended"];
const GC_BOUNDED_VARIANT_KEYWORDS: [&str; 6] = ["noir", "b&w", "sketch", "blank", "virgin", "uncut"];
const GC_PACK_TERMS: [&str; 7] = ["story arc", "pack", "complete", "collection", "bundle", "run", "chronological"];

/// What a GetComics search knows about the request, for judging each post title. Pulled out of
/// `search` so the relevance rules can be tested without fetching pages; the rules are the ones the
/// search loop always ran, in the same order.
pub(crate) struct PostFilter {
    is_interactive: bool,
    is_manga: bool,
    allow_bulk_packs: bool,
    clean_original: String,
    req_num: Option<f32>,
    is_looking_for_omnibus: bool,
    is_looking_for_annual: bool,
    user_wants_variant: bool,
    original_query_words: Vec<String>,
    reverse_guard_words: Vec<String>,
    series_year: Option<String>,
    expander: crate::search_engine::AcronymExpander,
}

impl PostFilter {
    pub(crate) fn new(
        original_name: &str,
        is_interactive: bool,
        is_manga: bool,
        allow_bulk_packs: bool,
        series_year: Option<&str>,
        acronyms: &HashMap<String, String>,
    ) -> Self {
        // Query context derived from the ORIGINAL name (parity with performSearch's cleanOriginal).
        // Normalize first ("#1: Book One" -> "#1", "….cbz" -> "…"): otherwise a subtitle keyword like
        // "Book" flips this single-issue request into omnibus mode, and a leaked file extension ("cbz")
        // or subtitle word gets enforced as a required title word — rejecting every real single-issue file.
        let core_original = crate::search_engine::normalize_request_name(original_name);
        let clean = |s: &str| s.replace([':', '-', '&'], " ")
            .split_whitespace().collect::<Vec<&str>>().join(" ").to_lowercase();
        let clean_original = clean(&core_original);
        // The series words are compared acronym-expanded on both sides (the post title gets the same
        // treatment in is_relevant), so "TMNT: The Last Ronin" and "Teenage Mutant Ninja Turtles - The
        // Last Ronin" name one series. Number, year, edition and variant checks keep the raw name.
        let expander = crate::search_engine::AcronymExpander::new(acronyms);
        let clean_cmp = clean(&expander.expand(&core_original));
        let user_wants_variant = GC_BOUNDED_VARIANT_KEYWORDS.iter().any(|k| clean_original.contains(k))
            || GC_OPEN_VARIANT_KEYWORDS.iter().any(|k| clean_original.contains(k));
        let req_num = crate::search_engine::extract_number(&clean_original, is_manga, false);
        let is_looking_for_omnibus = Self::tpb_terms(is_manga).iter().any(|t| clean_original.contains(t));
        let is_looking_for_annual = clean_original.contains("annual");

        let original_query_words: Vec<String> = clean_cmp.chars()
            .map(|c| if c.is_alphanumeric() { c } else { ' ' })
            .collect::<String>()
            .split_whitespace()
            .filter(|w| !GC_STOP_WORDS.contains(w))
            .map(|s| s.to_string())
            .collect();

        // Reverse-guard request words (#202): numeric-inclusive, built by the SAME pipeline as the
        // release-title side (lock-step with filter_and_score's reverse_guard_words).
        let reverse_guard_words = crate::search_engine::guard_query_words(&clean_cmp);

        Self {
            is_interactive,
            is_manga,
            allow_bulk_packs,
            clean_original,
            req_num,
            is_looking_for_omnibus,
            is_looking_for_annual,
            user_wants_variant,
            original_query_words,
            reverse_guard_words,
            series_year: series_year.map(str::to_string),
            expander,
        }
    }

    fn tpb_terms(is_manga: bool) -> Vec<&'static str> {
        let mut terms = vec!["omnibus", "tpb", "compendium", "collection", "hc", "hardcover", "trade paperback"];
        if !is_manga { terms.extend_from_slice(&["vol ", "volume ", "book "]); }
        terms
    }

    pub(crate) fn clean_original(&self) -> &str {
        &self.clean_original
    }

    pub(crate) fn req_num(&self) -> Option<f32> {
        self.req_num
    }

    /// The words of one query that a post title has to contain (stop words dropped, acronyms
    /// expanded — the acronym query and the full-name query then demand the same words).
    pub(crate) fn query_words(&self, q: &str) -> Vec<String> {
        self.expander.expand(q).to_lowercase().split(' ')
            .filter(|w| !w.is_empty() && !GC_STOP_WORDS.contains(w))
            .map(|s| s.to_string())
            .collect()
    }

    /// Whether the post titled `title` passes, for the query whose words are `safe_query_words` and
    /// whose year anchor is `req_year`.
    pub(crate) fn is_relevant(&self, title: &str, safe_query_words: &[String], req_year: Option<&str>) -> bool {
        static RE_WORD_NUM: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        let re_word_num = RE_WORD_NUM.get_or_init(|| regex::Regex::new(r"\d+(?:\.\d+)?").unwrap());
        let title_lower = title.to_lowercase();
        // Series-word comparisons (required words, off-series guard) read the acronym-expanded title.
        let title_cmp = self.expander.expand(&title_lower);
        let mut is_relevant = true;

        // Pack-SHAPED title: bundle keyword, or a multi-issue/volume RANGE ("#0 – 9",
        // "Vol. 1 – 4") — GetComics bundles older runs as ranges with no pack KEYWORD.
        // Computed pre-year-check for the #202 series-year anchor; ACCEPTANCE as a pack
        // still requires allow_bulk_packs below.
        let is_pack_shaped = GC_PACK_TERMS.iter().any(|t| title_lower.contains(t))
            || parse_issue_range(&title_lower).is_some();

        // --- BASELINE FILTERS (both automated and interactive, beta.035) ---

        // 1. Enforce the core series name: every significant query word must appear. For a
        // single-issue request only the series name (words before the issue number) is
        // enforced, so a subtitle GetComics omitted doesn't fail an otherwise-correct match.
        {
            let mut words_to_enforce: Vec<String> = if self.req_num.is_some() && !self.is_looking_for_omnibus {
                safe_query_words.to_vec()
            } else {
                self.original_query_words.clone()
            };
            if self.req_num.is_some() && !self.is_looking_for_omnibus {
                if let Some(idx) = safe_query_words.iter().position(|w| {
                    re_word_num.find(w).and_then(|m| m.as_str().parse::<f32>().ok()) == self.req_num
                }) {
                    words_to_enforce = safe_query_words[..idx].to_vec();
                }
            }
            for w in &words_to_enforce {
                if !w.chars().all(char::is_numeric) && !title_cmp.contains(w.as_str()) {
                    is_relevant = false;
                    break;
                }
            }
        }

        // 2. Enforce the release year (±1 variance between ComicVine and uploaders).
        // #202: automated pack-shaped candidates anchor on the SERIES year (fallback:
        // request year), per-CANDIDATE — a pack can surface from a numbered query whose
        // req_year is the per-issue release year, which is exactly how "Batman '66
        // (Collection) (2013-2018)" passed ±1 against 2012-2014 issues of Batman (2011).
        // Singles keep the per-issue anchor (the long-running-series release-year override
        // is untouched); interactive keeps the old per-request anchor (humans pick).
        if is_relevant {
            let anchor_year = if self.is_interactive {
                req_year.map(str::to_string)
            } else {
                crate::search_engine::pack_anchor_year(is_pack_shaped, self.series_year.as_deref(), req_year)
            };
            if let Some(ry) = &anchor_year {
                if let Some(ty) = crate::search_engine::find_title_year(&title_lower) {
                    if let (Ok(ryn), Ok(tyn)) = (ry.parse::<i32>(), ty.parse::<i32>()) {
                        if (ryn - tyn).abs() > 1 { is_relevant = false; }
                    }
                }
            }
        }

        // --- STRICT AUTOMATION-ONLY FILTERS ---
        if !self.is_interactive && is_relevant {
            // Pack ACCEPTANCE = pack-shaped + bulk enabled (shape computed above so the
            // year anchor could use it; ranges count so volume-batches aren't rejected as
            // unwanted TPBs).
            let is_pack = self.allow_bulk_packs && is_pack_shaped;

            // TPB guard: reject collected editions when a single issue was requested.
            if self.req_num.is_some() && !self.is_looking_for_omnibus && !is_pack {
                let has_unexpected_tpb = Self::tpb_terms(self.is_manga).iter()
                    .any(|t| !self.clean_original.contains(*t) && title_lower.contains(*t));
                if has_unexpected_tpb { is_relevant = false; }
            }

            // Variant guard (only when the user didn't ask for a variant).
            if is_relevant
                && !self.user_wants_variant
                && (GC_OPEN_VARIANT_KEYWORDS.iter().any(|k| title_lower.contains(k))
                    || crate::search_engine::matches_bounded_variant(&title_lower))
            {
                is_relevant = false;
            }

            // Issue-number guard.
            if is_relevant && !self.is_looking_for_omnibus && !is_pack {
                if let Some(rn) = &self.req_num {
                    match &crate::search_engine::extract_title_number(&title_lower, self.is_manga) {
                        Some(tn) if tn != rn => is_relevant = false,
                        None => is_relevant = false,
                        _ => {}
                    }
                }
            }

            // OFF-SERIES REVERSE GUARD: GetComics' site search is fuzzy, so "Wolverine #1"
            // returns sibling series too ("Savage Wolverine #1" — field incident: a 2025
            // facsimile of it auto-downloaded for the 2024 Wolverine series; the required-
            // word check only catches MISSING words and the ±1 year guard was defeated by
            // the reprint year). Reject a single-issue post whose core series words include
            // one the request lacks — same guard Prowlarr has run since beta.068. #202:
            // packs are no longer blanket-exempt — they run the pack variant, which allows
            // bundle vocabulary and numerics but still rejects foreign words ("Arkham City
            // Game Spin-Offs"). Interactive search never reaches this block, so manual
            // picks stay unrestricted.
            if is_relevant && self.req_num.is_some() && !self.reverse_guard_words.is_empty() {
                if !is_pack {
                    let extra = crate::search_engine::off_series_extra_words(&title_cmp, &self.reverse_guard_words);
                    if !extra.is_empty() {
                        log::debug!("[GetComics Debug] Discarding off-series post \"{}\" — extra series words {:?} not in requested \"{}\".", title, extra, self.clean_original);
                        is_relevant = false;
                    }
                } else {
                    let extra = crate::search_engine::off_series_pack_extra_words(&title_cmp, &self.reverse_guard_words);
                    if !extra.is_empty() {
                        log::debug!("[GetComics Debug] Discarding off-series PACK \"{}\" — extra series words {:?} not in requested \"{}\".", title, extra, self.clean_original);
                        is_relevant = false;
                    }
                }
            }

            // Annual guard.
            if is_relevant && !self.is_looking_for_annual && title_lower.contains("annual") {
                is_relevant = false;
            }
        }

        is_relevant
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn search(
    db: &sqlx::AnyPool,
    limiter: &crate::rate_limiter::RateLimiter,
    queries: &[String],
    is_interactive: bool,
    original_name: &str,
    dynamic_year: Option<&str>,
    series_year: Option<&str>,
    is_manga: bool,
    allow_packs_override: Option<bool>,
    acronyms: &HashMap<String, String>,
) -> anyhow::Result<Vec<ProwlarrResult>> {
    let ddl_enabled: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'ddl_enabled'"#).fetch_optional(db).await?;
    if ddl_enabled.as_deref() == Some("false") { return Ok(vec![]); }

    // beta.057: an automated search waits out GetComics' rate limit instead of running into it (and reading
    // "nothing found"); Interactive Search still runs - a person asked, and the dialog says it's paused.
    if !is_interactive {
        if let Some(until) = crate::service_pause::getcomics_rate_limited_until(db).await {
            log::info!("[GetComics] Rate limited; not searching it until the pause ends ({}s).", (until - crate::service_pause::now_ms()).max(0) / 1000);
            return Err(SearchPaused { until }.into());
        }
    }

    let mut allow_bulk_packs = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'allow_bulk_packs'"#)
        .fetch_optional(db).await?.unwrap_or_default() == "true";
    // Automated isolated-issue requests override the global setting (beta.035).
    if !is_interactive && allow_packs_override == Some(false) {
        allow_bulk_packs = false;
    }

    // Admin-tunable page depth (beta.035); safe defaults 4 (interactive) / 5 (automated).
    let interactive_pages: i32 = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'getcomics_interactive_pages'"#)
        .fetch_optional(db).await?.and_then(|v| v.trim().parse().ok()).unwrap_or(4);
    let automated_pages: i32 = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'getcomics_automated_pages'"#)
        .fetch_optional(db).await?.and_then(|v| v.trim().parse().ok()).unwrap_or(5);
    let max_pages = if is_interactive { interactive_pages } else { automated_pages };

    let flare_url: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'flaresolverr_url'"#).fetch_optional(db).await?;
    let client = crate::browser_http_client();

    let article_sel = Selector::parse("article, .post").unwrap();
    let a_sel = Selector::parse("h1.post-title a, h2.post-title a, h1 a, h2 a, .post-header a").unwrap();

    // Everything this search knows about the request, for judging each post (see PostFilter).
    let post_filter = PostFilter::new(original_name, is_interactive, is_manga, allow_bulk_packs, series_year, acronyms);

    // Interactive: fan each incoming query out into the upstream variant set (+ a de-padded form so a
    // "003" request still matches GetComics' "#3" post titles). See interactive_query_variants.
    let query_list: Vec<String> = if is_interactive {
        interactive_query_variants(queries)
    } else {
        queries.to_vec()
    };

    // Detects broad/pack queries (no issue number) so they search against the series year.
    let re_issue_marker = regex::Regex::new(r"(?i)(?:#|issue\s*#?|ch(?:apter)?\s*\.?)\s*\d+").unwrap();
    let re_word_num = regex::Regex::new(r"\d+(?:\.\d+)?").unwrap();
    // A 4-digit year is NOT an issue number — strip years before the bare-digit issue check below.
    let re_year = regex::Regex::new(r"\b(?:19|20)\d{2}\b").unwrap();
    // GetComics post titles use UNPADDED issue numbers ("#1", "Vol. 1"), so a zero-padded query (e.g. the
    // interactive modal padding to "001") matches nothing. Strip leading zeros from numeric tokens.
    let re_pad = regex::Regex::new(r"\b0+(\d)").unwrap();

    let mut results: Vec<ProwlarrResult> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();
    // beta.057: whether any results page came back, and whether a fetch failed.
    let mut fetched_any = false;
    let mut fetch_failed = false;

    'queries: for q in &query_list {
        let q_stripped = re_pad.replace_all(q, "$1").into_owned();
        let q = &q_stripped;
        log::info!("[GetComics] Searching for: \"{}\"", q);
        let safe_query_words = post_filter.query_words(q);

        // A query targets a SPECIFIC issue when it carries an issue marker OR any bare non-year digit.
        // The query builder strips the '#', so a plain "Wolverine 22" has no marker but IS an issue query
        // — the old marker-only check misclassified it as a pack and searched the series year, missing the
        // accurate per-issue release year (the N+1 long-running-series bug). True broad/pack queries
        // ("Wolverine", "Wolverine collection") have no digit and keep the series year so a "(2024)"
        // collection isn't rejected for a 2026 issue. Parity with automation.ts queryTargetsIssue.
        let targets_issue =
            re_issue_marker.is_match(q) || re_word_num.is_match(&re_year.replace_all(q, " "));
        let active_year = if targets_issue { dynamic_year } else { series_year };
        let req_year: Option<String> = crate::search_engine::find_title_year(post_filter.clean_original())
            .or_else(|| active_year.map(|s| s.to_string()));

        let mut q_results: Vec<ProwlarrResult> = Vec::new();

        // The previous page's post links, to notice a page number the site ignored (see page_repeats_previous).
        let mut previous_links: Vec<String> = Vec::new();

        for page in 1..=max_pages {
            limiter.enforce(crate::rate_limiter::GETCOMICS, if is_interactive { 2500 } else { 4000 }).await;

            let search_url = search_page_url(q, page);
            log::debug!("[GetComics Debug] Searching page {}/{}: {}", page, max_pages, search_url);

            let html = match fetch_html(&client, db, &search_url, flare_url.as_deref()).await {
                Ok(h) => { fetched_any = true; h }
                Err(e) => { log::warn!("[GetComics] Fetch failed for \"{}\": {}", q, e); fetch_failed = true; break; }
            };

            // Extract (title, link, size) first so the non-Send scraper types are dropped before any
            // await. Size comes from the teaser text each article carries on the RESULTS page
            // ("Size : 350 MB") — no extra request needed (Kapowarr reads the same text).
            let posts_data: Vec<(String, String, i64)> = {
                let document = Html::parse_document(&html);
                let posts: Vec<_> = document.select(&article_sel).collect();
                if posts.is_empty() { break; } // reached the end of pagination
                posts.iter().filter_map(|article| {
                    article.select(&a_sel).next().map(|a| {
                        let teaser = article.text().collect::<Vec<_>>().join(" ");
                        (
                            a.inner_html().trim().to_string(),
                            a.value().attr("href").unwrap_or("").to_string(),
                            parse_size_bytes(&teaser).unwrap_or(0),
                        )
                    })
                }).filter(|(t, l, _)| !t.is_empty() && !l.is_empty()).collect()
            };

            let links: Vec<String> = posts_data.iter().map(|(_, l, _)| l.clone()).collect();
            if page_repeats_previous(&previous_links, &links) {
                log::info!("[GetComics] Page {} of \"{}\" repeated page {}; stopping here (the site may be ignoring the page number).", page, q, page - 1);
                break;
            }
            previous_links = links;

            for (title, link, size) in posts_data {
                if post_filter.is_relevant(&title, &safe_query_words, req_year.as_deref()) {
                    q_results.push(ProwlarrResult {
                        guid: link.clone(), title, size, indexer: "GetComics".to_string(),
                        seeders: 100, peers: 0, info_url: link.clone(), download_url: link,
                        protocol: "ddl".to_string(), publish_date: "N/A".to_string(), info_hash: None,
                        matched_query: None, query_rung: None, grabs: None,
                    });
                }
            }

            // Only halt pagination early for background automation; interactive captures every page.
            if !q_results.is_empty() && !is_interactive {
                log::debug!("[GetComics Debug] Found {} valid matches on page {}. Halting pagination.", q_results.len(), page);
                break;
            }
        }

        // Year-first then shortest-title sort, per query (parity with performSearch's sort).
        q_results.sort_by(|a, b| {
            if let Some(ry) = &req_year {
                let a_has = a.title.contains(ry.as_str());
                let b_has = b.title.contains(ry.as_str());
                if a_has != b_has { return b_has.cmp(&a_has); }
            }
            a.title.len().cmp(&b.title.len())
        });

        if !q_results.is_empty() {
            if !is_interactive {
                // Automation takes the absolute best match instantly (upstream returns [results[0]]).
                log::info!("[GetComics] Found {} relevant result(s) for query: \"{}\" — taking the best.", q_results.len(), q);
                results.push(q_results.remove(0));
                break 'queries;
            }
            // Interactive collects everything, de-duped by URL.
            for r in q_results {
                if seen_urls.insert(r.download_url.clone()) {
                    results.push(r);
                }
            }
        }
    }

    // Interactive: float the requested issue + year to the TOP of the whole aggregate. The per-query
    // sort only orders within one query, and the name-only broad variant injects other issues, so the
    // exact match would otherwise be buried among "Wolverine #1/#2/#4…" posts.
    if is_interactive {
        let sort_year = crate::search_engine::find_title_year(post_filter.clean_original())
            .or_else(|| series_year.map(|s| s.to_string()))
            .or_else(|| dynamic_year.map(|s| s.to_string()));
        let req_num = post_filter.req_num();
        results.sort_by(|a, b| {
            if let Some(rn) = req_num {
                let am = crate::search_engine::extract_title_number(&a.title.to_lowercase(), is_manga) == Some(rn);
                let bm = crate::search_engine::extract_title_number(&b.title.to_lowercase(), is_manga) == Some(rn);
                if am != bm { return bm.cmp(&am); }
            }
            if let Some(ry) = &sort_year {
                let ah = a.title.contains(ry.as_str());
                let bh = b.title.contains(ry.as_str());
                if ah != bh { return bh.cmp(&ah); }
            }
            a.title.len().cmp(&b.title.len())
        });
    }

    // beta.057: no page came back at all - GetComics couldn't be searched. While it is rate limiting us that
    // is the pause (searched again when it ends); otherwise an error, "search failed", not "nothing found".
    if could_not_search(fetched_any, fetch_failed) {
        if !is_interactive {
            if let Some(until) = crate::service_pause::getcomics_rate_limited_until(db).await {
                return Err(SearchPaused { until }.into());
            }
        }
        anyhow::bail!("GetComics couldn't be searched: no results page came back");
    }

    Ok(results)
}

/// Classifies a decoded download URL into a hoster key. GetComics is split into two:
/// `getcomics_direct` (the comicfiles CDN — fast, no Cloudflare challenge) and `getcomics_main`
/// (getcomics.org/dls/… — the "main server" endpoint that sits behind Cloudflare and needs a solver).
/// URL-based checks win over `is_main_btn` so a "Download Now" button pointing at comicfiles is still
/// classed direct; a main-server button we can't otherwise classify defaults to the gated path.
/// Kept in lock-step with the Node `getHosterFromUrl`.
fn get_hoster_from_url(url: &str, is_main_btn: bool) -> String {
    let u = url.to_lowercase();
    // Fast GetComics file CDN — never Cloudflare-gated. Keep high priority.
    if u.contains("comicfiles") || u.contains("comic-files") { return "getcomics_direct".to_string(); }
    // GetComics' own "main server" endpoint sits behind Cloudflare. Last resort.
    if u.contains("/dls/") && u.contains("getcomics") { return "getcomics_main".to_string(); }
    if u.contains("mediafire.com") { return "mediafire".to_string(); }
    if u.contains("mega.nz") || u.contains("mega.co.nz") { return "mega".to_string(); }
    if u.contains("pixeldrain.com") { return "pixeldrain".to_string(); }
    if u.contains("terabox.com") || u.contains("teraboxapp.com") { return "terabox".to_string(); }
    if u.contains("rootz") { return "rootz".to_string(); }
    if u.contains("vikingfile") { return "vikingfile".to_string(); }
    // A "main server / download now" button we couldn't classify by URL is GetComics' gated path.
    if is_main_btn { return "getcomics_main".to_string(); }

    "unknown".to_string()
}

/// The mirror a download button's LABEL names, for buttons whose link is GetComics' own /dls/
/// redirect (#209). Whole-word match on the button text + title, so "Omega Men" is not Mega.
/// GetComics' own buttons ("Main Server", "Download Now", "Mirror", "Link 2") and anything unknown
/// return None — they stay classified by URL.
fn hoster_from_label(label: &str) -> Option<&'static str> {
    let words: Vec<String> = label.to_lowercase()
        .chars().map(|c| if c.is_alphanumeric() { c } else { ' ' }).collect::<String>()
        .split_whitespace().map(|w| w.to_string()).collect();
    let joined = words.join(" ");
    let has = |w: &str| words.iter().any(|x| x == w);
    let has_phrase = |p: &str| joined.contains(p);
    if has("pixeldrain") || has_phrase("pixel drain") { return Some("pixeldrain"); }
    if has("mediafire") || has_phrase("media fire") { return Some("mediafire"); }
    if has("mega") { return Some("mega"); }
    if has("terabox") || has_phrase("tera box") { return Some("terabox"); }
    if has("vikingfile") || has_phrase("viking file") { return Some("vikingfile"); }
    if has("rootz") { return Some("rootz"); }
    None
}

/// Where a GetComics /dls/ redirect actually landed, if it left GetComics: the URL to hand the
/// hoster's resolver. None while the response is still on getcomics.org (the redirect itself, a
/// Cloudflare interstitial, a query-string variant) or isn't a web URL at all.
pub fn landed_hoster_url(original: &str, landed: &str) -> Option<String> {
    if landed == original { return None; }
    let url = reqwest::Url::parse(landed).ok()?;
    if !matches!(url.scheme(), "http" | "https") { return None; }
    let host = url.host_str()?.to_lowercase();
    if host == "getcomics.org" || host.ends_with(".getcomics.org") { return None; }
    Some(landed.to_string())
}

/// Follow a GetComics /dls/ redirect to the mirror it points at (#209), without downloading
/// anything: a plain GET through the browser client (redirects followed, body never read), and
/// when GetComics answers with a Cloudflare challenge instead, the configured solver's landed URL —
/// the same landed-URL mechanism the streamer uses for gated main-server links. Ok(None) = it never
/// left getcomics.org (no solver configured, or the solve didn't get through); the caller moves on
/// to its next candidate.
pub async fn resolve_redirect(db: &sqlx::AnyPool, url: &str) -> anyhow::Result<Option<String>> {
    let client = crate::browser_http_client();
    // #287 (Tobechukwu-Njoku): a 429 here used to fail the hoster at once, and with many requests
    // starting together every hoster behind a redirect failed the same way. The same bounded backoff
    // as the page fetch now; an error that is still "rate limited" keeps the request for a retry.
    let resp = send_with_429_backoff(db, "the redirect link", || {
        client.get(url)
            .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
            .timeout(std::time::Duration::from_secs(25))
    }).await?;
    let landed = resp.url().to_string();
    let status = resp.status().as_u16();
    drop(resp); // never read the body — a mirror page or a file, either way not ours to fetch here
    if let Some(hoster_url) = landed_hoster_url(url, &landed) {
        log::info!("[GetComics] Redirect resolved: {} -> {}", url, hoster_url);
        return Ok(Some(hoster_url));
    }

    // The site's kept clearance first: a redirect behind the challenge may need no solve at all.
    if let Some(host) = crate::clearance::host_key(url) {
        if let Some(kept) = crate::clearance::cache().get(&host).await {
            let mut request = client.get(url)
                .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
                .header("Cookie", &kept.cookie)
                .timeout(std::time::Duration::from_secs(25));
            if !kept.user_agent.is_empty() {
                request = request.header("User-Agent", &kept.user_agent);
            }
            if let Ok(replayed) = request.send().await {
                let replay_landed = replayed.url().to_string();
                drop(replayed);
                if let Some(hoster_url) = landed_hoster_url(url, &replay_landed) {
                    log::info!("[GetComics] Redirect resolved with the kept Cloudflare clearance for {}: {} -> {}", host, url, hoster_url);
                    return Ok(Some(hoster_url));
                }
            }
            log::info!("[GetComics] The kept Cloudflare clearance for {} did not pass the redirect; dropping it.", host);
            crate::clearance::cache().evict_if_same(&host, kept.minted_at).await;
        }
    }

    log::info!("[GetComics] Redirect {} stayed on getcomics.org (HTTP {}); asking the solver to follow it.", url, status);
    let flare_url: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'flaresolverr_url'"#)
        .fetch_optional(db).await.ok().flatten().filter(|s: &String| !s.trim().is_empty());
    let Some(flare_url) = flare_url else {
        log::warn!("[GetComics] No solver configured; the redirect cannot be followed past the challenge.");
        return Ok(None);
    };
    let sc = solver_config(db).await;
    let challenged = status == 403 || status == 503;
    let clearance = match flaresolverr_clearance(&client, db, &flare_url, url, &sc).await {
        Ok(c) => c,
        Err(e) if challenged => anyhow::bail!("GetComics' Cloudflare check blocked the redirect ({}: {})", crate::download::ERR_CF_BLOCKED, e),
        Err(e) => return Err(e),
    };
    if let (Some(host), Some(kept)) = (crate::clearance::host_key(url), crate::clearance::from_solve(&clearance, crate::clearance::Source::Link)) {
        crate::clearance::cache().put(&host, kept).await;
    }
    match clearance.solved_url.as_deref().and_then(|l| landed_hoster_url(url, l)) {
        Some(hoster_url) => {
            log::info!("[GetComics] Redirect resolved via {}: {} -> {}", sc.kind, url, hoster_url);
            Ok(Some(hoster_url))
        }
        None if challenged && clearance.solved_status.is_some_and(|s| s == 403 || s == 503) => {
            anyhow::bail!("GetComics' Cloudflare check blocked the redirect ({}: the solver's browser stayed on the challenge)", crate::download::ERR_CF_BLOCKED)
        }
        None => {
            log::warn!("[GetComics] The solver's browser did not leave getcomics.org for {} (landed: {:?}).", url, clearance.solved_url);
            Ok(None)
        }
    }
}

/// The requested issue a multi-pack article should be section-targeted to. The caller derives it from
/// the request name (only when it explicitly names an issue); `year` is the dynamic per-issue year,
/// used to disambiguate same-numbered issues across volumes.
pub struct DeepLinkTarget {
    pub issue_num: f32,
    pub year: Option<String>,
}

/// Outcome of resolving an article page to hoster links.
pub enum DeepLinkOutcome {
    /// Ranked candidates (one link per hoster, highest-priority first). Returning the full list — not
    /// just the top — lets the caller fall back hoster-by-hoster at download time when the preferred
    /// one fails. Empty = no enabled hoster found.
    Links(Vec<DeepLinkResult>),
    /// Multi-pack page (>= 2 range-labeled archive sections) where no single archive cleanly contains
    /// the requested issue — the caller should stall the request for human review rather than grab an
    /// arbitrary archive.
    Ambiguous,
}

/// Turn one anchor into a classified deep link, or None if it isn't a real download button / a known
/// hoster. This is the exact per-anchor logic the flat scraper always used (lock-step with Node's
/// classifyAnchor in getcomics.ts).
fn classify_anchor(a_tag: ElementRef) -> Option<DeepLinkResult> {
    let raw_href = a_tag.value().attr("href").unwrap_or("");
    let text = a_tag.text().collect::<Vec<_>>().join(" ").to_lowercase();
    let title_attr = a_tag.value().attr("title").unwrap_or("").to_lowercase();
    let btn_class = a_tag.value().attr("class").unwrap_or("").to_lowercase();

    let mut decoded = raw_href.to_string();
    if let Some(idx) = raw_href.find("go.php-url=") {
        let mut encoded = raw_href[idx + 11..].to_string();
        // The base64 payload ends at the query separator; a trailing &hoster=… suffix is not
        // part of it. Strict base64 would reject the whole string, so truncate first — the
        // correct read of the wrapped URL (Node decoded leniently and kept the leading run).
        if let Some(amp) = encoded.find(['&', '#']) { encoded.truncate(amp); }
        encoded = encoded.replace("%3D", "=").replace("%3d", "=");
        while !encoded.len().is_multiple_of(4) { encoded.push('='); }

        if let Ok(bytes) = STANDARD.decode(&encoded) {
            if let Ok(s) = String::from_utf8(bytes) { decoded = s; }
        }
    }

    if decoded.is_empty() { return None; }

    let is_main_btn = text.contains("main server") ||
                      title_attr.contains("main server") ||
                      text.contains("download now") ||
                      text.contains("direct download") ||
                      (btn_class.contains("aio-button") && text.contains("download"));

    if is_main_btn && !raw_href.contains("go.php") && !decoded.to_lowercase().ends_with(".cbz") && !decoded.to_lowercase().ends_with(".zip") && !decoded.to_lowercase().ends_with(".cbr")
        && !decoded.contains("comicfiles") && !decoded.contains("comic-files") && !decoded.contains("getcomics") {
            return None;
        }

    let hoster = get_hoster_from_url(&decoded, is_main_btn);
    if hoster == "unknown" { return None; }

    // #209: GetComics routes some mirror buttons through its own /dls/ redirect, so the URL says
    // "main server" while the button says PixelDrain — and the one-per-hoster dedupe then dropped
    // the mirror as a duplicate main-server link. For a redirect link the button's LABEL names the
    // hoster; the link is followed at download time (resolve_redirect). A URL that names its host
    // keeps URL classification — the label is consulted only when the URL is GetComics' redirector.
    if hoster == "getcomics_main" && decoded.to_lowercase().contains("/dls/") {
        if let Some(mirror) = hoster_from_label(&format!("{} {}", text, title_attr)) {
            log::debug!("[GetComics Debug] Decoded deep link -> {} (hoster: {} by label, via GetComics redirect)", decoded, mirror);
            return Some(DeepLinkResult { url: decoded, hoster: mirror.to_string(), via_redirect: true });
        }
    }
    log::debug!("[GetComics Debug] Decoded deep link -> {} (hoster: {})", decoded, hoster);
    Some(DeepLinkResult { url: decoded, hoster, via_redirect: false })
}

/// Parse the article HTML into the FLAT anchor sweep (the single-page default the scraper always used)
/// plus heading-grouped SECTIONS scoped to the post body, walked in document order so each download
/// button group lands under its preceding h1–h5 heading. Sections are used ONLY for multi-pack
/// targeting. Sync + DB-free so the DOM walk is unit-testable.
fn extract_article_links(html: &str) -> (Vec<DeepLinkResult>, Vec<(String, Vec<DeepLinkResult>)>) {
    let document = Html::parse_document(html);
    let a_sel = Selector::parse("a").unwrap();

    let mut flat = Vec::new();
    for a_tag in document.select(&a_sel) {
        if let Some(l) = classify_anchor(a_tag) { flat.push(l); }
    }

    let scope_sel = Selector::parse(".post-contents, .entry-content, article").unwrap();
    let scope = document.select(&scope_sel).next().unwrap_or_else(|| document.root_element());
    let mut sections: Vec<(String, Vec<DeepLinkResult>)> = Vec::new();
    let mut label = String::new();
    let mut links: Vec<DeepLinkResult> = Vec::new();
    for node in scope.descendants() {
        let Some(el) = ElementRef::wrap(node) else { continue };
        match el.value().name() {
            "h1" | "h2" | "h3" | "h4" | "h5" => {
                if !links.is_empty() { sections.push((label.clone(), std::mem::take(&mut links))); }
                label = el.text().collect::<Vec<_>>().join(" ").split_whitespace().collect::<Vec<_>>().join(" ");
            }
            "a" => {
                if let Some(l) = classify_anchor(el) { links.push(l); }
            }
            _ => {}
        }
    }
    if !links.is_empty() { sections.push((label, links)); }

    (flat, sections)
}

/// First 4-digit year (19xx/20xx) in a section label, e.g. "Crossed Vol. 2 (2012-2013)" → 2012.
fn find_label_year(label: &str) -> Option<i32> {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"\b((?:19|20)\d{2})\b").unwrap());
    re.captures(label).and_then(|c| c.get(1)).and_then(|m| m.as_str().parse().ok())
}

/// Sort by enabled-priority position, then de-dupe to one link per hoster (keep the highest-priority
/// occurrence). The caller tries these in order at download time, so one-per-hoster avoids re-attempting
/// several Cloudflare-gated getcomics.org/dls/ links (each can cost a 300s solve) while still giving
/// real mirror fallbacks.
/// The enabled hoster order with every getcomics_* entry moved to the END (relative order kept in
/// both halves) — the large-download ranking (gc_avoid_large_downloads). Pure, unit-tested.
fn demote_getcomics_hosters(enabled_order: &[String]) -> Vec<String> {
    let (gc, rest): (Vec<String>, Vec<String>) = enabled_order
        .iter()
        .cloned()
        .partition(|h| h.starts_with("getcomics"));
    rest.into_iter().chain(gc).collect()
}

fn rank_and_dedupe(mut links: Vec<DeepLinkResult>, enabled_order: &[String]) -> Vec<DeepLinkResult> {
    links.sort_by(|a, b| {
        let pos_a = enabled_order.iter().position(|x| x == &a.hoster).unwrap_or(usize::MAX);
        let pos_b = enabled_order.iter().position(|x| x == &b.hoster).unwrap_or(usize::MAX);
        pos_a.cmp(&pos_b)
    });
    let mut seen_hosters: HashSet<String> = HashSet::new();
    links.into_iter().filter(|l| seen_hosters.insert(l.hoster.clone())).collect()
}

enum SectionSelection {
    /// Fewer than 2 range-labeled sections — an ordinary post; use the flat behavior.
    NotMultiPack,
    /// Multi-pack page, but no section cleanly contains the requested issue.
    Ambiguous,
    /// The chosen section's (enabled) links.
    Section(Vec<DeepLinkResult>),
}

/// SECTION-TARGETING (multi-pack pages only). Diverge from the flat behavior ONLY when >= 2 sections
/// each name a distinct issue/volume RANGE — that is the signature of a multi-archive page (e.g. a
/// "Crossed Collection" listing 11 separate archives), and it guards an ordinary post (whose incidental
/// headings carry no range) from ever being treated as ambiguous. Lock-step with Node's scrapeDeepLink
/// targeting in getcomics.ts (node main beta.047).
fn select_pack_section(
    sections: Vec<(String, Vec<DeepLinkResult>)>,
    target: &DeepLinkTarget,
    enabled_order: &[String],
) -> SectionSelection {
    let mut packs: Vec<(String, Vec<DeepLinkResult>, (u32, u32))> = sections.into_iter()
        .filter_map(|(label, links)| {
            let range = parse_issue_range(&label)?;
            let enabled: Vec<DeepLinkResult> = links.into_iter().filter(|l| enabled_order.contains(&l.hoster)).collect();
            if enabled.is_empty() { return None; }
            Some((label, enabled, range))
        })
        .collect();
    if packs.len() < 2 { return SectionSelection::NotMultiPack; }

    log::info!("[GetComics] Multi-pack page detected ({} archive sections). Targeting issue #{}{}.",
        packs.len(), target.issue_num,
        target.year.as_deref().map(|y| format!(" ({})", y)).unwrap_or_default());

    let target_year: Option<i32> = target.year.as_deref().and_then(|y| y.parse().ok());
    packs.retain(|(label, _, (start, end))| {
        if target.issue_num < *start as f32 || target.issue_num > *end as f32 { return false; }
        // A section labeled with a year far from the requested issue's year is a different volume.
        if let (Some(ty), Some(ly)) = (target_year, find_label_year(label)) {
            if (ty - ly).abs() > 1 { return false; }
        }
        true
    });

    if packs.is_empty() {
        log::warn!("[GetComics] No archive section cleanly contains issue #{}. Flagging for manual review.", target.issue_num);
        return SectionSelection::Ambiguous;
    }

    // Prefer the narrowest range (most specific to the requested issue); the stable sort keeps document
    // order for ties.
    packs.sort_by_key(|(_, _, (start, end))| end - start);
    let (label, links, _) = packs.swap_remove(0);
    log::info!("[GetComics] Selected archive \"{}\" for issue #{}.", label, target.issue_num);
    SectionSelection::Section(links)
}

/// Scrapes an article for download links. Without a `target` — or on an ordinary single-download page —
/// this is the classic flat behavior: the ranked candidate list (one link per hoster, highest-priority
/// first). With a `target`, a multi-pack article page (>= 2 range-labeled archive sections, e.g. a
/// "Crossed Collection" listing several separate archives) is section-targeted to the archive whose
/// issue-range + year contain the requested issue; when no single archive cleanly matches, `Ambiguous`
/// is returned so the caller stalls for human review instead of grabbing an arbitrary archive.
pub async fn scrape_deep_link(
    db: &sqlx::AnyPool,
    limiter: &crate::rate_limiter::RateLimiter,
    article_url: &str,
    target: Option<&DeepLinkTarget>,
) -> anyhow::Result<DeepLinkOutcome> {
    limiter.enforce(crate::rate_limiter::GETCOMICS, 2500).await;

    let flare_url: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'flaresolverr_url'"#).fetch_optional(db).await?;
    let client = crate::browser_http_client();

    let html = match fetch_html(&client, db, article_url, flare_url.as_deref()).await {
        Ok(h) => h,
        Err(e) => {
            // Graceful empty list (parity with Node's catch-all) so the caller falls back to a manual
            // hold / Prowlarr instead of erroring.
            log::warn!("[GetComics] Failed to scrape deep link {}: {}", article_url, e);
            return Ok(DeepLinkOutcome::Links(Vec::new()));
        }
    };
    let (mut found_links, sections) = extract_article_links(&html);

    // Parse + legacy `getcomics` → `getcomics_direct`/`getcomics_main` migration. Only hosters that are
    // PRESENT and ENABLED in the priority list are eligible — a hoster toggled off, OR absent from the
    // list entirely, is never tried. An explicit empty array means "no preference", so fall back to the
    // default order.
    let prefs = hoster_prefs(db).await;
    let prefs = if prefs.is_empty() { default_hoster_prefs() } else { prefs };
    let enabled_order: Vec<String> = prefs.iter().filter(|p| p.enabled).map(|p| p.hoster.clone()).collect();

    // Large-download demotion (Kapowarr #77 parity, gc_avoid_large_downloads — default ON):
    // GetComics' own servers throttle/choke on big files, so when the page's LARGEST advertised
    // size crosses the threshold, both getcomics_* hosters move to the END of the ranking order —
    // third-party mirrors get tried first. Demote, never exclude: if the mirrors fail, the GC
    // servers remain the last-resort fallback exactly as before.
    const LARGE_DOWNLOAD_BYTES: i64 = 400 * 1024 * 1024;
    let avoid_large = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'gc_avoid_large_downloads'"#)
        .fetch_optional(db).await.ok().flatten().as_deref() != Some("false");
    let article_size = max_size_bytes(&html);
    let ranking_order: Vec<String> = if avoid_large && article_size.map(|s| s >= LARGE_DOWNLOAD_BYTES).unwrap_or(false) {
        log::info!(
            "[GetComics] Article advertises {} MB — demoting GetComics-hosted links behind third-party mirrors.",
            article_size.unwrap_or(0) / (1024 * 1024)
        );
        demote_getcomics_hosters(&enabled_order)
    } else {
        enabled_order.clone()
    };

    // Multi-pack section-targeting first — it must judge the page's sections before the flat sweep
    // collapses them into one pool.
    if let Some(t) = target {
        match select_pack_section(sections, t, &enabled_order) {
            SectionSelection::Ambiguous => return Ok(DeepLinkOutcome::Ambiguous),
            SectionSelection::Section(links) => {
                let candidates = rank_and_dedupe(links, &ranking_order);
                if let Some(top) = candidates.first() {
                    log::info!("[GetComics] Selected hoster: {} (+{} fallback(s)).", top.hoster, candidates.len() - 1);
                }
                return Ok(DeepLinkOutcome::Links(candidates));
            }
            SectionSelection::NotMultiPack => {}
        }
    }

    // --- FLAT BEHAVIOR (single page / no target) — unchanged from the original scraper. ---
    // A redirected mirror is named as such so the next obfuscation shows up in the log (#209).
    let available: Vec<String> = found_links.iter()
        .map(|l| if l.via_redirect { format!("{} (via GetComics redirect)", l.hoster) } else { l.hoster.clone() })
        .collect();
    log::info!("[GetComics] Found {} valid links. Available hosters: {}", found_links.len(), available.join(", "));
    log::debug!("[GetComics Debug] Enabled hoster priority: [{}]", enabled_order.join(", "));

    // Keep only links from an explicitly present+enabled hoster (drops both disabled and unlisted ones).
    found_links.retain(|l| enabled_order.contains(&l.hoster));
    if found_links.is_empty() { return Ok(DeepLinkOutcome::Links(Vec::new())); }

    // getcomics_main (the /dls/ main server) sits high by default because its direct download succeeds
    // for most issues; only the subset behind a live Cloudflare challenge falls through to the
    // download-time manual-hold.
    let candidates = rank_and_dedupe(found_links, &ranking_order);

    if let (Some(top), Some(pref)) = (candidates.first(), enabled_order.first()) {
        if &top.hoster != pref {
            log::warn!("[GetComics] Preferred hoster '{}' not available; top candidate '{}' (+{} fallback(s)).", pref, top.hoster, candidates.len() - 1);
        } else {
            log::info!("[GetComics] Selected hoster: {} (+{} fallback(s)).", top.hoster, candidates.len() - 1);
        }
    }
    Ok(DeepLinkOutcome::Links(candidates))
}

#[cfg(test)]
mod tests {
    // ==== Solver hardening (2026-07-26, field incident): a wedged FlareSolverr turned every
    // gated link into a 315s-per-attempt grind. The breaker pauses solve attempts after
    // consecutive transport failures; the negative cache stops re-solving a challenge the
    // solver just definitively failed; both are pure state machines tested with synthetic
    // Instants so no clock or network is involved.

    #[test]
    fn solver_breaker_opens_at_threshold_and_half_opens_after_cooldown() {
        use std::time::{Duration, Instant};
        let mut h = super::SolverHealth::default();
        let t0 = Instant::now();
        assert!(!h.record_transport_failure(t0), "first failure must not open the breaker");
        assert!(h.skip_reason("getcomics.org", t0).is_none());
        assert!(h.record_transport_failure(t0), "failure #{} opens the breaker exactly once", super::SOLVER_BREAKER_THRESHOLD);
        assert!(!h.record_transport_failure(t0), "already-open breaker must not re-report the transition");
        let reason = h.skip_reason("getcomics.org", t0 + Duration::from_secs(1));
        assert!(reason.is_some(), "solves are skipped while the breaker is open");
        assert!(reason.unwrap().contains("circuit"), "reason names the breaker");
        // Cooldown elapsed → half-open: attempts flow again.
        assert!(h.skip_reason("getcomics.org", t0 + super::SOLVER_BREAKER_COOLDOWN + Duration::from_secs(1)).is_none());
        // A healthy response closes an open breaker exactly once (the caller clears the flag on that transition).
        let mut h2 = super::SolverHealth::default();
        h2.record_transport_failure(t0);
        h2.record_transport_failure(t0);
        assert!(h2.record_healthy_transport(), "closing transition reported");
        assert!(!h2.record_healthy_transport(), "no transition when already closed");
        assert!(h2.skip_reason("getcomics.org", t0 + Duration::from_secs(1)).is_none());
    }

    #[test]
    fn solver_negative_cache_blocks_only_that_host_until_ttl() {
        use std::time::{Duration, Instant};
        let mut h = super::SolverHealth::default();
        let t0 = Instant::now();
        h.mark_unsolvable("getcomics.org", t0);
        let reason = h.skip_reason("getcomics.org", t0 + Duration::from_secs(5));
        assert!(reason.is_some(), "the failed host is skipped");
        assert!(reason.unwrap().contains("failed to solve"), "reason names the unsolved challenge");
        assert!(h.skip_reason("comicvine.gamespot.com", t0 + Duration::from_secs(5)).is_none(), "other hosts are unaffected");
        assert!(h.skip_reason("getcomics.org", t0 + super::SOLVER_NEGATIVE_TTL + Duration::from_secs(1)).is_none(), "expires after the TTL");
    }

    #[test]
    fn challenge_timeout_response_is_recognized_from_the_fs_error_shape() {
        // The exact shape FlareSolverr returns with its 500 after burning the whole budget.
        let timeout = serde_json::json!({
            "status": "error",
            "message": "Error: Error solving the challenge. Timeout after 300.0 seconds.",
            "startTimestamp": 1, "endTimestamp": 2, "version": "3.4.1"
        });
        assert!(super::is_challenge_timeout_response(&timeout));
        let ok = serde_json::json!({ "status": "ok", "message": "Challenge solved!", "solution": { "cookies": [] } });
        assert!(!super::is_challenge_timeout_response(&ok));
        let other_error = serde_json::json!({ "status": "error", "message": "Error: invalid URL" });
        assert!(!super::is_challenge_timeout_response(&other_error));
    }

    #[test]
    fn derive_solver_config_units_cover_all_three_backends() {
        // Trawl is FlareSolverr-compatible: /v1, maxTimeout in MILLISECONDS, sessionless is fine
        // (it manages its own session cache internally).
        let trawl = super::derive_solver_config(Some("Trawl".into()), Some("120".into()));
        assert_eq!(trawl.kind, "trawl");
        assert_eq!(trawl.payload_timeout, 120_000, "trawl takes milliseconds like FlareSolverr");
        assert_eq!(trawl.http_timeout_ms, 120_000 + 15_000);
        let byparr = super::derive_solver_config(Some("byparr".into()), Some("120".into()));
        assert_eq!(byparr.payload_timeout, 120, "byparr takes seconds");
        let junk = super::derive_solver_config(Some("selenium".into()), None);
        assert_eq!(junk.kind, "flaresolverr", "unknown backends fall back to the default");
        assert_eq!(junk.payload_timeout, 300_000);
        let clamped = super::derive_solver_config(None, Some("5".into()));
        assert_eq!(clamped.payload_timeout, 30_000, "budget clamps to the 30s floor");
    }

    use super::*;

    // ==== Size parsing (Kapowarr-parity: the "Size : X" text on teasers/sections) ====

    #[test]
    fn parse_size_bytes_reads_getcomics_size_strings() {
        assert_eq!(parse_size_bytes("Size : 350 MB"), Some(350 * 1024 * 1024));
        assert_eq!(parse_size_bytes("size: 1.2 GB"), Some((1.2f64 * 1024.0 * 1024.0 * 1024.0) as i64));
        assert_eq!(parse_size_bytes("Size : 900 kb"), Some(900 * 1024));
        assert_eq!(parse_size_bytes("Size : 1.5 GiB"), Some((1.5f64 * 1024.0 * 1024.0 * 1024.0) as i64));
        assert_eq!(parse_size_bytes("Size : 1,024 MB"), Some(1024 * 1024 * 1024));
        // Teaser text around it doesn't confuse the parser.
        assert_eq!(
            parse_size_bytes("Language : English | Year : 2024 | Size : 62 MB | Format: CBR"),
            Some(62 * 1024 * 1024)
        );
        // No size / not a size → None (result carries 0, UI renders '-', demotion never triggers).
        assert_eq!(parse_size_bytes("Wolverine #3 (2024)"), None);
        assert_eq!(parse_size_bytes("Size : unknown"), None);
    }

    #[test]
    fn max_size_bytes_takes_the_largest_section() {
        // Multi-part post: demotion keys on the biggest advertised archive.
        let article = "Vol. 1 Size : 250 MB ... Vol. 2 Size : 1.1 GB ... Vol. 3 Size : 800 MB";
        assert_eq!(max_size_bytes(article), Some((1.1f64 * 1024.0 * 1024.0 * 1024.0) as i64));
        assert_eq!(max_size_bytes("no sizes here"), None);
    }

    // ==== Large-download hoster demotion (gc_avoid_large_downloads) ====

    #[test]
    fn demote_getcomics_hosters_moves_gc_to_the_end_keeping_relative_order() {
        let order: Vec<String> = ["getcomics_direct", "getcomics_main", "mediafire", "mega", "pixeldrain"]
            .iter().map(|s| s.to_string()).collect();
        let demoted = demote_getcomics_hosters(&order);
        assert_eq!(demoted, vec!["mediafire", "mega", "pixeldrain", "getcomics_direct", "getcomics_main"]);

        // Ranking a link set with the demoted order puts the mirror first, GC as fallback.
        let links = vec![
            DeepLinkResult { url: "https://getcomics.org/dls/x".into(), hoster: "getcomics_main".into(), via_redirect: false },
            DeepLinkResult { url: "https://comicfiles.ru/y".into(), hoster: "getcomics_direct".into(), via_redirect: false },
            DeepLinkResult { url: "https://mediafire.com/z".into(), hoster: "mediafire".into(), via_redirect: false },
        ];
        let ranked = rank_and_dedupe(links, &demoted);
        assert_eq!(ranked[0].hoster, "mediafire");
        assert_eq!(ranked[1].hoster, "getcomics_direct");
        // GC-only pages still work — demotion never excludes.
        let gc_only = vec![DeepLinkResult { url: "https://getcomics.org/dls/x".into(), hoster: "getcomics_main".into(), via_redirect: false }];
        assert_eq!(rank_and_dedupe(gc_only, &demoted).len(), 1);
    }

    #[test]
    fn search_page_url_keeps_todays_two_forms() {
        // Pinned on purpose: a switch to `?s=…&paged=N` must be a deliberate change, made on a live check.
        assert_eq!(search_page_url("batman 12", 1), "https://getcomics.org/?s=batman%2012");
        assert_eq!(search_page_url("batman 12", 2), "https://getcomics.org/page/2/?s=batman%2012");
        assert_eq!(search_page_url("x-men & co", 3), "https://getcomics.org/page/3/?s=x-men%20%26%20co");
    }

    #[test]
    fn a_page_that_repeats_the_one_before_it_ends_the_paging() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<String>>();
        assert!(page_repeats_previous(&s(&["/a", "/b"]), &s(&["/a", "/b"])));
        // Two empty pages are no repeat: an empty page ends the paging on its own.
        assert!(!page_repeats_previous(&s(&[]), &s(&[])));
        assert!(!page_repeats_previous(&s(&[]), &s(&["/a"])));
        assert!(!page_repeats_previous(&s(&["/a", "/b"]), &s(&["/c", "/d"])));
        assert!(!page_repeats_previous(&s(&["/a", "/b"]), &s(&["/b", "/c"])));
        assert!(!page_repeats_previous(&s(&["/a", "/b"]), &s(&["/b", "/a"])));
    }

    #[test]
    fn parse_issue_range_detects_batches_but_not_years() {
        // Multi-issue / multi-volume ranges (the batch signal).
        assert_eq!(parse_issue_range("Crossed #0 - 9"), Some((0, 9)));
        assert_eq!(parse_issue_range("Saga Vol. 1 – 4 (2019)"), Some((1, 4)));
        assert_eq!(parse_issue_range("Hellboy 1 to 12"), Some((1, 12)));
        // A both-ends-years span is a date range, not an issue range.
        assert_eq!(parse_issue_range("The Boys (2008-2010)"), None);
        // A single issue has no range.
        assert_eq!(parse_issue_range("Wolverine #3 (2024)"), None);
        // Descending / equal is not a range.
        assert_eq!(parse_issue_range("Foo 9 - 3"), None);
    }

    // A synthetic multi-pack article: three archive sections, each a heading naming an issue range
    // followed by its download button (the shape of e.g. a "Crossed Collection" post).
    const MULTI_PACK_HTML: &str = r#"<html><body><div class="post-contents">
        <h2>Crossed Collection</h2>
        <p>All the Crossed volumes in one post.</p>
        <h3>Crossed Vol. 1 #0 – 9 (2010)</h3>
        <p><a class="aio-button" href="https://comicfiles.ru/crossed-v1.zip">Download Now</a></p>
        <h3>Crossed Vol. 2 #10 – 30 (2012)</h3>
        <p><a class="aio-button" href="https://comicfiles.ru/crossed-v2.zip">Download Now</a></p>
        <h3>Crossed +100 #1 – 18 (2014)</h3>
        <p><a class="aio-button" href="https://comicfiles.ru/crossed-100.zip">Download Now</a></p>
    </div></body></html>"#;

    #[test]
    fn extract_article_links_groups_buttons_under_their_headings() {
        let (flat, sections) = extract_article_links(MULTI_PACK_HTML);
        assert_eq!(flat.len(), 3, "flat sweep finds every download button");
        // The intro heading carries no links, so exactly the three archive sections survive.
        assert_eq!(sections.len(), 3);
        assert_eq!(sections[0].0, "Crossed Vol. 1 #0 – 9 (2010)");
        assert!(sections[0].1[0].url.contains("crossed-v1"));
        assert_eq!(sections[2].0, "Crossed +100 #1 – 18 (2014)");
        assert!(sections[2].1[0].url.contains("crossed-100"));
    }

    #[test]
    fn section_targeting_picks_the_archive_containing_the_issue() {
        let enabled = vec!["getcomics_direct".to_string()];
        // Issue #22 is only in Vol. 2's range (10–30).
        let (_, sections) = extract_article_links(MULTI_PACK_HTML);
        let t = DeepLinkTarget { issue_num: 22.0, year: None };
        match select_pack_section(sections, &t, &enabled) {
            SectionSelection::Section(links) => assert!(links[0].url.contains("crossed-v2")),
            _ => panic!("expected the Vol. 2 section"),
        }
    }

    #[test]
    fn section_targeting_prefers_the_narrowest_matching_range() {
        let enabled = vec!["getcomics_direct".to_string()];
        // Issue #15 is inside BOTH Vol. 2 (10–30, width 20) and +100 (1–18, width 17); the
        // narrowest (most specific) range wins.
        let (_, sections) = extract_article_links(MULTI_PACK_HTML);
        let t = DeepLinkTarget { issue_num: 15.0, year: None };
        match select_pack_section(sections, &t, &enabled) {
            SectionSelection::Section(links) => assert!(links[0].url.contains("crossed-100")),
            _ => panic!("expected the +100 section"),
        }
    }

    #[test]
    fn section_targeting_flags_ambiguity_when_no_archive_cleanly_matches() {
        let enabled = vec!["getcomics_direct".to_string()];

        // Issue #50 is outside every section's range → no clean match → ambiguous, never an arbitrary grab.
        let (_, sections) = extract_article_links(MULTI_PACK_HTML);
        let t = DeepLinkTarget { issue_num: 50.0, year: None };
        assert!(matches!(select_pack_section(sections, &t, &enabled), SectionSelection::Ambiguous));

        // Issue #5 (2016): Vol. 1 (2010) and +100 (2014) both contain #5 by range but fail the ±1 year
        // window; Vol. 2 doesn't contain #5 at all → ambiguous rather than a wrong-volume grab.
        let (_, sections) = extract_article_links(MULTI_PACK_HTML);
        let t = DeepLinkTarget { issue_num: 5.0, year: Some("2016".to_string()) };
        assert!(matches!(select_pack_section(sections, &t, &enabled), SectionSelection::Ambiguous));
    }

    #[test]
    fn section_targeting_never_diverts_ordinary_pages() {
        let enabled = vec!["getcomics_direct".to_string()];
        let t = DeepLinkTarget { issue_num: 3.0, year: None };

        // A single-download page (one range-labeled section) is NOT a multi-pack — flat behavior.
        let single = r#"<html><body><article>
            <h3>Wolverine #1 – 10 (2024)</h3>
            <a class="aio-button" href="https://comicfiles.ru/wolverine.zip">Download Now</a>
        </article></body></html>"#;
        let (_, sections) = extract_article_links(single);
        assert!(matches!(select_pack_section(sections, &t, &enabled), SectionSelection::NotMultiPack));

        // Sections whose hosters are all disabled don't count toward the multi-pack signature either.
        let (_, sections) = extract_article_links(MULTI_PACK_HTML);
        let none_enabled = vec!["mediafire".to_string()];
        assert!(matches!(select_pack_section(sections, &t, &none_enabled), SectionSelection::NotMultiPack));
    }

    // The modal pads issue numbers ("003") but GetComics titles them "#3" — the fan-out must also
    // search the de-padded form so the real post matches, while keeping the padded form for "#003" posts.
    #[test]
    fn interactive_variants_depad_issue_but_keep_year() {
        let v = interactive_query_variants(&["Wolverine 003 2024".to_string()]);
        assert!(v.contains(&"Wolverine 003 2024".to_string()), "padded form kept: {:?}", v);
        assert!(v.contains(&"Wolverine 3 2024".to_string()), "de-padded form added: {:?}", v);
        assert!(v.contains(&"Wolverine 003".to_string()), "year-stripped form: {:?}", v);
        assert!(v.contains(&"Wolverine".to_string()), "name-only broad form: {:?}", v);
        // "Wolverine 3 2024" being present already proves 003→3 de-padded while the 2024 year stays intact.
    }

    #[test]
    fn interactive_variants_fold_slash_titles() {
        // Discussion #177: "Hack/Slash" never matched — GetComics/CV searches choke on the slash.
        // The symbol-cleaned variant must fold '/' to a space like it already does for ':', '-', '&'.
        let v = interactive_query_variants(&["Hack/Slash 003".to_string()]);
        assert!(v.contains(&"Hack Slash 003".to_string()), "slash folded: {:?}", v);
        assert!(v.contains(&"Hack Slash 3".to_string()), "slash folded + de-padded: {:?}", v);
    }

    // Builds the Cookie header + UA the engine replays to get past Cloudflare on a getcomics.org/dls/ download.
    #[test]
    fn parses_flaresolverr_clearance_cookies_and_ua() {
        let data = serde_json::json!({
            "solution": {
                "userAgent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/120",
                "cookies": [
                    { "name": "cf_clearance", "value": "abc123" },
                    { "name": "__cf_bm", "value": "xyz789" }
                ]
            }
        });
        let c = parse_flaresolverr_clearance(&data).unwrap();
        assert_eq!(c.cookie, "cf_clearance=abc123; __cf_bm=xyz789");
        assert_eq!(c.user_agent, "Mozilla/5.0 (X11; Linux x86_64) Chrome/120");
        // No solution.url in the payload -> None, caller keeps the original request URL.
        assert!(c.solved_url.is_none());
        // No cookies (or no solution) -> None, so the caller falls back to a direct fetch.
        assert!(parse_flaresolverr_clearance(&serde_json::json!({ "solution": { "cookies": [] } })).is_none());
        assert!(parse_flaresolverr_clearance(&serde_json::json!({ "status": "error" })).is_none());
    }

    // Kapowarr-parity (worklist item 2): the solver's LANDED URL — where its browser ended up after
    // clearing the challenge and following redirects — is the URL the byte pump should fetch, because
    // the original /dls/ hop may have been consumed by the solve itself.
    #[test]
    fn parses_flaresolverr_clearance_solved_url_and_status() {
        let data = serde_json::json!({
            "solution": {
                "url": "https://cdn.example.net/file/signed-abc.cbz",
                "status": 200,
                "userAgent": "Mozilla/5.0 Chrome/120",
                "cookies": [ { "name": "cf_clearance", "value": "abc" } ]
            }
        });
        let c = parse_flaresolverr_clearance(&data).unwrap();
        assert_eq!(c.solved_url.as_deref(), Some("https://cdn.example.net/file/signed-abc.cbz"));
        assert_eq!(c.solved_status, Some(200));
        // An empty url string is treated as absent, not as a navigable target.
        let empty = serde_json::json!({
            "solution": { "url": "", "userAgent": "ua", "cookies": [ { "name": "a", "value": "b" } ] }
        });
        assert!(parse_flaresolverr_clearance(&empty).unwrap().solved_url.is_none());
    }

    // Pure URL→hoster classifier gating the entire DDL routing.
    #[test]
    fn hoster_classification_from_urls() {
        // A main-server button with an unclassifiable URL is GetComics' Cloudflare-gated path.
        assert_eq!(get_hoster_from_url("https://anything.example/x", true), "getcomics_main");
        // getcomics.org/dls/ "main server" links are gated, regardless of the button flag.
        assert_eq!(get_hoster_from_url("https://getcomics.org/dls/12345/", true), "getcomics_main");
        assert_eq!(get_hoster_from_url("https://getcomics.org/dls/12345/", false), "getcomics_main");
        // The comicfiles CDN is the fast, non-gated direct download — even on a main-server button.
        assert_eq!(get_hoster_from_url("https://comicfiles.ru/file.cbz", false), "getcomics_direct");
        assert_eq!(get_hoster_from_url("https://comicfiles.ru/file.cbz", true), "getcomics_direct");
        assert_eq!(get_hoster_from_url("https://www.mediafire.com/file/abc", false), "mediafire");
        assert_eq!(get_hoster_from_url("https://mega.nz/file/xyz", false), "mega");
        assert_eq!(get_hoster_from_url("https://mega.co.nz/#!old", false), "mega");
        assert_eq!(get_hoster_from_url("https://pixeldrain.com/u/abc", false), "pixeldrain");
        assert_eq!(get_hoster_from_url("https://terabox.com/s/abc", false), "terabox");
        assert_eq!(get_hoster_from_url("https://www.teraboxapp.com/s/abc", false), "terabox");
        assert_eq!(get_hoster_from_url("https://rootz.example/abc", false), "rootz");
        assert_eq!(get_hoster_from_url("https://vikingfile.com/f/abc", false), "vikingfile");
        // zippyshare (defunct) and userscloud (no resolver) are no longer classified.
        assert_eq!(get_hoster_from_url("https://www.zippyshare.com/v/abc", false), "unknown");
        assert_eq!(get_hoster_from_url("https://userscloud.com/abc", false), "unknown");
        assert_eq!(get_hoster_from_url("https://random-host.io/file", false), "unknown");
    }

    // ==== #209 (anacronismo): GetComics routes some mirror buttons (PixelDrain, on his Wolverine #28
    // page) through its own getcomics.org/dls/ redirect. Classifying by URL alone filed that button
    // as a second `getcomics_main`, and the one-per-hoster dedupe dropped it — "Preferred hoster
    // 'pixeldrain' not available" while the page plainly listed it. For a redirect link the button's
    // LABEL names the hoster; the URL still wins whenever it names its host.

    const REDIRECTED_MIRRORS_HTML: &str = r#"
        <article><div class="post-contents">
          <p>Language : English | Year : 2026 | Size : 41.2 MB</p>
          <a class="aio-button" href="https://getcomics.org/dls/AAAA" title="Main Server">MAIN SERVER</a>
          <a class="aio-button" href="https://getcomics.org/dls/BBBB" title="PixelDrain">PIXELDRAIN</a>
          <a class="aio-button" href="https://1024terabox.com/s/xyz">TERABOX</a>
          <a class="aio-button" href="https://vikingfile.com/f/abc">VIKINGFILE</a>
        </div></article>"#;

    #[test]
    fn a_mirror_label_on_a_getcomics_redirect_names_the_hoster() {
        let (flat, _) = extract_article_links(REDIRECTED_MIRRORS_HTML);
        let seen: Vec<(&str, &str, bool)> = flat.iter().map(|l| (l.hoster.as_str(), l.url.as_str(), l.via_redirect)).collect();
        assert_eq!(seen, vec![
            ("getcomics_main", "https://getcomics.org/dls/AAAA", false),
            ("pixeldrain", "https://getcomics.org/dls/BBBB", true),   // the button said PixelDrain; the link is GC's redirect
            ("terabox", "https://1024terabox.com/s/xyz", false),
            ("vikingfile", "https://vikingfile.com/f/abc", false),
        ]);
    }

    #[test]
    fn a_url_that_names_its_host_beats_a_misleading_label() {
        let html = r#"<div class="post-contents"><a class="aio-button" href="https://pixeldrain.com/u/abc">MEGA</a></div>"#;
        let (flat, _) = extract_article_links(html);
        assert_eq!(flat.len(), 1);
        assert_eq!(flat[0].hoster, "pixeldrain");
        assert!(!flat[0].via_redirect);
    }

    #[test]
    fn hoster_from_label_vocabulary() {
        assert_eq!(hoster_from_label("PIXELDRAIN"), Some("pixeldrain"));
        assert_eq!(hoster_from_label("Pixel Drain Link"), Some("pixeldrain"));
        assert_eq!(hoster_from_label("MEGA"), Some("mega"));
        assert_eq!(hoster_from_label("Mega Link"), Some("mega"));
        assert_eq!(hoster_from_label("MEDIAFIRE"), Some("mediafire"));
        assert_eq!(hoster_from_label("TERABOX"), Some("terabox"));
        assert_eq!(hoster_from_label("VikingFile"), Some("vikingfile"));
        assert_eq!(hoster_from_label("Viking File"), Some("vikingfile"));
        assert_eq!(hoster_from_label("ROOTZ"), Some("rootz"));
        // GetComics' own buttons and anything unknown never become a mirror.
        assert_eq!(hoster_from_label("MAIN SERVER"), None);
        assert_eq!(hoster_from_label("DOWNLOAD NOW"), None);
        assert_eq!(hoster_from_label("Mirror Server"), None);
        assert_eq!(hoster_from_label("Omega Men Vol. 1"), None); // "mega" only as a word
        assert_eq!(hoster_from_label(""), None);
    }

    #[test]
    fn rank_and_dedupe_keeps_a_redirected_mirror_beside_the_main_server() {
        let links = vec![
            DeepLinkResult { url: "https://getcomics.org/dls/AAAA".into(), hoster: "getcomics_main".into(), via_redirect: false },
            DeepLinkResult { url: "https://getcomics.org/dls/BBBB".into(), hoster: "pixeldrain".into(), via_redirect: true },
            DeepLinkResult { url: "https://1024terabox.com/s/xyz".into(), hoster: "terabox".into(), via_redirect: false },
        ];
        let order: Vec<String> = ["pixeldrain", "getcomics_main", "terabox"].iter().map(|s| s.to_string()).collect();
        let ranked = rank_and_dedupe(links, &order);
        assert_eq!(ranked.iter().map(|l| l.hoster.as_str()).collect::<Vec<_>>(), vec!["pixeldrain", "getcomics_main", "terabox"]);
        assert_eq!(ranked[0].url, "https://getcomics.org/dls/BBBB", "the preferred hoster's link is the redirect, resolved at download time");
        assert!(ranked[0].via_redirect);
    }

    #[test]
    fn landed_hoster_url_decides_when_the_redirect_left_getcomics() {
        let orig = "https://getcomics.org/dls/BBBB";
        assert_eq!(landed_hoster_url(orig, "https://pixeldrain.com/u/abc").as_deref(), Some("https://pixeldrain.com/u/abc"));
        assert_eq!(landed_hoster_url(orig, "https://www.mediafire.com/file/x/y.cbz/file").as_deref(), Some("https://www.mediafire.com/file/x/y.cbz/file"));
        // Still on GetComics (the redirect itself, a challenge page, or a query-string variant) → not resolved.
        assert_eq!(landed_hoster_url(orig, orig), None);
        assert_eq!(landed_hoster_url(orig, "https://getcomics.org/?__cf_chl=1"), None);
        assert_eq!(landed_hoster_url(orig, "https://www.getcomics.org/dls/BBBB"), None);
        // Not a fetchable web URL.
        assert_eq!(landed_hoster_url(orig, "ftp://pixeldrain.com/u/abc"), None);
        assert_eq!(landed_hoster_url(orig, "not a url"), None);
    }

    // Legacy single `getcomics` entry splits into direct (in place) + gated main (appended last).
    #[test]
    fn migrates_legacy_getcomics_to_split() {
        let mut prefs = vec![
            HosterPref { hoster: "getcomics".into(), enabled: true },
            HosterPref { hoster: "mediafire".into(), enabled: false },
        ];
        migrate_legacy_getcomics(&mut prefs);
        // getcomics_direct keeps the slot; getcomics_main is inserted right after it (both high-priority).
        assert_eq!(prefs[0].hoster, "getcomics_direct");
        assert!(prefs[0].enabled);
        assert_eq!(prefs[1].hoster, "getcomics_main");
        assert!(prefs[1].enabled);
        assert_eq!(prefs[2].hoster, "mediafire");
        // Idempotent: a second pass changes nothing.
        let before: Vec<_> = prefs.iter().map(|p| (p.hoster.clone(), p.enabled)).collect();
        migrate_legacy_getcomics(&mut prefs);
        let after: Vec<_> = prefs.iter().map(|p| (p.hoster.clone(), p.enabled)).collect();
        assert_eq!(before, after);
    }

    // The migration preserves the legacy entry's enabled flag on BOTH split keys.
    #[test]
    fn migrate_preserves_disabled_getcomics() {
        let mut prefs = vec![HosterPref { hoster: "getcomics".into(), enabled: false }];
        migrate_legacy_getcomics(&mut prefs);
        assert_eq!(prefs[0].hoster, "getcomics_direct");
        assert!(!prefs[0].enabled);
        assert_eq!(prefs[1].hoster, "getcomics_main");
        assert!(!prefs[1].enabled);
    }

    // A config already on the split scheme is left untouched (no duplicate keys, order preserved).
    #[test]
    fn migrate_leaves_split_scheme_untouched() {
        let mut prefs = vec![
            HosterPref { hoster: "getcomics_direct".into(), enabled: true },
            HosterPref { hoster: "mega".into(), enabled: true },
            HosterPref { hoster: "getcomics_main".into(), enabled: false },
        ];
        let before: Vec<_> = prefs.iter().map(|p| (p.hoster.clone(), p.enabled)).collect();
        migrate_legacy_getcomics(&mut prefs);
        let after: Vec<_> = prefs.iter().map(|p| (p.hoster.clone(), p.enabled)).collect();
        assert_eq!(before, after);
    }
}

#[cfg(test)]
mod post_filter_tests {
    // ==== The per-post relevance rules (PostFilter), and acronyms on both sides of them. A request
    // for "TMNT: The Last Ronin #1" searched GetComics with the expanded "teenage mutant ninja turtles"
    // query and found "Teenage Mutant Ninja Turtles - The Last Ronin #1" - then the off-series guard,
    // built from the request's own words ("tmnt last ronin 1"), counted teenage/mutant/ninja/turtles
    // as foreign series words and threw the right post away.
    use super::*;

    fn tmnt() -> HashMap<String, String> {
        HashMap::from([("tmnt".to_string(), "teenage mutant ninja turtles".to_string())])
    }

    /// An automated (strict) filter for `name`, judging `title` under the query `query`.
    fn relevant(name: &str, query: &str, title: &str, acronyms: &HashMap<String, String>) -> bool {
        let filter = PostFilter::new(name, false, false, false, Some("2020"), acronyms);
        let words = filter.query_words(query);
        filter.is_relevant(title, &words, Some("2020"))
    }

    // Characterization: the guards the loop always ran, unchanged by the move into PostFilter.
    #[test]
    fn keeps_the_requested_series_and_rejects_a_sibling_one() {
        let none = HashMap::new();
        assert!(relevant("Wolverine #1", "Wolverine 1", "Wolverine #1 (2020)", &none));
        assert!(!relevant("Wolverine #1", "Wolverine 1", "Savage Wolverine #1 (2020)", &none), "off-series guard");
        assert!(!relevant("Wolverine #1", "Wolverine 1", "Wolverine #2 (2020)", &none), "issue-number guard");
        assert!(!relevant("Wolverine #1", "Wolverine 1", "Wolverine #1 (2014)", &none), "year guard");
    }

    #[test]
    fn an_acronym_request_accepts_the_post_that_spells_the_name_out() {
        let title = "Teenage Mutant Ninja Turtles - The Last Ronin #1 (2020)";
        assert!(relevant("TMNT: The Last Ronin #1", "teenage mutant ninja turtles The Last Ronin 1", title, &tmnt()));
        assert!(relevant("TMNT: The Last Ronin #1", "TMNT The Last Ronin 1", title, &tmnt()));
    }

    #[test]
    fn a_spelled_out_request_accepts_the_post_that_uses_the_acronym() {
        assert!(relevant(
            "Teenage Mutant Ninja Turtles: The Last Ronin #1",
            "Teenage Mutant Ninja Turtles The Last Ronin 1",
            "TMNT: The Last Ronin #1 (2020)",
            &tmnt(),
        ));
    }

    #[test]
    fn the_acronym_never_lets_a_sibling_series_through() {
        // Same acronym, different series: still foreign words after expansion on both sides.
        assert!(!relevant("TMNT: The Last Ronin #1", "TMNT The Last Ronin 1", "TMNT: Saturday Morning Adventures #1 (2020)", &tmnt()));
        assert!(!relevant(
            "TMNT: The Last Ronin #1",
            "teenage mutant ninja turtles The Last Ronin 1",
            "Teenage Mutant Ninja Turtles #1 (2020)",
            &tmnt(),
        ), "the main series lacks the subtitle words");
    }

    #[test]
    fn an_acronym_request_without_an_issue_number_enforces_the_spelled_out_words() {
        let title = "Teenage Mutant Ninja Turtles - The Last Ronin (2020)";
        assert!(relevant("TMNT: The Last Ronin", "teenage mutant ninja turtles The Last Ronin", title, &tmnt()));
    }

    #[test]
    fn packs_match_across_the_acronym_both_ways() {
        let filter = PostFilter::new("TMNT: The Last Ronin #1", false, false, true, Some("2020"), &tmnt());
        let words = filter.query_words("TMNT The Last Ronin 1");
        assert!(filter.is_relevant("Teenage Mutant Ninja Turtles - The Last Ronin #1-5 (2020)", &words, Some("2020")));

        let filter = PostFilter::new("Teenage Mutant Ninja Turtles: The Last Ronin #1", false, false, true, Some("2020"), &tmnt());
        let words = filter.query_words("Teenage Mutant Ninja Turtles The Last Ronin 1");
        assert!(filter.is_relevant("TMNT - The Last Ronin #1-5 (2020)", &words, Some("2020")));
    }

    #[test]
    fn without_the_acronym_table_nothing_is_expanded() {
        let title = "Teenage Mutant Ninja Turtles - The Last Ronin #1 (2020)";
        assert!(!relevant("TMNT: The Last Ronin #1", "TMNT The Last Ronin 1", title, &HashMap::new()));
    }

    // ==== #287 (Tobechukwu-Njoku): resolving a /dls/ redirect gave up at the first 429, so when many
    // requests started together every hoster behind the redirect failed at once. It now backs off the
    // way the page fetch does: Retry-After honoured (at most 90 s), twice, then a "rate limited" error.

    #[test]
    fn a_429_waits_its_retry_after_else_5s_doubling_and_never_past_90s() {
        assert_eq!(super::wait_after_429(Some("3"), 0), Some(3));
        assert_eq!(super::wait_after_429(Some(" 90 "), 1), Some(90));
        assert_eq!(super::wait_after_429(Some("91"), 0), None);
        assert_eq!(super::wait_after_429(None, 0), Some(5));
        assert_eq!(super::wait_after_429(None, 1), Some(10));
        // A Retry-After given as an HTTP date isn't read; the doubling stands in.
        assert_eq!(super::wait_after_429(Some("Wed, 21 Oct 2026 07:28:00 GMT"), 0), Some(5));
    }

    /// A raw HTTP server: each connection gets the next canned response, then closes. Counts them.
    async fn canned_server(responses: Vec<&'static str>) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = hits.clone();
        tokio::spawn(async move {
            for resp in responses {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut head = Vec::new();
                let mut buf = [0u8; 1024];
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    match sock.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => head.extend_from_slice(&buf[..n]),
                    }
                }
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        (format!("http://{}", addr), hits)
    }

    async fn scratch_db() -> crate::db::Db {
        let dir = std::env::temp_dir().join(format!("omnibus_gc287_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("gc.db");
        std::fs::File::create(&file).unwrap();
        crate::db::Db::connect(&format!("file:{}", file.to_string_lossy().replace('\\', "/")), 2).await.unwrap()
    }

    const TOO_MANY_1S: &str = "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    const TOO_MANY_600S: &str = "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 600\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    const TO_MIRROR: &str = "HTTP/1.1 302 Found\r\nLocation: /mirror/file\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    const MIRROR_PAGE: &str = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";

    #[tokio::test]
    async fn a_redirect_answered_429_waits_out_its_retry_after_then_resolves() {
        let (base, hits) = canned_server(vec![TOO_MANY_1S, TO_MIRROR, MIRROR_PAGE]).await;
        let db = scratch_db().await;
        let started = std::time::Instant::now();

        let landed = super::resolve_redirect(&db.pool, &format!("{base}/dls/x")).await.unwrap();

        assert_eq!(landed, Some(format!("{base}/mirror/file")));
        assert!(started.elapsed() >= std::time::Duration::from_secs(1), "waited out Retry-After: {:?}", started.elapsed());
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn a_redirect_still_rate_limited_after_two_waits_is_a_rate_limit_error() {
        let (base, hits) = canned_server(vec![TOO_MANY_1S, TOO_MANY_1S, TOO_MANY_1S]).await;
        let db = scratch_db().await;

        sqlx::query(r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#).execute(&db.pool).await.unwrap();

        let err = super::resolve_redirect(&db.pool, &format!("{base}/dls/x")).await.unwrap_err().to_string();

        assert!(err.contains("rate limited"), "{err}");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 3);
        // beta.035: the backoff gave up, so GetComics is paused.
        let pause = crate::service_pause::tests::stored_getcomics_pause(&db.pool).await.expect("GetComics paused");
        assert_eq!(pause.reason, "rate_limited");
    }

    #[tokio::test]
    async fn the_page_fetch_keeps_its_backoff_through_the_shared_helper() {
        const PAGE: &str = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 17\r\nConnection: close\r\n\r\n<html>page</html>";
        let (base, hits) = canned_server(vec![TOO_MANY_1S, PAGE]).await;
        let db = scratch_db().await;

        sqlx::query(r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#).execute(&db.pool).await.unwrap();

        let html = super::fetch_html(&reqwest::Client::new(), &db.pool, &format!("{base}/search"), None).await.unwrap();

        assert_eq!(html, "<html>page</html>");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        // beta.035: a 429 the backoff absorbed pauses nothing.
        assert!(crate::service_pause::tests::stored_getcomics_pause(&db.pool).await.is_none());
    }

    #[tokio::test]
    async fn a_redirect_asked_to_wait_past_90s_gives_up_at_once() {
        let (base, hits) = canned_server(vec![TOO_MANY_600S, MIRROR_PAGE]).await;
        let db = scratch_db().await;
        let started = std::time::Instant::now();

        let err = super::resolve_redirect(&db.pool, &format!("{base}/dls/x")).await.unwrap_err().to_string();

        assert!(err.contains("rate limited"), "{err}");
        assert!(started.elapsed() < std::time::Duration::from_secs(5), "no wait: {:?}", started.elapsed());
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    // ==== beta.033: the site's Cloudflare clearance, kept per site and shared by search pages and the
    // redirect resolver (clearance.rs).

    #[test]
    fn the_solver_says_whether_cf_clearance_came_back_and_when_it_expires() {
        // FlareSolverr: `expiry`.
        let flare = serde_json::json!({ "solution": { "userAgent": "UA", "cookies": [
            { "name": "__cf_bm", "value": "b", "expiry": 1.0 },
            { "name": "cf_clearance", "value": "c", "expiry": 1_900_000_000.5 },
        ]}});
        let c = super::parse_flaresolverr_clearance(&flare).unwrap();
        assert!(c.has_cf_clearance);
        assert_eq!(c.cf_clearance_expiry, Some(1_900_000_000.5));
        // Byparr: `expires`, -1 for a session cookie.
        let byparr = serde_json::json!({ "solution": { "cookies": [{ "name": "cf_clearance", "value": "c", "expires": -1 }] }});
        assert_eq!(super::parse_flaresolverr_clearance(&byparr).unwrap().cf_clearance_expiry, Some(-1.0));
        // Cookies without cf_clearance (a page that isn't challenged) still parse, flagged.
        let none = serde_json::json!({ "solution": { "cookies": [{ "name": "__cf_bm", "value": "b" }] }});
        let n = super::parse_flaresolverr_clearance(&none).unwrap();
        assert!(!n.has_cf_clearance);
        assert_eq!(n.cf_clearance_expiry, None);
    }

    const CHALLENGE_403: &str = "HTTP/1.1 403 Forbidden\r\nContent-Type: text/html\r\nContent-Length: 9\r\nConnection: close\r\n\r\nchallenge";
    const RESULTS_PAGE: &str = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 7\r\nConnection: close\r\n\r\nresults";

    async fn keep_for(url: &str, cookie: &str) -> String {
        let host = crate::clearance::host_key(url).unwrap();
        let raw = super::SolverClearance {
            cookie: cookie.to_string(), user_agent: "KeptUA".into(), solved_url: None, solved_status: None,
            has_cf_clearance: true, cf_clearance_expiry: None,
        };
        let kept = crate::clearance::from_solve(&raw, crate::clearance::Source::MainPage).unwrap();
        crate::clearance::cache().put(&host, kept).await;
        host
    }

    #[tokio::test]
    async fn a_challenged_search_page_replays_the_kept_clearance_before_any_solve() {
        let (base, hits) = canned_server(vec![CHALLENGE_403, RESULTS_PAGE]).await;
        let db = scratch_db().await;
        let url = format!("{base}/?s=batman");
        keep_for(&url, "cf_clearance=kept").await;

        // No solver configured: only the kept clearance can get past the challenge.
        let html = super::fetch_html(&reqwest::Client::new(), &db.pool, &url, None).await.unwrap();

        assert_eq!(html, "results");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_solved_search_page_keeps_its_clearance_for_the_site() {
        let (base, _) = canned_server(vec![CHALLENGE_403]).await;
        let expiry = crate::clearance::now_epoch_s() + 7200.0;
        let json: &'static str = Box::leak(serde_json::json!({ "status": "ok", "solution": {
            "response": "<html>solved results</html>", "userAgent": "SolverUA",
            "cookies": [{ "name": "cf_clearance", "value": "fresh", "expiry": expiry }],
        }}).to_string().into_boxed_str());
        let answer: &'static str = Box::leak(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", json.len(), json).into_boxed_str());
        // FlareSolverr by default: sessions.create (answered without a session id → sessionless), request.get.
        let (solver, solver_hits) = canned_server(vec![answer, answer]).await;
        let db = scratch_db().await;
        let url = format!("{base}/?s=batman");

        let html = super::fetch_html(&reqwest::Client::new(), &db.pool, &url, Some(&solver)).await.unwrap();

        assert_eq!(html, "<html>solved results</html>");
        assert_eq!(solver_hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        let kept = crate::clearance::cache().get(&crate::clearance::host_key(&url).unwrap()).await.expect("kept for the site");
        assert_eq!(kept.cookie, "cf_clearance=fresh");
        assert_eq!(kept.user_agent, "SolverUA");
        assert_eq!(kept.source, crate::clearance::Source::SearchPage);
        assert!(kept.secs_left(std::time::Instant::now()) > 7000);
    }

    #[tokio::test]
    async fn a_kept_clearance_that_no_longer_passes_a_page_is_dropped() {
        let (base, _) = canned_server(vec![CHALLENGE_403, CHALLENGE_403]).await;
        let db = scratch_db().await;
        let url = format!("{base}/?s=batman");
        let host = keep_for(&url, "cf_clearance=stale").await;

        let html = super::fetch_html(&reqwest::Client::new(), &db.pool, &url, None).await.unwrap();

        assert_eq!(html, "challenge", "no solver: the challenge body, as before");
        assert!(crate::clearance::cache().get(&host).await.is_none());
    }

    // beta.059 (moved from the Anna's Archive fetcher's tests when it was removed): the legacy 503
    // interstitial replays the kept clearance too - its cookie, with the solver's User-Agent.
    #[tokio::test]
    async fn a_503_interstitial_replays_the_kept_cookie_with_its_user_agent() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        const CHALLENGE_503: &str = "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/html\r\nContent-Length: 9\r\nConnection: close\r\n\r\nchallenge";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let heads = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen = heads.clone();
        tokio::spawn(async move {
            for resp in [CHALLENGE_503, RESULTS_PAGE] {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let mut head = Vec::new();
                let mut buf = [0u8; 1024];
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    match sock.read(&mut buf).await { Ok(0) | Err(_) => break, Ok(n) => head.extend_from_slice(&buf[..n]) }
                }
                seen.lock().unwrap().push(String::from_utf8_lossy(&head).to_lowercase());
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        let db = scratch_db().await;
        let url = format!("{base}/?s=berserk");
        keep_for(&url, "cf_clearance=kept").await;

        let html = super::fetch_html(&reqwest::Client::new(), &db.pool, &url, None).await.unwrap();

        assert_eq!(html, "results");
        let heads = heads.lock().unwrap();
        assert!(heads[1].contains("cookie: cf_clearance=kept"), "{}", heads[1]);
        assert!(heads[1].contains("user-agent: keptua"), "{}", heads[1]);
    }

    const STAYS: &str = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 9\r\nConnection: close\r\n\r\nchallenge";

    #[tokio::test]
    async fn the_redirect_replays_the_kept_clearance_before_asking_the_solver() {
        // The plain hop stays on the site; with the kept clearance it reaches the mirror. No solver set.
        let (base, hits) = canned_server(vec![STAYS, TO_MIRROR, MIRROR_PAGE]).await;
        let db = scratch_db().await;
        let url = format!("{base}/dls/x");
        keep_for(&url, "cf_clearance=kept").await;

        let landed = super::resolve_redirect(&db.pool, &url).await.unwrap();

        assert_eq!(landed, Some(format!("{base}/mirror/file")));
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn the_redirects_own_solve_is_kept_for_the_site() {
        // The hop stays on the site; no kept clearance; the solver lands on a mirror and brings cf_clearance.
        let (base, _) = canned_server(vec![STAYS]).await;
        let expiry = crate::clearance::now_epoch_s() + 3600.0;
        let json: &'static str = Box::leak(serde_json::json!({ "status": "ok", "solution": {
            "url": "https://pixeldrain.com/u/abc", "status": 200, "userAgent": "SolverUA",
            "cookies": [{ "name": "cf_clearance", "value": "from-redirect", "expiry": expiry }],
        }}).to_string().into_boxed_str());
        let answer: &'static str = Box::leak(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", json.len(), json).into_boxed_str());
        let (solver, _) = canned_server(vec![answer, answer]).await;
        let db = scratch_db().await;
        sqlx::query(r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT NOT NULL)"#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('flaresolverr_url', $1)"#).bind(&solver).execute(&db.pool).await.unwrap();
        let url = format!("{base}/dls/y");

        let landed = super::resolve_redirect(&db.pool, &url).await.unwrap();

        assert_eq!(landed.as_deref(), Some("https://pixeldrain.com/u/abc"));
        let kept = crate::clearance::cache().get(&crate::clearance::host_key(&url).unwrap()).await.expect("kept for the site");
        assert_eq!(kept.cookie, "cf_clearance=from-redirect");
        assert_eq!(kept.source, crate::clearance::Source::Link);
    }

    // beta.057: an automated search waits out GetComics' rate limit; a search with no page back couldn't search.
    #[tokio::test]
    async fn an_automated_search_waits_out_the_rate_limit_without_asking() {
        let owned = crate::service_pause::tests::scratch_with_settings().await;
        crate::service_pause::arm_getcomics_rate_limit(&owned.pool, Some(600_000)).await;
        let limiter = crate::rate_limiter::RateLimiter::new();
        let answer = search(&owned.pool, &limiter, &["Saga 1".to_string()], false, "Saga #1", None, None, false, None, &HashMap::new()).await;
        let until = paused_until_of(&answer).expect("paused, not searched");
        assert!(until > crate::service_pause::now_ms());
    }

    #[test]
    fn a_search_with_no_page_back_could_not_search() {
        assert!(could_not_search(false, true));
        assert!(!could_not_search(true, true), "a page came back: what it found stands");
        assert!(!could_not_search(false, false), "nothing was asked (no query)");
        let failed: anyhow::Result<()> = Err(anyhow::anyhow!("GetComics couldn't be searched"));
        assert_eq!(paused_until_of(&failed), None, "a plain failure is no pause");
        let paused: anyhow::Result<()> = Err(SearchPaused { until: 42 }.into());
        assert_eq!(paused_until_of(&paused), Some(42));
        assert_eq!(paused_until_of(&Ok::<(), anyhow::Error>(())), None);
    }
}
