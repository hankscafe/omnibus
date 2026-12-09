// Discover-feed sync (DISCOVER_SYNC). Ported from queue.ts: rebuilds the `discover_cache_new` /
// `discover_cache_popular` SystemSetting caches the Discover dashboard reads. ComicVine path paginates
// /api/issues/ (two sort orders), batch-fetches /api/volumes/ for publisher+concepts, applies the
// publisher/keyword/manga filters, and formats each item. Metron path paginates recent issues,
// resolving missing series ids via a cached name search. Pure fetch→filter→cache; no downloads.
use anyhow::Result;
use crate::db::Db;
use sqlx::Row;
use reqwest::Client;
use std::collections::{HashMap, HashSet};
use serde_json::{json, Value};
use regex::Regex;
use std::sync::OnceLock;

/// Default manga-publisher list, kept in parity with the manga detector (manga_detector.rs /
/// src/lib/manga-detector.ts). Flags manga in the Discover feed when no `manga_publishers` override is set.
const DEFAULT_MANGA_PUBLISHERS: &[&str] = &[
    "viz media", "kodansha", "yen press", "seven seas", "shueisha", "shogakukan", "tokyopop",
    "dark horse manga", "vertical", "ghost ship", "denpa", "fakku", "j-novel club", "sublime",
    "kuma", "ize press", "square enix", "hakusensha", "lezhin", "kadokawa", "futabasha", "houbunsha",
    "takeshobo", "mag garden", "akita shoten", "shonen gahosha", "nihon bungeisha", "coamix",
    "gee-whiz", "suiseisha", "ascii media works", "ichijinsha", "project-h", "irodori", "eros comix",
];

// Parity with MANGA_CONCEPTS in src/lib/manga-detector.ts — keep the two lists identical.
const MANGA_CONCEPTS: &[&str] = &["manga", "shonen", "seinen", "shojo", "josei", "manhwa", "manhua", "webtoon", "tankobon", "doujinshi"];

fn re_year_paren() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\(\d{4}\)").unwrap())
}

/// Strips HTML tags (parity with formatItem's `.replace(/(<([^>]+)>)/gi, '')`).
fn strip_html_tags(s: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"<[^>]+>").unwrap());
    re.replace_all(s, "").to_string()
}

/// `isReleasedYet(storeDate, coverDate)` (utils.ts): store_date ≤ today; else cover_date ≤ today+45d
/// (cover dates run ~1-2 months ahead of release); else assume released. Unparseable dates → false,
/// mirroring `new Date("invalid") <= now`.
pub(crate) fn is_released_yet(store_date: Option<&str>, cover_date: Option<&str>) -> bool {
    use chrono::{NaiveDate, Utc};
    let today = Utc::now().date_naive();
    if let Some(sd) = store_date.filter(|s| !s.is_empty()) {
        return NaiveDate::parse_from_str(sd, "%Y-%m-%d").map(|d| d <= today).unwrap_or(false);
    }
    if let Some(cd) = cover_date.filter(|s| !s.is_empty()) {
        let buffer = today + chrono::Duration::days(45);
        return NaiveDate::parse_from_str(cd, "%Y-%m-%d").map(|d| d <= buffer).unwrap_or(false);
    }
    true
}

