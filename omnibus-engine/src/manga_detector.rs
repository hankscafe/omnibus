use regex::Regex;
use reqwest::Client;
use sqlx::Row;
use std::sync::OnceLock;
use std::time::Duration;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

use crate::service_pause::{now_ms, ServicePause};

// Built-in fallbacks (parity with manga-detector.ts).
pub(crate) const DEFAULT_MANGA_PUBLISHERS: &[&str] = &[
    "viz media", "kodansha", "yen press", "seven seas", "shueisha", "shogakukan", "tokyopop",
    "dark horse manga", "vertical", "ghost ship", "denpa", "fakku", "j-novel club", "sublime",
    "kuma", "ize press", "square enix", "hakusensha", "lezhin", "kadokawa", "futabasha", "houbunsha",
    "takeshobo", "mag garden", "akita shoten", "shonen gahosha", "nihon bungeisha", "coamix",
    "gee-whiz", "suiseisha", "ascii media works", "ichijinsha", "project-h", "irodori", "eros comix",
];
pub(crate) const DEFAULT_WESTERN_PUBLISHERS: &[&str] = &[
    "marvel", "dc comics", "image comics", "idw publishing", "dynamite", "boom! studios", "valiant",
    "archie", "oni press", "vault comics", "awa studios", "humanoids", "2000 ad", "zenescope",
];
/// beta.051: publishers of both comics and manga (default-publishers.ts' DEFAULT_MIXED_PUBLISHERS): AniList may
/// match a later English edition of an older manga for them.
pub(crate) const DEFAULT_MIXED_PUBLISHERS: &[&str] = &["dark horse", "titan", "udon", "ablaze", "fantagraphics", "drawn & quarterly"];

/// Whether a (lower-case) publisher is on the "publishes both" list.
pub(crate) fn publishes_both(publisher_lower: &str, mixed: &[String]) -> bool {
    !publisher_lower.is_empty() && mixed.iter().any(|mp| !mp.is_empty() && publisher_lower.contains(mp.as_str()))
}

/// The admin's "publishes both" list (Settings → Discovery), or the defaults. Never fails.
pub(crate) async fn mixed_publishers(db: &sqlx::AnyPool) -> Vec<String> {
    let raw: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'mixed_publishers'"#)
        .fetch_optional(db).await.ok().flatten();
    let list: Vec<String> = raw.unwrap_or_default().split(',').map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect();
    if list.is_empty() { DEFAULT_MIXED_PUBLISHERS.iter().map(|s| s.to_string()).collect() } else { list }
}

