// Cloudflare clearance kept per site, until its cf_clearance cookie expires (capped), and shared by
// everything that meets a challenge on that site: downloads (download.rs), search pages (the GetComics
// and Anna's Archive fetchers) and the GetComics redirect resolver. Before v1.4.12-beta.033 one global
// slot held one clearance for 10 minutes, filled only by downloads (every host waited on one lock), and
// a challenged search page threw its solve's cookies away - so every page and every link paid a solve.
//
// A clearance is bound to the solver's IP and User-Agent; replaying it always sends the UA it came with.
// It is kept in memory only: cheap to solve again, and never a cookie at rest in the database.
use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

/// Kept this long when the solver didn't say when cf_clearance expires (or it is a session cookie).
pub const FALLBACK_TTL: Duration = Duration::from_secs(600);
/// Never kept longer than this, whatever the cookie says: Cloudflare may stop honouring it before its
/// own expiry. A clearance that meets a challenge again is dropped at once anyway.
pub const CAP: Duration = Duration::from_secs(6 * 60 * 60);
/// Taken off the cookie's expiry, so a clearance isn't replayed in its last minute.
const MARGIN_S: f64 = 60.0;
const MIN_TTL: Duration = Duration::from_secs(60);
/// How long a site whose main page gave no cf_clearance (it isn't challenged) skips the main-page solve.
pub const UNCHALLENGED_MAIN_PAGE_MEMORY: Duration = Duration::from_secs(6 * 60 * 60);

/// What a clearance was solved on - for the log lines that tell whether the main-page solve works.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    MainPage,
    Link,
    SearchPage,
}