/// A `Value` rendered for string interpolation: strings as-is, numbers stringified, else empty.
fn value_to_display(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

/// Dedupe preserving insertion order, then take the first 3 (parity with `[...new Set(x)].slice(0,3)`).
fn dedup_take3(v: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    v.into_iter().filter(|x| seen.insert(x.clone())).take(3).collect()
}

/// True when `needle` appears in `haystack` as a whole word — bounded by string edges or non-ASCII-
/// alphanumeric characters — so a blocklist keyword like "love" doesn't match "lovely"/"glove", and
/// "man" doesn't match "manga". Both arguments must already be lowercased. Shared by the Anna's Archive
/// content filter (crate::discover::contains_word).
pub(crate) fn contains_word(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() { return false; }
    let hb = haystack.as_bytes();
    let nlen = needle.len();
    let mut from = 0;
    while let Some(rel) = haystack[from..].find(needle) {
        let i = from + rel;
        let before_ok = i == 0 || !hb[i - 1].is_ascii_alphanumeric();
        let after = i + nlen;
        let after_ok = after >= hb.len() || !hb[after].is_ascii_alphanumeric();
        if before_ok && after_ok { return true; }
        from = i + 1;
        if from >= haystack.len() { break; }
    }
    false
}

pub(crate) struct DiscoverConfig {
    pub(crate) cv_api_key: String,
    pub(crate) filter_enabled: bool,
    blocked_publishers: Vec<String>,
    blocked_keywords: Vec<String>,
    pub(crate) manga_filter_mode: String,
    allowed_manga_pubs: Vec<String>,
    manga_publishers: Vec<String>,
}

/// ComicVine's API, for the Discover fetch (a test points it at a local server).
const COMICVINE: &str = "https://comicvine.gamespot.com";

impl DiscoverConfig {
    /// beta.025: whether the filter reads an item's publisher or its volume's concepts - a blocked
    /// publisher, or a manga mode that hides some manga. Both come from the volume lookup, so an item
    /// whose volume ComicVine didn't describe can't be judged then, and is left out of the feed.
    fn judges_publishers(&self) -> bool {
        (self.filter_enabled && !self.blocked_publishers.is_empty())
            || matches!(self.manga_filter_mode.as_str(), "HIDE_ALL" | "ALLOWED_ONLY")
    }

    /// Blocklist portion shared by the ComicVine and Metron paths. Both args pre-lowercased;
    /// `haystack` is the keyword-scan text (title + synopsis).
    fn blocklist_allows(&self, pub_name: &str, haystack: &str) -> bool {
        if !self.filter_enabled { return true; }
        if !self.blocked_publishers.is_empty() && self.blocked_publishers.iter().any(|bp| contains_word(pub_name, bp)) {
            return false;
        }
        if !self.blocked_keywords.is_empty() && self.blocked_keywords.iter().any(|bk| contains_word(haystack, bk)) {
            return false;
        }
        true
    }

    /// Manga-mode portion shared by the ComicVine and Metron paths. Args pre-lowercased.
    fn manga_mode_allows(&self, is_manga: bool, pub_name: &str, name: &str) -> bool {
        if !is_manga { return true; }
        match self.manga_filter_mode.as_str() {
            "HIDE_ALL" => false,
            "ALLOWED_ONLY" => !self.allowed_manga_pubs.is_empty()
                && self.allowed_manga_pubs.iter().any(|amp| pub_name.contains(amp.as_str()) || name.contains(amp.as_str())),
            _ => true,
        }
    }

    /// Publisher/keyword blocklist + manga-mode filtering (parity with queue.ts `isValid`).
    /// `item` is issue-shaped: `volume.{publisher,name,concepts}` + top-level `deck`/`description`.
    /// The For-You builder (recommendations.rs) wraps a bare volume the same way so both feeds
    /// apply ONE filter.
    pub(crate) fn is_valid(&self, item: &Value) -> bool {
        let pub_name = item.pointer("/volume/publisher/name").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
        let vol_name = item.pointer("/volume/name").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
        let empty: Vec<Value> = Vec::new();
        let concepts = item.pointer("/volume/concepts").and_then(|v| v.as_array()).unwrap_or(&empty);

        // Scan the title + deck + (HTML-stripped) description: adult content often has an
        // innocuous title but an explicit synopsis, and all three fields are already fetched.
        let deck = item.get("deck").and_then(|v| v.as_str()).unwrap_or("");
        let desc = item.get("description").and_then(|v| v.as_str()).unwrap_or("");
        let haystack = format!("{} {} {}", vol_name, deck, strip_html_tags(desc)).to_lowercase();
        if !self.blocklist_allows(&pub_name, &haystack) {
            log::debug!("[Discover Sync Debug] Filtered out \"{}\" by publisher/keyword blocklist", vol_name);
            return false;
        }

        let is_manga = self.manga_publishers.iter().any(|mp| pub_name.contains(mp.as_str()))
            || concepts.iter().any(|c| {
                let n = c.get("name").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                MANGA_CONCEPTS.contains(&n.as_str())
            });
        if !self.manga_mode_allows(is_manga, &pub_name, &vol_name) {
            log::debug!("[Discover Sync Debug] Filtered out \"{}\" by manga mode {}", vol_name, self.manga_filter_mode);
            return false;
        }
        true
    }

    /// Metron-path filtering with the fields Metron actually supplies: no CV concepts, so the
    /// manga signal is publisher list + series genres (Metron has a literal "Manga" genre).
    /// Previously the Metron branch pushed every item unfiltered — the manga filter was CV-only.
    fn is_valid_metron(&self, publisher: &str, series_name: &str, desc: &str, genres: &[String]) -> bool {
        let pub_name = publisher.trim().to_lowercase();
        let name = series_name.trim().to_lowercase();
        let haystack = format!("{} {}", name, desc.to_lowercase());
        if !self.blocklist_allows(&pub_name, &haystack) {
            log::debug!("[Discover Sync Debug] Filtered out Metron \"{}\" by publisher/keyword blocklist", series_name);
            return false;
        }
        let is_manga = self.manga_publishers.iter().any(|mp| pub_name.contains(mp.as_str()))
            || genres.iter().any(|g| MANGA_CONCEPTS.contains(&g.to_lowercase().as_str()));
        if !self.manga_mode_allows(is_manga, &pub_name, &name) {
            log::debug!("[Discover Sync Debug] Filtered out Metron \"{}\" by manga mode {}", series_name, self.manga_filter_mode);
            return false;
        }
        true
    }

    /// Builds the cached ComicVine item (parity with queue.ts `formatItem`).
    fn format_item(item: &Value) -> Value {
        let deck = item.get("deck").and_then(|v| v.as_str()).unwrap_or("");
        let desc = if !deck.is_empty() {
            deck.to_string()
        } else if let Some(d) = item.get("description").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            let stripped = strip_html_tags(d);
            if stripped.chars().count() > 800 {
                format!("{}...", stripped.chars().take(800).collect::<String>())
            } else {
                stripped
            }
        } else {
            String::new()
        };
        let description = if desc.is_empty() { "No description available.".to_string() } else { desc };

        let mut writers = Vec::new();
        let mut artists = Vec::new();
        let mut cover_artists = Vec::new();
        if let Some(pc) = item.get("person_credits").and_then(|v| v.as_array()) {
            for p in pc {
                let role = p.get("role").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                let name = p.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if role.contains("writer") || role.contains("script") || role.contains("plot") || role.contains("story") { writers.push(name.clone()); }
                if role.contains("pencil") || role.contains("ink") || role.contains("artist") || role.contains("color") || role.contains("illustrator") { artists.push(name.clone()); }
                if role.contains("cover") { cover_artists.push(name); }
            }
        }

        let date_str = item.get("store_date").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
            .or_else(|| item.get("cover_date").and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
            .unwrap_or("");
        let year = date_str.split('-').next().filter(|s| !s.is_empty()).unwrap_or("????");
        let vol_name = item.pointer("/volume/name").and_then(|v| v.as_str()).unwrap_or("");

        json!({
            "id": item.get("id").cloned().unwrap_or(Value::Null),
            "volumeId": item.pointer("/volume/id").cloned().unwrap_or(Value::Null),
            "name": format!("{} #{}", vol_name, value_to_display(item.get("issue_number"))),
            "issueNumber": item.get("issue_number").cloned().unwrap_or(json!("")),
            "isReleased": is_released_yet(item.get("store_date").and_then(|v| v.as_str()), item.get("cover_date").and_then(|v| v.as_str())),
            "year": year,
            "publisher": item.pointer("/volume/publisher/name").cloned().unwrap_or(Value::Null),
            "image": item.pointer("/image/medium_url").cloned().unwrap_or(Value::Null),
            "description": description,
            "siteUrl": item.get("site_detail_url").cloned().unwrap_or(Value::Null),
            "writers": dedup_take3(writers),
            "artists": dedup_take3(artists),
            "coverArtists": dedup_take3(cover_artists),
            "metadataSource": "COMICVINE",
        })
    }

    /// Paginates ComicVine /api/issues/ for one sort order, enriching each item's volume with
    /// publisher+concepts (batched /api/volumes/), until 112 valid items or 15 API calls.
    async fn fetch_category(&self, pool: &sqlx::AnyPool, client: &Client, cv_base: &str, sort: &str) -> Result<Vec<Value>> {
        let mut valid_items: Vec<Value> = Vec::new();
        let mut offset = 0i64;
        let mut api_calls = 0;

        while valid_items.len() < 112 && api_calls < 15 {
            let offset_str = offset.to_string();
            let resp = client.get(format!("{cv_base}/api/issues/"))
                .query(&[
                    ("api_key", self.cv_api_key.as_str()),
                    ("format", "json"),
                    ("limit", "100"),
                    ("offset", offset_str.as_str()),
                    ("sort", sort),
                    ("field_list", "id,name,issue_number,store_date,cover_date,image,deck,description,volume,person_credits,site_detail_url"),
                ])
                .header("User-Agent", "Omnibus/1.0")
                .send().await.map_err(crate::comicvine_refusal::without_api_key)?;
            api_calls += 1;
            crate::api_usage::log(pool, "comicvine", "https://comicvine.gamespot.com/api/issues/").await;
            crate::comicvine_refusal::stop_on_rate_limit(pool, resp.status(), "Discover issues fetch").await?;
            // A failure names a 401/403 and, unlike reqwest's error_for_status, never carries the
            // request URL (it holds the api_key).
            if !resp.status().is_success() {
                return Err(crate::comicvine_refusal::cv_refusal_error(resp, "Discover issues fetch").await);
            }
            let data: Value = resp.json().await?;

            let mut items = data.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            if items.is_empty() { break; }
            offset += 100;

            // Distinct volume ids, insertion-ordered (parity with [...new Set(...)]).
            let vol_ids: Vec<i64> = {
                let mut seen = HashSet::new();
                items.iter()
                    .filter_map(|i| i.pointer("/volume/id").and_then(|v| v.as_i64()))
                    .filter(|id| seen.insert(*id))
                    .collect()
            };

            // beta.025: a volume lookup that fails fails the build, like an issues fetch that fails (the
            // last good feed stays). It used to be skipped - a rate limit's or an error page's body
            // read as no volumes - and every item on the page reached the feed with no publisher,
            // past the publisher blocklist and the manga mode.
            let mut volumes_map: HashMap<i64, Value> = HashMap::new();
            for chunk in vol_ids.chunks(50) {
                let vol_id_string = chunk.iter().map(|x| x.to_string()).collect::<Vec<_>>().join("|");
                let filter = format!("id:{}", vol_id_string);
                let vr = client.get(format!("{cv_base}/api/volumes/"))
                    .query(&[
                        ("api_key", self.cv_api_key.as_str()),
                        ("format", "json"),
                        ("filter", filter.as_str()),
                        ("field_list", "id,publisher,concepts"),
                    ])
                    .header("User-Agent", "Omnibus/1.0")
                    .send().await.map_err(crate::comicvine_refusal::without_api_key)?;
                api_calls += 1;
                crate::api_usage::log(pool, "comicvine", "https://comicvine.gamespot.com/api/volumes/").await;
                crate::comicvine_refusal::stop_on_rate_limit(pool, vr.status(), "Discover volumes fetch").await?;
                if !vr.status().is_success() {
                    return Err(crate::comicvine_refusal::cv_refusal_error(vr, "Discover volumes fetch").await);
                }
                let vd: Value = vr.json().await?;
                if let Some(results) = vd.get("results") {
                    let arr = if results.is_array() {
                        results.as_array().cloned().unwrap_or_default()
                    } else {
                        vec![results.clone()]
                    };
                    for v in arr {
                        if let Some(id) = v.get("id").and_then(|x| x.as_i64()) {
                            volumes_map.insert(id, v);
                        }
                    }
                }
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            }

            for item in items.iter_mut() {
                let vol = item.pointer("/volume/id").and_then(|v| v.as_i64()).and_then(|vid| volumes_map.get(&vid));
                match vol {
                    Some(vol) => {
                        if let Some(volume_obj) = item.get_mut("volume").and_then(|v| v.as_object_mut()) {
                            if let Some(pubv) = vol.get("publisher") { volume_obj.insert("publisher".to_string(), pubv.clone()); }
                            if let Some(con) = vol.get("concepts") { volume_obj.insert("concepts".to_string(), con.clone()); }
                        }
                    }
                    None if self.judges_publishers() => {
                        log::debug!("[Discover Sync Debug] Left out \"{}\": ComicVine didn't describe its volume, so its publisher can't be checked", item.get("name").and_then(|v| v.as_str()).unwrap_or(""));
                        continue;
                    }
                    None => {}
                }
                if self.is_valid(item) {
                    valid_items.push(Self::format_item(item));
                }
                if valid_items.len() == 112 { break; }
            }
            tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
        }
        Ok(valid_items)
    }
}

pub(crate) async fn upsert_setting(db: &Db, key: &str, value: &str) -> Result<()> {
    sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#)
        .bind(key)
        .bind(value)
        .execute(&db.pool)
        .await?;
    Ok(())
}

/// The Discover filter config + the raw settings map, from the database. Shared by the Discover
/// feed and the For-You (library-aware recommendations) builder so both apply the same
/// blocklists and manga mode. Fails when no ComicVine key is configured.
pub(crate) async fn load_discover_config(db: &Db) -> Result<(DiscoverConfig, HashMap<String, String>)> {
    // Load all settings into a map (parity with the config object).
    let rows = sqlx::query(r#"SELECT key, value FROM "SystemSetting""#).fetch_all(&db.pool).await?;
    let config: HashMap<String, String> = rows.iter()
        .map(|r| (r.get::<String, _>("key"), r.get::<String, _>("value")))
        .collect();
    let get = |k: &str| config.get(k).map(|s| s.as_str()).unwrap_or("");
    let split_lower = |s: &str| -> Vec<String> {
        s.split(',').map(|x| x.trim().to_lowercase()).filter(|x| !x.is_empty()).collect()
    };

    // Node requires a CV key up front regardless of source (queue.ts throws before the source branch).
    let cv_api_key = crate::secret_crypto::decrypt_setting(&db.pool, config.get("cv_api_key").cloned()).await
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("CV_API_KEY").ok().filter(|s| !s.is_empty()))
        .unwrap_or_default();
    if cv_api_key.is_empty() {
        anyhow::bail!("Missing ComicVine API Key");
    }

    let filter_enabled = get("filter_enabled") == "true";
    let manga_filter_mode = if get("discover_manga_filter_mode").is_empty() { "SHOW_ALL".to_string() } else { get("discover_manga_filter_mode").to_string() };
    let manga_publishers = if get("manga_publishers").is_empty() {
        DEFAULT_MANGA_PUBLISHERS.iter().map(|s| s.to_string()).collect()
    } else {
        split_lower(get("manga_publishers"))
    };

    // One filter config for BOTH source branches: the Metron path previously bypassed the
    // blocklists and manga mode entirely (they were ComicVine-only).
    let cfg = DiscoverConfig {
        cv_api_key,
        filter_enabled,
        blocked_publishers: split_lower(get("filter_publishers")),
        blocked_keywords: split_lower(get("filter_keywords")),
        manga_filter_mode,
        allowed_manga_pubs: split_lower(get("discover_manga_allowed_publishers")),
        manga_publishers,
    };
    Ok((cfg, config))
}

pub async fn run_discover_sync(db: Db) -> Result<(i32, String)> {
    let (cfg, config) = load_discover_config(&db).await?;
    let get = |k: &str| config.get(k).map(|s| s.as_str()).unwrap_or("");
    let primary_source = if get("primary_metadata_source").is_empty() { "COMICVINE" } else { get("primary_metadata_source") };
    let filter_enabled = cfg.filter_enabled;
    let manga_filter_mode = cfg.manga_filter_mode.clone();

    let client = Client::builder().user_agent(crate::metron_client::user_agent()).build()?;

    let (new_releases, popular): (Vec<Value>, Vec<Value>) = if primary_source == "METRON" {
        let Some(auth) = crate::metron_client::load_auth(&db.pool).await else {
            anyhow::bail!("Metron credentials missing for Discover Sync");
        };

        let thirty_days_ago = (chrono::Utc::now().date_naive() - chrono::Duration::days(30)).format("%Y-%m-%d").to_string();
        let mut next_url: Option<String> = Some(format!("https://metron.cloud/api/issue/?store_date_range_after={}", thirty_days_ago));
        let mut releases: Vec<Value> = Vec::new();
        let mut series_name_cache: HashMap<String, i64> = HashMap::new();

        // Every request goes through the shared Metron client, which paces from Metron's rate-limit
        // headers — no fixed sleeps here.
        while let Some(url) = next_url.clone() {
            if releases.len() >= 50 { break; }
            let mut list_req = crate::metron_client::MetronRequest::new(&url);
            list_req.use_cache = false;
            let res = match crate::metron_client::metron_get(&db, &client, &auth, list_req).await? {
                (200, body) => body,
                (status, _) => anyhow::bail!("Metron returned HTTP {} for the Discover list", status),
            };

            for item in res.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
                // Series id: prefer the nested object / series_id field.
                let mut parsed_series_id: Option<i64> = None;
                if let Some(series_obj) = item.get("series").filter(|v| v.is_object()) {
                    parsed_series_id = series_obj.get("id").and_then(|v| v.as_i64())
                        .or_else(|| series_obj.get("id").and_then(|v| v.as_str()).and_then(|s| s.parse().ok()));
                } else if let Some(sid) = item.get("series_id") {
                    parsed_series_id = sid.as_i64().or_else(|| sid.as_str().and_then(|s| s.parse().ok()));
                }

                let series_name: Option<String> = match item.get("series") {
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(Value::Object(o)) => o.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()),
                    _ => None,
                };

                // Resolve a missing series id via a cached name search (rate-limited).
                if parsed_series_id.is_none() {
                    if let Some(name) = &series_name {
                        let clean_name = re_year_paren().replace_all(name, "").trim().to_string();
                        if let Some(cached) = series_name_cache.get(&clean_name) {
                            parsed_series_id = if *cached == 0 { None } else { Some(*cached) };
                        } else {
                            let search_url = format!("https://metron.cloud/api/series/?name={}", urlencoding::encode(&clean_name));
                            match crate::metron_client::metron_get(&db, &client, &auth, crate::metron_client::MetronRequest::new(&search_url)).await {
                                Ok((200, sd)) => {
                                    let results = sd.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                                    if !results.is_empty() {
                                        let exact = results.iter().find(|s| {
                                            let n = s.get("name").or_else(|| s.get("series")).and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                                            n == clean_name.to_lowercase()
                                        });
                                        let chosen = exact.or_else(|| results.first());
                                        if let Some(c) = chosen {
                                            let id = c.get("id").and_then(|v| v.as_i64())
                                                .or_else(|| c.get("id").and_then(|v| v.as_str()).and_then(|s| s.parse().ok()));
                                            if let Some(idv) = id {
                                                parsed_series_id = Some(idv);
                                                series_name_cache.insert(clean_name.clone(), idv);
                                            }
                                        }
                                    } else {
                                        // Cache the miss so we don't re-query a bad name.
                                        series_name_cache.insert(clean_name.clone(), 0);
                                    }
                                }
                                // Metron has blocked us (a long 429, or the daily limit): stop the run.
                                Err(e) if e.to_string().contains("FATAL_RATE_LIMIT") => return Err(e),
                                _ => { series_name_cache.insert(clean_name.clone(), 0); }
                            }
                        }
                    }
                }

                let number_str = value_to_display(item.get("number"));
                let number_display = if number_str.is_empty() { "1".to_string() } else { number_str.clone() };
                let issue_number = if number_str.is_empty() { json!("1") } else { item.get("number").cloned().unwrap_or(json!("1")) };
                let store_date = item.get("store_date").and_then(|v| v.as_str());
                let cover_date = item.get("cover_date").and_then(|v| v.as_str());
                let year = store_date.filter(|s| !s.is_empty()).and_then(|s| s.split('-').next()).unwrap_or("????");
                let publisher = item.pointer("/publisher/name").and_then(|v| v.as_str())
                    .or_else(|| item.pointer("/series/publisher/name").and_then(|v| v.as_str()))
                    .unwrap_or("Metron");
                let series_display = series_name.clone().unwrap_or_else(|| "Unknown".to_string());
                let description = item.get("desc").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("No description available.");

                // Series genres when the payload carries them (objects with a name, or plain strings).
                let genres: Vec<String> = item.pointer("/series/genres").and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(|g| {
                        g.as_str().map(|s| s.to_string())
                            .or_else(|| g.get("name").and_then(|n| n.as_str()).map(|s| s.to_string()))
                    }).collect())
                    .unwrap_or_default();
                if !cfg.is_valid_metron(publisher, &series_display, description, &genres) {
                    continue;
                }

                releases.push(json!({
                    "id": item.get("id").cloned().unwrap_or(Value::Null),
                    "volumeId": parsed_series_id.unwrap_or(0),
                    "issueNumber": issue_number,
                    "isReleased": is_released_yet(store_date, cover_date),
                    "name": format!("{} #{}", series_display, number_display),
                    "year": year,
                    "publisher": publisher,
                    "image": item.get("image").cloned().unwrap_or(Value::Null),
                    "description": description,
                    "siteUrl": format!("https://metron.cloud/issue/{}/", value_to_display(item.get("id"))),
                    "metadataSource": "METRON",
                }));
            }

            next_url = res.get("next").and_then(|v| v.as_str()).map(|s| s.to_string());
        }

        (releases, Vec::new())
    } else {
        // Run both categories concurrently (parity with Promise.all). Either error fails the job.
        let (new_res, pop_res) = tokio::join!(
            cfg.fetch_category(&db.pool, &client, COMICVINE, "store_date:desc"),
            cfg.fetch_category(&db.pool, &client, COMICVINE, "cover_date:desc")
        );
        (new_res?, pop_res?)
    };

    upsert_setting(&db, "discover_cache_new", &serde_json::to_string(&new_releases)?).await?;
    upsert_setting(&db, "discover_cache_popular", &serde_json::to_string(&popular)?).await?;

    let count = (new_releases.len() + popular.len()) as i32;
    let message = format!(
        "Successfully rebuilt the Discover cache (New & Popular). Filter enabled: {}. Manga Mode: {}",
        filter_enabled, manga_filter_mode
    );
    Ok((count, message))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contains_word_respects_boundaries() {
        assert!(contains_word("adult swim", "adult"));
        assert!(contains_word("a hentai title", "hentai"));
        assert!(contains_word("young animal weekly", "young animal"));
        assert!(!contains_word("lovely glove", "love")); // substring, not a whole word
        assert!(!contains_word("manhattan", "man"));      // "man" must not match "manga"/"manhattan"
        assert!(!contains_word("anything", ""));
    }

    fn cfg(mode: &str, filter_enabled: bool) -> DiscoverConfig {
        DiscoverConfig {
            cv_api_key: "k".to_string(),
            filter_enabled,
            blocked_publishers: vec!["evil comics".to_string()],
            blocked_keywords: vec!["adult".to_string()],
            manga_filter_mode: mode.to_string(),
            allowed_manga_pubs: vec!["viz media".to_string()],
            manga_publishers: vec!["viz media".to_string(), "kodansha".to_string()],
        }
    }

    fn item(publisher: &str, vol_name: &str, concepts: &[&str]) -> Value {
        json!({
            "volume": {
                "id": 1,
                "name": vol_name,
                "publisher": { "name": publisher },
                "concepts": concepts.iter().map(|c| json!({"name": c})).collect::<Vec<_>>(),
            }
        })
    }

    #[test]
    fn is_valid_blocks_publishers_and_keywords_only_when_filter_on() {
        let c = cfg("SHOW_ALL", true);
        assert!(!c.is_valid(&item("Evil Comics Inc", "Hero", &[])));   // blocked publisher
        assert!(!c.is_valid(&item("Good", "Adult Swim", &[])));        // blocked keyword
        assert!(c.is_valid(&item("Good", "Hero", &[])));               // clean
        // With the filter off, the blocklist is ignored.
        let off = cfg("SHOW_ALL", false);
        assert!(off.is_valid(&item("Evil Comics Inc", "Adult", &[])));
    }

    #[test]
    fn is_valid_scans_deck_and_description_for_keywords() {
        let c = cfg("SHOW_ALL", true); // blocked_keywords = ["adult"]
        // Clean title, but the blocked keyword is in the (HTML) description -> filtered.
        let mut hit = item("Good", "Innocent Title", &[]);
        hit["description"] = json!("A perfectly <b>adult</b> themed synopsis.");
        assert!(!c.is_valid(&hit));
        // No blocked keyword in title/deck/description -> allowed.
        let mut clean = item("Good", "Innocent Title", &[]);
        clean["description"] = json!("A wholesome all-ages story.");
        assert!(c.is_valid(&clean));
    }

    #[test]
    fn is_valid_manga_modes() {
        // HIDE_ALL drops anything detected as manga (by publisher or concept).
        let hide = cfg("HIDE_ALL", false);
        assert!(!hide.is_valid(&item("VIZ Media", "Naruto", &[])));         // manga publisher
        assert!(!hide.is_valid(&item("Other", "X", &["Shonen"])));          // manga concept
        assert!(hide.is_valid(&item("Marvel", "Spider-Man", &[])));         // not manga

        // ALLOWED_ONLY keeps manga only from an allowed publisher; SHOW_ALL keeps everything.
        let allowed = cfg("ALLOWED_ONLY", false);
        assert!(allowed.is_valid(&item("VIZ Media", "Naruto", &[])));       // allowed manga pub
        assert!(!allowed.is_valid(&item("Kodansha", "AOT", &["seinen"])));  // manga, not allowed
        let show = cfg("SHOW_ALL", false);
        assert!(show.is_valid(&item("Kodansha", "AOT", &["seinen"])));
    }

    #[test]
    fn metron_items_respect_manga_mode_and_blocklists() {
        // The Metron branch used to push every item unfiltered — the Discover manga filter and
        // blocklists were ComicVine-only. is_valid_metron must apply the same rules using the
        // fields Metron actually has (publisher, series name, desc, series genres).
        let hide = cfg("HIDE_ALL", true);
        assert!(!hide.is_valid_metron("VIZ Media", "Naruto", "", &[]));                      // manga publisher
        assert!(!hide.is_valid_metron("Other Pub", "Some Series", "", &["Manga".into()]));   // Metron genre
        assert!(hide.is_valid_metron("Marvel", "Spider-Man", "", &["Super-Hero".into()]));   // western passes
        assert!(!hide.is_valid_metron("Evil Comics Inc", "Hero", "", &[]));                  // blocked publisher
        assert!(!hide.is_valid_metron("Marvel", "Innocent", "an adult story", &[]));         // blocked keyword in desc

        let allowed = cfg("ALLOWED_ONLY", false);
        assert!(allowed.is_valid_metron("VIZ Media", "Naruto", "", &[]));                    // allowed manga pub
        assert!(!allowed.is_valid_metron("Kodansha", "AOT", "", &["Manga".into()]));         // manga, not allowed

        let show = cfg("SHOW_ALL", false);
        assert!(show.is_valid_metron("Kodansha", "AOT", "", &[]));                           // SHOW_ALL keeps manga
        // Blocklist only applies when the content filter is enabled.
        assert!(show.is_valid_metron("Evil Comics Inc", "Hero", "", &[]));
    }

    #[test]
    fn manga_concepts_match_the_node_detector_list() {
        // Parity: manga-detector.ts includes tankobon/doujinshi; the Discover list had drifted.
        let hide = cfg("HIDE_ALL", false);
        assert!(!hide.is_valid(&item("Other", "X", &["Tankobon"])));
        assert!(!hide.is_valid(&item("Other", "X", &["Doujinshi"])));
    }

    #[test]
    fn format_item_builds_expected_shape() {
        let it = json!({
            "id": 42,
            "issue_number": "7",
            "store_date": "2000-01-15",
            "deck": "",
            "description": "<p>Hello <b>world</b></p>",
            "site_detail_url": "https://cv/issue/42",
            "image": { "medium_url": "http://img/m.jpg" },
            "volume": { "id": 9, "name": "Saga", "publisher": { "name": "Image" } },
            "person_credits": [
                {"role": "writer", "name": "BKV"},
                {"role": "Plot", "name": "BKV"},
                {"role": "penciller", "name": "Fiona"},
                {"role": "Cover", "name": "Fiona"}
            ]
        });
        let out = DiscoverConfig::format_item(&it);
        assert_eq!(out["name"], "Saga #7");
        assert_eq!(out["volumeId"], 9);
        assert_eq!(out["year"], "2000");
        assert_eq!(out["isReleased"], true);                 // 2000 is in the past
        assert_eq!(out["description"], "Hello world");       // HTML stripped
        assert_eq!(out["writers"], json!(["BKV"]));          // deduped
        assert_eq!(out["artists"], json!(["Fiona"]));
        assert_eq!(out["coverArtists"], json!(["Fiona"]));
        assert_eq!(out["metadataSource"], "COMICVINE");
    }

    #[test]
    fn released_logic_matches_node() {
        assert!(is_released_yet(Some("2000-01-01"), None));        // past store date
        assert!(!is_released_yet(Some("2999-01-01"), None));       // future store date
        assert!(!is_released_yet(Some("not-a-date"), None));       // unparseable → false
        assert!(is_released_yet(None, Some("2000-01-01")));        // past cover date
        assert!(!is_released_yet(None, Some("2999-01-01")));       // far-future cover date
        assert!(is_released_yet(None, None));                      // no dates → assume out
    }

    #[test]
    fn dedup_take3_preserves_order_and_caps() {
        let v = vec!["a".into(), "b".into(), "a".into(), "c".into(), "d".into()];
        assert_eq!(dedup_take3(v), vec!["a", "b", "c"]);
    }

    // beta.025: Discover's volume lookup is read like its issues fetch - a rate limit marks the flag and
    // fails the build, any other failure fails it - and an item whose volume ComicVine didn't describe
    // is left out whenever the filter needs its publisher.
    fn discover_cfg(filter_enabled: bool, blocked: &[&str], manga_mode: &str) -> DiscoverConfig {
        DiscoverConfig {
            cv_api_key: "KEY".to_string(),
            filter_enabled,
            blocked_publishers: blocked.iter().map(|s| s.to_string()).collect(),
            blocked_keywords: Vec::new(),
            manga_filter_mode: manga_mode.to_string(),
            allowed_manga_pubs: Vec::new(),
            manga_publishers: Vec::new(),
        }
    }

    /// A local ComicVine: one page of three issues (volumes 10, 20, 30) answered with `issues_status`, and
    /// a volume lookup answered with `volumes_status` - describing volumes 10 (Marvel) and 20 (Blocked
    /// Press) only.
    async fn discover_comicvine(issues_status: u16, volumes_status: u16) -> String {
        use axum::{extract::Query, http::StatusCode, routing::get, Router};
        let app = Router::new()
            .route("/api/issues/", get(move |Query(q): Query<HashMap<String, String>>| async move {
                let results = if q.get("offset").map(String::as_str) == Some("0") {
                    json!([
                        {"id": 1, "issue_number": "1", "volume": {"id": 10, "name": "Alpha"}},
                        {"id": 2, "issue_number": "1", "volume": {"id": 20, "name": "Beta"}},
                        {"id": 3, "issue_number": "1", "volume": {"id": 30, "name": "Gamma"}},
                    ])
                } else {
                    json!([])
                };
                (StatusCode::from_u16(issues_status).unwrap(), axum::Json(json!({ "results": results })))
            }))
            .route("/api/volumes/", get(move || async move {
                let body = json!({ "results": [
                    {"id": 10, "publisher": {"name": "Marvel"}},
                    {"id": 20, "publisher": {"name": "Blocked Press"}},
                ] });
                (StatusCode::from_u16(volumes_status).unwrap(), axum::Json(body))
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        base
    }

    async fn discover_pool() -> sqlx::AnyPool {
        sqlx::any::install_default_drivers();
        let pool = sqlx::any::AnyPoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#).execute(&pool).await.unwrap();
        pool
    }

    fn names(items: &[Value]) -> Vec<String> {
        items.iter().map(|i| i["name"].as_str().unwrap_or("").to_string()).collect()
    }

    #[tokio::test]
    async fn a_rate_limited_volume_lookup_marks_it_and_fails_the_build() {
        let (base, pool) = (discover_comicvine(200, 420).await, discover_pool().await);

        let err = discover_cfg(true, &["blocked press"], "SHOW_ALL")
            .fetch_category(&pool, &Client::new(), &base, "store_date:desc").await.unwrap_err().to_string();

        assert_eq!(err, "ComicVine rate limited (429/420) on Discover volumes fetch");
        let flag: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'cv_rate_limit_time'"#)
            .fetch_optional(&pool).await.unwrap();
        assert!(flag.is_some());
    }

    #[tokio::test]
    async fn a_rate_limited_issues_fetch_marks_it_too() {
        let (base, pool) = (discover_comicvine(420, 200).await, discover_pool().await);

        let err = discover_cfg(false, &[], "SHOW_ALL")
            .fetch_category(&pool, &Client::new(), &base, "store_date:desc").await.unwrap_err().to_string();

        assert_eq!(err, "ComicVine rate limited (429/420) on Discover issues fetch");
        let flag: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'cv_rate_limit_time'"#)
            .fetch_optional(&pool).await.unwrap();
        assert!(flag.is_some());
    }

    #[tokio::test]
    async fn a_failed_volume_lookup_fails_the_build_instead_of_letting_the_page_through() {
        let (base, pool) = (discover_comicvine(200, 500).await, discover_pool().await);

        let err = discover_cfg(false, &[], "SHOW_ALL")
            .fetch_category(&pool, &Client::new(), &base, "store_date:desc").await.unwrap_err().to_string();

        assert!(err.contains("Discover volumes fetch"), "{err}");
        assert!(!err.contains("KEY"), "{err}");
    }

    #[tokio::test]
    async fn an_issue_whose_volume_was_not_described_is_left_out_only_when_the_filter_needs_its_publisher() {
        let base = discover_comicvine(200, 200).await;
        let pool = discover_pool().await;
        let client = Client::new();

        let blocking = discover_cfg(true, &["blocked press"], "SHOW_ALL");
        let hiding_manga = discover_cfg(false, &[], "HIDE_ALL");
        let open = discover_cfg(false, &[], "SHOW_ALL");
        let keywords_only = discover_cfg(true, &[], "SHOW_ALL");
        let (a, b, c, d) = tokio::join!(
            blocking.fetch_category(&pool, &client, &base, "store_date:desc"),
            hiding_manga.fetch_category(&pool, &client, &base, "store_date:desc"),
            open.fetch_category(&pool, &client, &base, "store_date:desc"),
            keywords_only.fetch_category(&pool, &client, &base, "store_date:desc"),
        );

        assert_eq!(names(&a.unwrap()), ["Alpha #1"]);
        assert_eq!(names(&b.unwrap()), ["Alpha #1", "Beta #1"]);
        assert_eq!(names(&c.unwrap()), ["Alpha #1", "Beta #1", "Gamma #1"]);
        assert_eq!(names(&d.unwrap()), ["Alpha #1", "Beta #1", "Gamma #1"]);
    }
}