/// Fetches the manga / western publisher lists from settings (or the built-in defaults).
/// Fetch once per scan and pass the lists into `detect_manga` to avoid N+1 queries.
pub async fn get_detector_settings(db: &sqlx::AnyPool) -> (Vec<String>, Vec<String>) {
    let rows = sqlx::query(r#"SELECT key, value FROM "SystemSetting" WHERE key IN ('manga_publishers', 'western_publishers')"#)
        .fetch_all(db)
        .await
        .unwrap_or_default();
    resolve_detector_lists(rows.iter().map(|r| (r.get("key"), r.get("value"))).collect())
}

fn resolve_detector_lists(kv: Vec<(String, String)>) -> (Vec<String>, Vec<String>) {
    let mut manga: Option<Vec<String>> = None;
    let mut western: Option<Vec<String>> = None;
    for (k, v) in kv {
        let list: Vec<String> = v.split(',').map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect();
        if !list.is_empty() {
            if k == "manga_publishers" { manga = Some(list); }
            else if k == "western_publishers" { western = Some(list); }
        }
    }

    let manga = manga.unwrap_or_else(|| DEFAULT_MANGA_PUBLISHERS.iter().map(|s| s.to_string()).collect());
    let western = western.unwrap_or_else(|| DEFAULT_WESTERN_PUBLISHERS.iter().map(|s| s.to_string()).collect());
    (manga, western)
}

/// Manga-detection waterfall (parity with manga-detector.ts, scanner context):
/// manga-publisher list → western-publisher bypass → AniList API cross-reference.
/// The ComicInfo `Manga` tag and the library `isManga` flag are handled by the caller before this.
/// AniList not answering is "unknown" (v1.4.12-beta.039): logged, and the title is left a comic for now.
pub async fn detect_manga(client: &Client, db: &sqlx::AnyPool, name: &str, publisher: &str, year: i32, manga_pubs: &[String], western_pubs: &[String]) -> bool {
    detect_manga_within(client, db, name, publisher, year, manga_pubs, western_pubs, None).await == Detected::Manga
}

/// What the waterfall says. Undecided: AniList didn't answer, or wasn't asked - a comic for now.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Detected { Manga, Comic, Undecided }

/// beta.071: how many titles one library scan asks AniList about. A scan asks before it adds any new series, and
/// the questions are ANILIST_PACE_MS apart: the first scan of 1,000 untagged folders showed nothing for half an
/// hour. The rest are comics for now; the verdict fill (manga-verdict-fill.ts) decides the matched ones in the
/// background, and matching a series asks about it.
pub(crate) const SCAN_ANILIST_ASKS: i64 = 100;

/// Takes one question from what is left; false when none is (None: no limit).
fn may_ask(asks: Option<&std::sync::atomic::AtomicI64>) -> bool {
    asks.is_none_or(|left| left.fetch_sub(1, std::sync::atomic::Ordering::Relaxed) > 0)
}

/// detect_manga, asking AniList at most `asks` times in all when given (None: always).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn detect_manga_within(client: &Client, db: &sqlx::AnyPool, name: &str, publisher: &str, year: i32, manga_pubs: &[String], western_pubs: &[String], asks: Option<&std::sync::atomic::AtomicI64>) -> Detected {
    let pub_lower = publisher.to_lowercase();

    // Step 1: known manga publisher.
    if manga_pubs.iter().any(|mp| pub_lower.contains(mp.as_str())) {
        log::info!("[Manga Engine] Identified via Publisher: {}", publisher);
        return Detected::Manga;
    }

    // Step 2: known western publisher → not manga; skip the AniList call.
    if western_pubs.iter().any(|wp| pub_lower.contains(wp.as_str())) {
        log::info!("[Manga Engine] Bypassing AniList due to Western Publisher: {}", publisher);
        return Detected::Comic;
    }

    if name.is_empty() {
        return Detected::Comic;
    }
    if !may_ask(asks) {
        return Detected::Undecided;
    }

    // Step 3: AniList GraphQL cross-reference - for a publisher of both comics and manga, a later English
    // edition of an older manga counts too (beta.051).
    let later_edition_ok = publishes_both(&pub_lower, &mixed_publishers(db).await);
    match ask_anilist_with(client, db, anilist_pacer(), ANILIST_URL, name, year, later_edition_ok).await {
        AniListAnswer::Match { country } => {
            log::info!("[Manga Engine] Identified via AniList API Match for \"{}\" ({})", name, country);
            Detected::Manga
        }
        AniListAnswer::NoMatch => Detected::Comic,
        AniListAnswer::Unknown(why) => {
            log::warn!("[Manga Engine] AniList didn't answer for \"{}\" ({}): left as a comic for now.", name, why);
            Detected::Undecided
        }
    }
}

// --- One AniList question (twin of src/lib/anilist-manga.ts; both read
// tests/fixtures/manga_anilist_match.json) ---------------------------------------------------------------
//
// An entry is a match only when it isn't a light novel (NOVEL), comes from Japan, Korea, China or Taiwan,
// its English or romaji title equals the asked title once both are normalised (its synonyms count only
// when the year is known), and it started within 4 years of the asked year when both are known.
// A 429 pauses every AniList question, the web app's too (lookup_pause_anilist); questions are paced
// ANILIST_PACE_MS apart across the engine.

pub(crate) const ANILIST_URL: &str = "https://graphql.anilist.co";
const ANILIST_QUERY: &str = "query ($search: String) { Page(page: 1, perPage: 10) { media(search: $search, type: MANGA) { id title { romaji english native } synonyms format countryOfOrigin startDate { year } } } }";
pub(crate) const ANILIST_PACE_MS: u64 = 2000;
const MANGA_COUNTRIES: [&str; 4] = ["JP", "KR", "CN", "TW"];

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum AniListAnswer {
    Match { country: String },
    NoMatch,
    /// AniList didn't answer (or its lookups are paused): why.
    Unknown(String),
}