impl Source {
    pub fn label(self) -> &'static str {
        match self {
            Source::MainPage => "the main page",
            Source::Link => "a download link",
            Source::SearchPage => "a search page",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Clearance {
    pub cookie: String,
    pub user_agent: String,
    pub minted_at: Instant,
    pub valid_until: Instant,
    pub source: Source,
}

impl Clearance {
    pub fn is_valid(&self, now: Instant) -> bool {
        now < self.valid_until
    }

    pub fn secs_left(&self, now: Instant) -> u64 {
        self.valid_until.saturating_duration_since(now).as_secs()
    }
}

/// The cache key for a URL's site: its host, lowercased, without a leading "www.", plus an explicit
/// port (getcomics.org and www.getcomics.org share one clearance; a cookie set for .getcomics.org
/// covers both). None for a URL without a host.
pub fn host_key(url: &str) -> Option<String> {
    let u = reqwest::Url::parse(url).ok()?;
    let host = u.host_str()?.to_ascii_lowercase();
    let host = host.strip_prefix("www.").map(str::to_string).unwrap_or(host);
    Some(match u.port() {
        Some(p) => format!("{host}:{p}"),
        None => host,
    })
}

/// How long to keep a clearance whose cf_clearance cookie expires at `expiry_epoch_s` (FlareSolverr's
/// `expiry`, Byparr's `expires`; -1 or 0 = a session cookie): until a minute before that, at least a
/// minute and at most CAP. Unknown → FALLBACK_TTL.
pub fn clearance_ttl(expiry_epoch_s: Option<f64>, now_epoch_s: f64) -> Duration {
    match expiry_epoch_s {
        Some(e) if e > 0.0 && e.is_finite() => {
            let secs = e - now_epoch_s - MARGIN_S;
            let ttl = if secs <= MIN_TTL.as_secs_f64() { MIN_TTL } else { Duration::from_secs_f64(secs) };
            ttl.min(CAP)
        }
        _ => FALLBACK_TTL,
    }
}

pub fn now_epoch_s() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

/// A clearance from a solver's answer, or None when it carried no cf_clearance - cookies without it
/// (e.g. only __cf_bm) don't get past a challenge, so they are not kept.
pub fn from_solve(c: &crate::getcomics::SolverClearance, source: Source) -> Option<Clearance> {
    if !c.has_cf_clearance {
        return None;
    }
    // Tells from the log whether FlareSolverr / Byparr / Trawl send the cookie's expiry at all.
    if !c.cf_clearance_expiry.is_some_and(|e| e > 0.0) {
        log::debug!("[Clearance] cf_clearance came without an expiry ({:?}); keeping it {}s.", c.cf_clearance_expiry, FALLBACK_TTL.as_secs());
    }
    let now = Instant::now();
    Some(Clearance {
        cookie: c.cookie.clone(),
        user_agent: c.user_agent.clone(),
        minted_at: now,
        valid_until: now + clearance_ttl(c.cf_clearance_expiry, now_epoch_s()),
        source,
    })
}

/// What `solve_once` came back with.
pub enum Solved {
    /// Another request's clearance, minted while this one waited for the site's lock.
    Cached(Clearance),
    /// This call's own solve; `kept` is the clearance it stored (None: the answer had no cf_clearance).
    Fresh { kept: Option<Clearance> },
    /// A main-page solve not run: the site's main page wasn't challenged within the last 6 hours.
    Skipped,
}

type Slot = Arc<Mutex<Option<Clearance>>>;

/// One slot per site. The outer lock only finds or adds a slot; a site's own (async) lock is held
/// across a solve, so a burst of requests to one site waits for a single solve while other sites
/// don't wait at all.
#[derive(Default)]
pub struct ClearanceCache {
    slots: StdMutex<HashMap<String, Slot>>,
    unchallenged_main_page: StdMutex<HashMap<String, Instant>>,
}

impl ClearanceCache {
    pub fn slot(&self, host: &str) -> Slot {
        let mut slots = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        slots.entry(host.to_string()).or_default().clone()
    }

    /// The site's clearance while it is still valid.
    pub async fn get(&self, host: &str) -> Option<Clearance> {
        let slot = self.slot(host);
        let guard = slot.lock().await;
        guard.as_ref().filter(|c| c.is_valid(Instant::now())).cloned()
    }

    pub async fn put(&self, host: &str, c: Clearance) {
        let slot = self.slot(host);
        *slot.lock().await = Some(c);
    }

    /// Drops the site's clearance, but only if it is still the one that just failed: a clearance another
    /// request minted meanwhile stays.
    pub async fn evict_if_same(&self, host: &str, minted_at: Instant) {
        let slot = self.slot(host);
        let mut guard = slot.lock().await;
        if guard.as_ref().is_some_and(|c| c.minted_at == minted_at) {
            *guard = None;
        }
    }

    /// Holding the site's lock (so a burst solves once): the clearance another request minted while this
    /// one waited - unless it is `stale`, the one this request just saw fail - else a solve by `solve`,
    /// kept when it carries cf_clearance. A main-page solve is skipped while the site's main page is
    /// known not to be challenged, and a main-page answer without cf_clearance marks it so.
    pub async fn solve_once<F, Fut>(&self, host: &str, stale: Option<Instant>, source: Source, solve: F) -> anyhow::Result<Solved>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = anyhow::Result<crate::getcomics::SolverClearance>>,
    {
        let slot = self.slot(host);
        let mut guard = slot.lock().await;
        if let Some(c) = guard.as_ref() {
            if c.is_valid(Instant::now()) && Some(c.minted_at) != stale {
                return Ok(Solved::Cached(c.clone()));
            }
        }
        if source == Source::MainPage && self.main_page_known_unchallenged(host) {
            return Ok(Solved::Skipped);
        }
        let raw = solve().await?;
        let kept = from_solve(&raw, source);
        if kept.is_some() {
            *guard = kept.clone();
        } else if source == Source::MainPage {
            self.note_unchallenged_main_page(host);
        }
        Ok(Solved::Fresh { kept })
    }

    /// Holding the site's lock: always a new solve by `solve` - a link's landed URL is its own - kept for
    /// the site when it carries cf_clearance. Returns the solver's answer.
    pub async fn solve_fresh<F, Fut>(&self, host: &str, source: Source, solve: F) -> anyhow::Result<crate::getcomics::SolverClearance>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = anyhow::Result<crate::getcomics::SolverClearance>>,
    {
        let slot = self.slot(host);
        let mut guard = slot.lock().await;
        let raw = solve().await?;
        if let Some(kept) = from_solve(&raw, source) {
            *guard = Some(kept);
        }
        Ok(raw)
    }

    pub fn note_unchallenged_main_page(&self, host: &str) {
        self.unchallenged_main_page.lock().unwrap_or_else(|p| p.into_inner()).insert(host.to_string(), Instant::now());
    }

    pub fn main_page_known_unchallenged(&self, host: &str) -> bool {
        self.unchallenged_main_page.lock().unwrap_or_else(|p| p.into_inner())
            .get(host)
            .is_some_and(|at| at.elapsed() < UNCHALLENGED_MAIN_PAGE_MEMORY)
    }
}

/// The engine's one clearance cache.
pub fn cache() -> &'static ClearanceCache {
    static CACHE: OnceLock<ClearanceCache> = OnceLock::new();
    CACHE.get_or_init(ClearanceCache::default)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn solved(cookie: &str, has_cf: bool, expiry: Option<f64>) -> crate::getcomics::SolverClearance {
        crate::getcomics::SolverClearance {
            cookie: cookie.to_string(),
            user_agent: "UA/1".to_string(),
            solved_url: None,
            solved_status: None,
            has_cf_clearance: has_cf,
            cf_clearance_expiry: expiry,
        }
    }

    #[test]
    fn one_entry_per_site_with_www_and_case_folded() {
        assert_eq!(host_key("https://getcomics.org/dls/x").as_deref(), Some("getcomics.org"));
        assert_eq!(host_key("https://WWW.GetComics.org/").as_deref(), Some("getcomics.org"));
        assert_eq!(host_key("https://annas-archive.li/search?q=x").as_deref(), Some("annas-archive.li"));
        // An explicit port is part of the site (and keeps the tests' local servers apart).
        assert_eq!(host_key("http://127.0.0.1:4100/a").as_deref(), Some("127.0.0.1:4100"));
        assert_eq!(host_key("not a url"), None);
    }

    #[test]
    fn kept_until_a_minute_before_cf_clearance_expires_within_bounds() {
        let now = 1_800_000_000.0;
        // FlareSolverr's `expiry` an hour out → 59 minutes.
        assert_eq!(clearance_ttl(Some(now + 3600.0), now), Duration::from_secs(3540));
        // A year out (Cloudflare's usual cookie) → the 6 h cap.
        assert_eq!(clearance_ttl(Some(now + 365.0 * 86400.0), now), CAP);
        // Already (or nearly) expired → a minute, never zero.
        assert_eq!(clearance_ttl(Some(now - 10.0), now), MIN_TTL);
        assert_eq!(clearance_ttl(Some(now + 90.0), now), MIN_TTL);
        // Byparr's session cookie (-1), a 0, no expiry, nonsense → 10 minutes, as before.
        assert_eq!(clearance_ttl(Some(-1.0), now), FALLBACK_TTL);
        assert_eq!(clearance_ttl(Some(0.0), now), FALLBACK_TTL);
        assert_eq!(clearance_ttl(None, now), FALLBACK_TTL);
        assert_eq!(clearance_ttl(Some(f64::INFINITY), now), FALLBACK_TTL);
    }

    #[test]
    fn a_solve_without_cf_clearance_is_not_kept() {
        assert!(from_solve(&solved("__cf_bm=1", false, None), Source::MainPage).is_none());
        let kept = from_solve(&solved("cf_clearance=abc", true, None), Source::Link).unwrap();
        assert_eq!(kept.cookie, "cf_clearance=abc");
        assert_eq!(kept.user_agent, "UA/1");
        assert_eq!(kept.source, Source::Link);
        assert!(kept.secs_left(Instant::now()) > 590);
    }

    #[tokio::test]
    async fn a_failed_clearance_is_dropped_but_a_newer_one_stays() {
        let cache = ClearanceCache::default();
        let first = from_solve(&solved("cf_clearance=old", true, None), Source::Link).unwrap();
        cache.put("site", first.clone()).await;
        cache.evict_if_same("site", first.minted_at).await;
        assert!(cache.get("site").await.is_none());

        cache.put("site", first.clone()).await;
        tokio::time::sleep(Duration::from_millis(2)).await;
        let newer = from_solve(&solved("cf_clearance=new", true, None), Source::MainPage).unwrap();
        cache.put("site", newer).await;
        cache.evict_if_same("site", first.minted_at).await; // the old one failed late: the new one stays
        assert_eq!(cache.get("site").await.unwrap().cookie, "cf_clearance=new");
    }

    #[tokio::test]
    async fn a_burst_on_one_site_solves_once() {
        let cache = Arc::new(ClearanceCache::default());
        let solves = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();
        for _ in 0..5 {
            let (cache, solves) = (cache.clone(), solves.clone());
            tasks.push(tokio::spawn(async move {
                let out = cache.solve_once("site", None, Source::Link, || async {
                    solves.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    Ok(solved("cf_clearance=one", true, None))
                }).await.unwrap();
                match out { Solved::Cached(c) => c.cookie, Solved::Fresh { kept } => kept.unwrap().cookie, Solved::Skipped => String::new() }
            }));
        }
        for t in tasks {
            assert_eq!(t.await.unwrap(), "cf_clearance=one");
        }
        assert_eq!(solves.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn the_clearance_that_just_failed_is_solved_again_not_handed_back() {
        let cache = ClearanceCache::default();
        let failed = from_solve(&solved("cf_clearance=old", true, None), Source::Link).unwrap();
        cache.put("site", failed.clone()).await;
        let out = cache.solve_once("site", Some(failed.minted_at), Source::Link, || async { Ok(solved("cf_clearance=new", true, None)) }).await.unwrap();
        assert!(matches!(out, Solved::Fresh { kept: Some(ref c) } if c.cookie == "cf_clearance=new"));
    }

    #[tokio::test]
    async fn two_sites_do_not_wait_on_each_other() {
        let cache = Arc::new(ClearanceCache::default());
        let release = Arc::new(tokio::sync::Notify::new());
        let slow = {
            let (cache, release) = (cache.clone(), release.clone());
            tokio::spawn(async move {
                cache.solve_once("slow-site", None, Source::Link, || async move {
                    release.notified().await;
                    Ok(solved("cf_clearance=slow", true, None))
                }).await.unwrap();
            })
        };
        tokio::time::sleep(Duration::from_millis(10)).await; // the slow site now holds its lock
        let other = tokio::time::timeout(Duration::from_secs(2), cache.solve_once("other-site", None, Source::Link, || async {
            Ok(solved("cf_clearance=other", true, None))
        })).await;
        assert!(other.is_ok(), "another site waited on the slow site's solve");
        release.notify_one();
        slow.await.unwrap();
    }

    #[tokio::test]
    async fn a_main_page_that_gives_no_cf_clearance_is_solved_once_then_skipped() {
        let cache = ClearanceCache::default();
        let solves = AtomicUsize::new(0);
        let unchallenged = || async {
            solves.fetch_add(1, Ordering::SeqCst);
            Ok(solved("__cf_bm=1", false, None))
        };
        let first = cache.solve_once("getcomics.org", None, Source::MainPage, unchallenged).await.unwrap();
        assert!(matches!(first, Solved::Fresh { kept: None }));
        assert!(cache.main_page_known_unchallenged("getcomics.org"));
        let again = cache.solve_once("getcomics.org", None, Source::MainPage, unchallenged).await.unwrap();
        assert!(matches!(again, Solved::Skipped));
        assert_eq!(solves.load(Ordering::SeqCst), 1);
        // Only the main page is skipped, only for that site.
        assert!(!cache.main_page_known_unchallenged("annas-archive.li"));
        let link = cache.solve_fresh("getcomics.org", Source::Link, || async { Ok(solved("cf_clearance=link", true, None)) }).await.unwrap();
        assert!(link.has_cf_clearance);
        assert_eq!(cache.get("getcomics.org").await.unwrap().source, Source::Link);
    }
}