fn year_tail() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\s*\([0-9]{4}\)\s*$").unwrap())
}

fn edition_tail() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)[\s:,–—-]*[(\[]?\s*(?-u:\b)(?:deluxe edition|omnibus edition|omnibus|vizbig edition|vizbig|collector['’]?s edition|complete edition|perfect edition|boxed set|box set|[0-9]+\s*-?\s*in\s*-?\s*[0-9]+(?:\s+edition)?)\s*[)\]]?\s*$").unwrap()
    })
}

/// The title without a trailing "(1999)" or edition word - what AniList is searched for. Never empty
/// when the title wasn't: "Omnibus" stays "Omnibus".
pub(crate) fn anilist_search_title(title: &str) -> String {
    let mut s = title.trim().to_string();
    loop {
        let mut changed = false;
        for tail in [year_tail(), edition_tail()] {
            let next = tail.replace(&s, "").trim().to_string();
            if !next.is_empty() && next != s {
                s = next;
                changed = true;
            }
        }
        if !changed {
            return s;
        }
    }
}

/// A title as it is compared: no edition word, accents, quotes or punctuation; lower case; single spaces.
pub(crate) fn normalize_manga_title(title: &str) -> String {
    let folded: String = anilist_search_title(title).nfkd().filter(|c| !is_combining_mark(*c)).collect::<String>().to_lowercase();
    let mut out = String::with_capacity(folded.len());
    for c in folded.chars() {
        match c {
            '\'' | '’' | '‘' | 'ʼ' | '`' | '"' | '“' | '”' => {}
            '×' => out.push_str(" x "),
            '&' => out.push_str(" and "),
            c if c.is_alphanumeric() => out.push(c),
            _ => out.push(' '),
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The country of the first entry that passes every rule, or None.
#[cfg(test)]
pub(crate) fn match_anilist_media(media: &[serde_json::Value], title: &str, year: i32) -> Option<String> {
    match_anilist_media_with(media, title, year, false)
}

/// beta.051: `later_edition_ok` - the asked title's publisher puts out both comics and manga, so an entry that
/// started any time before the asked year (a later English edition) counts; one that started after never.
pub(crate) fn match_anilist_media_with(media: &[serde_json::Value], title: &str, year: i32, later_edition_ok: bool) -> Option<String> {
    let want = normalize_manga_title(title);
    if want.is_empty() {
        return None;
    }
    for m in media {
        if m["format"].as_str() == Some("NOVEL") {
            continue;
        }
        let country = m["countryOfOrigin"].as_str().unwrap_or("").to_uppercase();
        if !MANGA_COUNTRIES.contains(&country.as_str()) {
            continue;
        }
        let mut names: Vec<&str> = [m["title"]["english"].as_str(), m["title"]["romaji"].as_str()].into_iter().flatten().collect();
        if year > 0 {
            names.extend(m["synonyms"].as_array().into_iter().flatten().filter_map(|v| v.as_str()));
        }
        if !names.iter().any(|n| normalize_manga_title(n) == want) {
            continue;
        }
        if year > 0 {
            if let Some(started) = m["startDate"]["year"].as_i64().filter(|y| *y != 0) {
                if (year as i64 - started).abs() > 4 && !(later_edition_ok && year as i64 > started) {
                    log::info!("[Manga Engine] AniList match rejected due to year mismatch ({} vs {})", year, started);
                    continue;
                }
            }
        }
        return Some(country);
    }
    None
}

/// Paces AniList questions: the slot is held while waiting, so callers queue in order.
pub(crate) struct AniListPacer {
    last: tokio::sync::Mutex<Option<tokio::time::Instant>>,
}

impl AniListPacer {
    pub(crate) fn new() -> Self {
        Self { last: tokio::sync::Mutex::new(None) }
    }

    pub(crate) async fn turn(&self, gap: Duration) {
        let mut last = self.last.lock().await;
        if let Some(at) = *last {
            let elapsed = at.elapsed();
            if elapsed < gap {
                tokio::time::sleep(gap - elapsed).await;
            }
        }
        *last = Some(tokio::time::Instant::now());
    }
}

fn anilist_pacer() -> &'static AniListPacer {
    static PACER: OnceLock<AniListPacer> = OnceLock::new();
    PACER.get_or_init(AniListPacer::new)
}

pub(crate) const ANILIST_PAUSE_KEY: &str = "lookup_pause_anilist";
const MINUTE_MS: i64 = 60_000;
pub(crate) const ANILIST_PAUSE_CAP_MS: i64 = 15 * MINUTE_MS;

/// AniList's Retry-After when it sent one, else a minute doubling with each 429 in a row; 1-15 minutes.
pub(crate) fn anilist_pause_window_ms(strikes: i64, retry_after_ms: Option<i64>) -> i64 {
    let doubling = MINUTE_MS * (1i64 << (strikes.clamp(1, 16) - 1));
    retry_after_ms.filter(|ms| *ms > 0).unwrap_or(doubling).clamp(MINUTE_MS, ANILIST_PAUSE_CAP_MS)
}

/// A stored pause, or None when absent or corrupt; an end past the cap reads as the cap.
pub(crate) fn parse_anilist_pause(raw: Option<&str>, now: i64) -> Option<ServicePause> {
    let mut p: ServicePause = serde_json::from_str(raw?).ok()?;
    if p.reason != "rate_limited" {
        return None;
    }
    p.blocked_until = p.blocked_until.min(now + ANILIST_PAUSE_CAP_MS);
    p.strikes = p.strikes.max(1);
    Some(p)
}

/// The pause after one more 429. A 429 within the cap of the last pause's end counts as the next strike.
pub(crate) fn next_anilist_pause(prev: Option<&ServicePause>, retry_after_ms: Option<i64>, now: i64) -> ServicePause {
    let recent = prev.filter(|p| now - p.blocked_until < ANILIST_PAUSE_CAP_MS);
    let strikes = recent.map(|p| p.strikes + 1).unwrap_or(1);
    let end = now + anilist_pause_window_ms(strikes, retry_after_ms);
    let running = prev.filter(|p| p.blocked_until > now).map(|p| p.blocked_until).unwrap_or(0);
    ServicePause {
        blocked_until: running.max(end),
        reason: "rate_limited".into(),
        since: recent.map(|p| p.since).filter(|s| *s > 0).unwrap_or(now),
        strikes,
        updated_at: now,
    }
}

async fn read_anilist_pause(db: &sqlx::AnyPool, now: i64) -> Option<ServicePause> {
    let raw = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = $1"#)
        .bind(ANILIST_PAUSE_KEY)
        .fetch_optional(db).await.ok().flatten();
    parse_anilist_pause(raw.as_deref(), now)
}

async fn arm_anilist_pause(db: &sqlx::AnyPool, retry_after_ms: Option<i64>) {
    let now = now_ms();
    let next = next_anilist_pause(read_anilist_pause(db, now).await.as_ref(), retry_after_ms, now);
    let Ok(value) = serde_json::to_string(&next) else { return };
    let written = sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#)
        .bind(ANILIST_PAUSE_KEY).bind(&value).execute(db).await;
    if written.is_ok() {
        log::warn!("[Manga Engine] AniList is rate limiting us: its lookups pause for {}s (strike {}).", (next.blocked_until - now) / 1000, next.strikes);
    }
}

/// Asks AniList (at `url`) about `title`, started around `year` (0 = unknown), in `pacer`'s turn. Never fails.
#[cfg(test)]
pub(crate) async fn ask_anilist(client: &Client, db: &sqlx::AnyPool, pacer: &AniListPacer, url: &str, title: &str, year: i32) -> AniListAnswer {
    ask_anilist_with(client, db, pacer, url, title, year, false).await
}

/// ask_anilist for a publisher of both comics and manga (beta.051; match_anilist_media_with).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn ask_anilist_with(client: &Client, db: &sqlx::AnyPool, pacer: &AniListPacer, url: &str, title: &str, year: i32, later_edition_ok: bool) -> AniListAnswer {
    let search = anilist_search_title(title);
    if normalize_manga_title(&search).is_empty() {
        return AniListAnswer::NoMatch;
    }
    if read_anilist_pause(db, now_ms()).await.is_some_and(|p| p.blocked_until > now_ms()) {
        return AniListAnswer::Unknown("paused after a rate limit".into());
    }
    pacer.turn(Duration::from_millis(ANILIST_PACE_MS)).await;
    log::debug!("[Manga Engine Debug] Querying AniList GraphQL API for title: \"{}\"", search);

    let body = serde_json::json!({ "query": ANILIST_QUERY, "variables": { "search": search } });
    let resp = match client
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(10))
        .json(&body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return AniListAnswer::Unknown(if e.is_timeout() { "timed out".into() } else { "no connection".into() }),
    };
    let status = resp.status();
    if status.as_u16() == 429 {
        let retry_after_ms = resp.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<i64>().ok()).filter(|s| *s > 0).map(|s| s * 1000);
        arm_anilist_pause(db, retry_after_ms).await;
        return AniListAnswer::Unknown("HTTP 429".into());
    }
    if !status.is_success() {
        return AniListAnswer::Unknown(format!("HTTP {}", status.as_u16()));
    }
    let Ok(data) = resp.json::<serde_json::Value>().await else {
        return AniListAnswer::Unknown(format!("HTTP {}", status.as_u16()));
    };
    let media = data["data"]["Page"]["media"].as_array().cloned().unwrap_or_default();
    match match_anilist_media_with(&media, title, year, later_edition_ok) {
        Some(country) => AniListAnswer::Match { country },
        None => AniListAnswer::NoMatch,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn anilist_matcher_honors_title_and_year_window() {
        let media = vec![json!({ "title": { "english": "Berserk", "romaji": "Berserk" }, "format": "MANGA", "countryOfOrigin": "JP", "startDate": { "year": 1989 } })];
        // Exact title, no year constraint → match.
        assert!(match_anilist_media(&media, "berserk", 0).is_some());
        // Within ±4 years → match.
        assert!(match_anilist_media(&media, "Berserk", 1991).is_some());
        // Same title but >4 years off → rejected (likely a different work).
        assert!(match_anilist_media(&media, "Berserk", 2010).is_none());
        // Different title → no match.
        assert!(match_anilist_media(&media, "Naruto", 0).is_none());
        // Romaji-only match still counts.
        let romaji_only = vec![json!({ "title": { "english": null, "romaji": "Kingdom" }, "format": "MANGA", "countryOfOrigin": "JP", "startDate": { "year": 2006 } })];
        assert_eq!(match_anilist_media(&romaji_only, "kingdom", 2007).as_deref(), Some("JP"));
    }

    #[derive(serde::Deserialize)]
    struct Case {
        why: String,
        title: String,
        year: i32,
        media: Vec<serde_json::Value>,
        country: Option<String>,
        #[serde(default, rename = "laterEditionOk")]
        later_edition_ok: bool,
    }

    #[derive(serde::Deserialize)]
    struct Table {
        normalize: Vec<(String, String)>,
        search: Vec<(String, String)>,
        cases: Vec<Case>,
    }

    fn table() -> Table {
        serde_json::from_str(include_str!("../tests/fixtures/manga_anilist_match.json")).expect("manga_anilist_match.json parses")
    }

    // The web app's twin (src/lib/anilist-manga.ts) passes the same table (__tests__/lib/anilist-manga.test.ts).
    #[test]
    fn the_shared_anilist_table_holds() {
        let t = table();
        for (input, want) in &t.normalize {
            assert_eq!(&normalize_manga_title(input), want, "normalize {input:?}");
        }
        for (input, want) in &t.search {
            assert_eq!(&anilist_search_title(input), want, "search title {input:?}");
        }
        assert!(t.cases.len() >= 15);
        for c in &t.cases {
            assert_eq!(match_anilist_media_with(&c.media, &c.title, c.year, c.later_edition_ok), c.country, "{}", c.why);
        }
    }

    #[test]
    fn the_pause_window_doubles_follows_retry_after_and_stays_within_bounds() {
        assert_eq!(anilist_pause_window_ms(1, None), MINUTE_MS);
        assert_eq!(anilist_pause_window_ms(2, None), 2 * MINUTE_MS);
        assert_eq!(anilist_pause_window_ms(4, None), 8 * MINUTE_MS);
        assert_eq!(anilist_pause_window_ms(5, None), ANILIST_PAUSE_CAP_MS);
        assert_eq!(anilist_pause_window_ms(99, None), ANILIST_PAUSE_CAP_MS);
        assert_eq!(anilist_pause_window_ms(1, Some(90_000)), 90_000, "Retry-After wins");
        assert_eq!(anilist_pause_window_ms(1, Some(5_000)), MINUTE_MS, "at least a minute");
        assert_eq!(anilist_pause_window_ms(1, Some(10 * ANILIST_PAUSE_CAP_MS)), ANILIST_PAUSE_CAP_MS);
    }

    #[test]
    fn a_429_soon_after_the_last_pause_is_the_next_strike_and_a_late_one_starts_over() {
        let now = 1_000_000_000_000;
        let first = next_anilist_pause(None, None, now);
        assert_eq!((first.blocked_until, first.strikes, first.since), (now + MINUTE_MS, 1, now));
        let second = next_anilist_pause(Some(&first), None, now + 2 * MINUTE_MS);
        assert_eq!((second.strikes, second.since), (2, now));
        assert_eq!(second.blocked_until, now + 4 * MINUTE_MS);
        // A 429 a full cap after the last pause ended starts a new run of strikes.
        let later = second.blocked_until + ANILIST_PAUSE_CAP_MS;
        assert_eq!(next_anilist_pause(Some(&second), None, later - 1).strikes, 3);
        let fresh = next_anilist_pause(Some(&second), None, later);
        assert_eq!((fresh.strikes, fresh.since), (1, later));
        // A short Retry-After never shortens a running pause.
        let long = next_anilist_pause(None, Some(10 * MINUTE_MS), now);
        let held = next_anilist_pause(Some(&long), Some(60_000), now + 1_000);
        assert_eq!((held.blocked_until, held.strikes), (now + 10 * MINUTE_MS, 2));
    }

    #[test]
    fn a_corrupt_or_foreign_pause_is_no_pause_and_an_end_past_the_cap_reads_as_the_cap() {
        let now = 1_000_000_000_000;
        assert_eq!(parse_anilist_pause(None, now), None);
        assert_eq!(parse_anilist_pause(Some("{oops"), now), None);
        assert_eq!(parse_anilist_pause(Some(r#"{"blockedUntil":1,"reason":"quota","since":0,"strikes":1,"updatedAt":0}"#), now), None);
        let far = format!(r#"{{"blockedUntil":{},"reason":"rate_limited","since":{now},"strikes":2,"updatedAt":{now}}}"#, now + 50 * ANILIST_PAUSE_CAP_MS);
        assert_eq!(parse_anilist_pause(Some(&far), now).unwrap().blocked_until, now + ANILIST_PAUSE_CAP_MS);
    }

    // The engine's scanner detects new folders in parallel: two questions never go out under the pace.
    #[tokio::test(start_paused = true)]
    async fn the_pacer_spaces_questions_by_the_pace() {
        let pacer = AniListPacer::new();
        pacer.turn(Duration::from_millis(ANILIST_PACE_MS)).await;
        let t0 = tokio::time::Instant::now();
        pacer.turn(Duration::from_millis(ANILIST_PACE_MS)).await;
        assert!(t0.elapsed() >= Duration::from_millis(2000), "the second question waited {:?}", t0.elapsed());
        let t1 = tokio::time::Instant::now();
        tokio::time::sleep(Duration::from_millis(2500)).await;
        let t2 = tokio::time::Instant::now();
        pacer.turn(Duration::from_millis(ANILIST_PACE_MS)).await;
        assert!(t2.elapsed() < Duration::from_millis(1), "a question after the pace never waits ({:?} after {:?})", t2.elapsed(), t1.elapsed());
    }

    /// A fake AniList answering every POST with `status`, `headers` and `body`; its URL, and how many
    /// questions it got.
    async fn fake_anilist(status: u16, headers: &'static [(&'static str, &'static str)], body: &'static str) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use axum::{http::StatusCode, response::IntoResponse, routing::post, Router};
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = hits.clone();
        let app = Router::new().route("/", post(move || {
            let counter = counter.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut res = (StatusCode::from_u16(status).unwrap(), body).into_response();
                for (k, v) in headers {
                    res.headers_mut().insert(*k, v.parse().unwrap());
                }
                res
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{}/", addr), hits)
    }

    // AniList not answering is "unknown", never "not manga"; a 429 pauses every AniList question (the web
    // app's too) and a paused AniList isn't asked at all.
    #[tokio::test]
    async fn a_429_is_unknown_and_pauses_anilist_and_a_paused_anilist_is_not_asked() {
        let owned = crate::service_pause::tests::scratch_with_settings().await;
        let db = &owned.pool;
        let client = reqwest::Client::new();
        let pacer = AniListPacer::new();
        let (url, hits) = fake_anilist(429, &[("retry-after", "90")], "{}").await;

        let answer = ask_anilist(&client, db, &pacer, &url, "Naruto", 1999).await;
        assert_eq!(answer, AniListAnswer::Unknown("HTTP 429".into()));
        let raw: String = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'lookup_pause_anilist'"#).fetch_one(db).await.unwrap();
        let pause = parse_anilist_pause(Some(&raw), now_ms()).unwrap();
        assert_eq!(pause.strikes, 1);
        assert!(pause.blocked_until > now_ms() + 80_000 && pause.blocked_until <= now_ms() + 90_000, "Retry-After: 90 → about 90 s");

        let again = ask_anilist(&client, db, &pacer, &url, "Naruto", 1999).await;
        assert_eq!(again, AniListAnswer::Unknown("paused after a rate limit".into()));
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1, "a paused AniList is not asked");
    }

    #[tokio::test]
    async fn a_server_error_or_no_connection_is_unknown_and_pauses_nothing() {
        let owned = crate::service_pause::tests::scratch_with_settings().await;
        let db = &owned.pool;
        let client = reqwest::Client::new();
        let pacer = AniListPacer::new();
        let (url, _) = fake_anilist(503, &[], "busy").await;
        assert_eq!(ask_anilist(&client, db, &pacer, &url, "Naruto", 1999).await, AniListAnswer::Unknown("HTTP 503".into()));
        let closed = format!("http://{}/", std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap());
        assert!(matches!(ask_anilist(&client, db, &pacer, &closed, "Naruto", 1999).await, AniListAnswer::Unknown(_)));
        let rows: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "SystemSetting""#).fetch_one(db).await.unwrap();
        assert_eq!(rows, 0, "only a 429 pauses AniList");
    }

    #[tokio::test]
    async fn an_answer_is_matched_by_the_shared_rules_and_searched_without_its_edition_word() {
        let owned = crate::service_pause::tests::scratch_with_settings().await;
        let db = &owned.pool;
        let client = reqwest::Client::new();
        let pacer = AniListPacer::new();
        let body = r#"{"data":{"Page":{"media":[{"title":{"english":"Berserk","romaji":"Berserk"},"synonyms":[],"format":"MANGA","countryOfOrigin":"JP","startDate":{"year":1989}}]}}}"#;
        let (url, _) = fake_anilist(200, &[], body).await;
        assert_eq!(ask_anilist(&client, db, &pacer, &url, "Berserk Deluxe Edition", 1990).await, AniListAnswer::Match { country: "JP".into() });
        assert_eq!(ask_anilist(&client, db, &pacer, &url, "Berserk", 2003).await, AniListAnswer::NoMatch, "the English edition's year still fails the window");
        assert_eq!(ask_anilist(&client, db, &pacer, &url, "!!!", 2003).await, AniListAnswer::NoMatch, "nothing to ask");
    }

    // beta.071: a library scan asks AniList about so many titles; the rest are undecided, not "comics". AniList is
    // paused here, so a question that is asked is answered without the network.
    #[tokio::test]
    async fn a_scan_stops_asking_anilist_at_its_limit() {
        use std::sync::atomic::{AtomicI64, Ordering};
        let db = crate::service_pause::tests::scratch_with_settings().await;
        let end = now_ms() + 10 * MINUTE_MS;
        sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2)"#).bind(ANILIST_PAUSE_KEY)
            .bind(format!(r#"{{"blockedUntil":{end},"reason":"rate_limited","since":1,"strikes":1,"updatedAt":1}}"#)).execute(&db.pool).await.unwrap();
        let client = reqwest::Client::new();
        let (manga, western) = (vec!["viz".to_string()], vec!["dc comics".to_string()]);
        let two = AtomicI64::new(2);
        assert_eq!([may_ask(Some(&two)), may_ask(Some(&two)), may_ask(Some(&two)), may_ask(Some(&two)), may_ask(None)], [true, true, false, false, true]);
        let asks = AtomicI64::new(1);
        let detect = |name: &'static str, publisher: &'static str| detect_manga_within(&client, &db.pool, name, publisher, 2000, &manga, &western, Some(&asks));

        // A publisher that says it, or no title at all, is no question.
        assert_eq!(detect("Naruto", "VIZ Media").await, Detected::Manga);
        assert_eq!(detect("Batman", "DC Comics").await, Detected::Comic);
        assert_eq!(detect("", "Other").await, Detected::Comic);
        assert_eq!(asks.load(Ordering::Relaxed), 1);
        // The one question (no answer: undecided), then none.
        assert_eq!(detect("Some Title", "Other").await, Detected::Undecided);
        assert_eq!(asks.load(Ordering::Relaxed), 0);
        assert_eq!(detect("Another Title", "Other").await, Detected::Undecided);
        // Everyone else asks as before, and takes undecided for a comic.
        assert!(!detect_manga(&client, &db.pool, "Some Title", "Other", 2000, &manga, &western).await);
        assert!(detect_manga(&client, &db.pool, "Naruto", "VIZ Media", 2000, &manga, &western).await);
    }

    #[tokio::test]
    async fn detect_manga_short_circuits_on_known_publishers() {
        let client = reqwest::Client::new();
        let owned = crate::service_pause::tests::scratch_with_settings().await;
        let manga = vec!["viz media".to_string(), "kodansha".to_string()];
        let western = vec!["marvel".to_string(), "dc comics".to_string()];
        // Known manga publisher → true without hitting AniList.
        assert!(detect_manga(&client, &owned.pool, "Any Title", "VIZ Media LLC", 2020, &manga, &western).await);
        // Known western publisher → false (AniList bypassed).
        assert!(!detect_manga(&client, &owned.pool, "Any Title", "Marvel Comics", 2020, &manga, &western).await);
    }

    // beta.051: a publisher of both comics and manga lets AniList match a later English edition.
    #[test]
    fn a_publisher_of_both_is_told_apart() {
        let mixed: Vec<String> = DEFAULT_MIXED_PUBLISHERS.iter().map(|s| s.to_string()).collect();
        assert!(publishes_both("dark horse comics", &mixed));
        assert!(publishes_both("titan comics", &mixed));
        assert!(!publishes_both("image comics", &mixed));
        assert!(!publishes_both("", &mixed));
        assert!(!DEFAULT_WESTERN_PUBLISHERS.contains(&"titan comics"), "Titan left the Western list");
    }

    #[tokio::test]
    async fn the_publishes_both_list_is_the_admin_s_or_the_defaults() {
        let owned = crate::service_pause::tests::scratch_with_settings().await;
        assert_eq!(mixed_publishers(&owned.pool).await, DEFAULT_MIXED_PUBLISHERS.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('mixed_publishers', ' Ablaze , Udon ,')"#).execute(&owned.pool).await.unwrap();
        assert_eq!(mixed_publishers(&owned.pool).await, vec!["ablaze".to_string(), "udon".to_string()]);
    }

    #[tokio::test]
    async fn a_later_english_edition_matches_only_for_a_publisher_of_both() {
        let owned = crate::service_pause::tests::scratch_with_settings().await;
        let db = &owned.pool;
        let client = reqwest::Client::new();
        let pacer = AniListPacer::new();
        let body = r#"{"data":{"Page":{"media":[{"title":{"english":"Berserk","romaji":"Berserk"},"synonyms":[],"format":"MANGA","countryOfOrigin":"JP","startDate":{"year":1989}}]}}}"#;
        let (url, _) = fake_anilist(200, &[], body).await;
        assert_eq!(ask_anilist_with(&client, db, &pacer, &url, "Berserk", 2003, true).await, AniListAnswer::Match { country: "JP".into() });
        assert_eq!(ask_anilist_with(&client, db, &pacer, &url, "Berserk", 2003, false).await, AniListAnswer::NoMatch);
    }
}
