mod api_usage;
mod book_type;
mod converter;
mod db;
mod scanner;
mod metadata;
mod attached_volumes;
mod prowlarr;
mod search_engine;
mod getcomics;
mod clearance;
mod rate_limiter;
mod metadata_writer;
mod watched_sync;
mod naming;
mod backup;
mod diagnostics;
mod manga_detector;
mod manga_info;
mod manga_type;
mod manga_verdict;
mod matcher;
mod metadata_cache;
mod metron_client;
mod engine_config;
mod discover;
mod recommendations;
mod comicvine_refusal;
mod coverage;
mod file_added;
mod monitor;
mod panels;
mod panel_cache;
mod download;
mod log_forward;
mod renamer;
mod secret_crypto;
mod service_pause;
mod server_paths;
mod walk;
mod refill;

use axum::{routing::{get, post}, Router, Json, extract::{State, Request}, http::{StatusCode, header}, middleware::{self, Next}, response::Response};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use sqlx::Row;
use std::sync::{Arc, OnceLock};

/// Process-wide reqwest clients, built once and reused. Rebuilding a `Client` per request re-creates
/// the TLS config, DNS cache, and connection pool every time; sharing one keeps HTTP keep-alive alive
/// across calls to the same host. `reqwest::Client` is `Arc`-backed, so `.clone()` is cheap and shares
/// the underlying pool. `browser_http_client` carries a browser User-Agent (GetComics/Cloudflare).
pub(crate) fn shared_http_client() -> reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| reqwest::Client::builder().build().expect("build shared reqwest client"))
        .clone()
}

pub(crate) fn browser_http_client() -> reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            // Complete browser UA — the old value stopped mid-token at AppleWebKit/537.36 (no
            // Chrome/ or Safari/ suffix), a bot-fingerprint signature that invited challenges.
            // Keep in sync with download.rs DEFAULT_UA.
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36")
            .build()
            .expect("build browser reqwest client")
    })
    .clone()
}

#[derive(Deserialize)]
struct RepackRequest {
    series_ids: Vec<String>,
}

#[derive(Deserialize)]
struct ScanRequest {
    library_id: String,
    library_path: String,
    // Targeted scan (beta.024): crawl only this subtree and skip the global ghost cleanup.
    #[serde(default)]
    specific_path: Option<String>,
}

#[derive(Deserialize)]
struct MetadataRequest {
    series_ids: Option<Vec<String>>,
    /// A person asked for per-issue Metron credits on this refresh (the Refresh button's ask).
    #[serde(default)]
    fetch_credits: bool,
    /// #251: the Smart Matcher's "write to file" choice for this sync; absent = the setting decides.
    #[serde(default)]
    write_comicinfo: Option<bool>,
}

#[derive(Deserialize)]
struct CbrSweepRequest {
    #[serde(default)]
    issue_id: Option<String>,
}

#[derive(Deserialize)]
struct AutomationRequest {
    request_id: String,
    name: String,
    year: Option<String>,
    is_manga: Option<bool>,
    skip_indexers: Option<bool>,
    // Blocklist of previously-failed releases (title / download URL / GUID / info-hash) to skip
    // (parity with automation.ts failedItems, forwarded from the Request's failedLinks).
    #[serde(default)]
    failed_links: Option<Vec<String>>,
    // Pack isolation (beta.035): true when the matched series has ZERO downloaded issues, so bulk
    // packs are worth grabbing; false suppresses packs even when globally enabled. Computed by
    // queue.ts alongside the dynamic-year lookup (parity with automation.ts allowPacksForThisRequest).
    #[serde(default)]
    allow_packs: Option<bool>,
    // The ORIGINAL series year (pack queries search against this; `year` is the dynamic,
    // possibly issue-release-overridden year used for issue queries).
    #[serde(default)]
    series_year: Option<String>,
}

#[derive(Deserialize)]
struct InteractiveSearchQuery {
    query: String,
    year: Option<String>,
    is_manga: Option<bool>,
}

#[derive(Serialize)]
struct SearchResponse {
    success: bool,
    best_match: Option<prowlarr::ProwlarrResult>,
    stall_for_review: bool,
    // Human-readable reason for a stall_for_review, shown in the admin alert (e.g. multi-edition vs
    // multi-pack ambiguity need different guidance). None → Node falls back to its generic message.
    #[serde(skip_serializing_if = "Option::is_none")]
    stall_reason: Option<String>,
    // A GetComics match was found but resolved to no enabled hoster, and no indexer release was
    // available either: the link is held for human pickup (parity with automation.ts MANUAL_DDL).
    #[serde(skip_serializing_if = "Option::is_none")]
    manual_ddl: Option<ManualDdl>,
    // Ranked DDL links for the matched GetComics article (one per hoster, best first). Node tries them
    // in order at download time, falling back to the next hoster if one fails. Empty for torrents/usenet.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    ddl_candidates: Vec<DdlCandidate>,
    // Nothing downloadable anywhere: what each source did, as one line ("GetComics: nothing found ·
    // Prowlarr: 12 results, none matched"). Node keeps it as the request's note (beta.008).
    #[serde(skip_serializing_if = "Option::is_none")]
    search_note: Option<String>,
    // beta.057: nothing found while GetComics was rate limiting us (it wasn't searched): when its pause ends
    // (epoch ms). Node keeps the request waiting and searches it again then, instead of parking it NOT_FOUND.
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_at: Option<i64>,
}

#[derive(Serialize)]
struct ManualDdl {
    url: String,
    name: String,
}

#[derive(Serialize)]
struct DdlCandidate {
    url: String,
    hoster: String,
    // #209: the hoster came from the button's label and `url` is GetComics' /dls/ redirect — Node
    // follows it (POST /api/getcomics/resolve) before the hoster's resolver sees a URL.
    via_redirect: bool,
}

#[derive(Serialize)]
struct InteractiveResponse {
    prowlarr: Vec<prowlarr::ProwlarrResult>,
    getcomics: Vec<prowlarr::ProwlarrResult>,
}

struct AppState {
    // The runtime-selected (Postgres/SQLite) database — see src/db.rs.
    db: db::Db,
    limiter: Arc<rate_limiter::RateLimiter>,
    // Shared secret (Node's NEXTAUTH_SECRET) required in the X-Internal-Secret header on every
    // request. `None` when unset → endpoints are open (dev/localhost); a startup warning is logged.
    internal_secret: Option<String>,
}

/// Known throwaway secrets shipped in the example compose files. Treated as "no secret configured"
/// so a deployer who never overrode them cannot run with a value that is public in the repo.
pub(crate) fn is_placeholder_secret(s: &str) -> bool {
    let l = s.to_ascii_lowercase();
    l.contains("change_me") || l.contains("change_this")
}

/// True when the engine's bind address is reachable beyond the local host (0.0.0.0, ::, or a LAN
/// IP). Loopback (127.0.0.1 / ::1 / localhost) is treated as host-only.
fn is_network_exposed(bind_addr: &str) -> bool {
    let host = bind_addr.rsplit_once(':').map(|(h, _)| h).unwrap_or(bind_addr);
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<std::net::IpAddr>() {
        Ok(ip) => !ip.is_loopback(),
        Err(_) => !host.eq_ignore_ascii_case("localhost"),
    }
}

/// Constant-time comparison of the internal-auth secret, so a match position can't be inferred from
/// response timing. (Length mismatch short-circuits — acceptable for a fixed-length secret.)
fn secrets_match(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod auth_tests {
    use super::*;

    #[test]
    fn placeholder_secrets_are_rejected() {
        assert!(is_placeholder_secret("change_me_to_a_long_random_string"));
        assert!(is_placeholder_secret("change_this_to_a_random_secure_string_123!"));
        assert!(is_placeholder_secret("CHANGE_ME")); // case-insensitive
        assert!(is_placeholder_secret("prefix_change_this_suffix"));
        assert!(!is_placeholder_secret("a-genuinely-random-48-char-secret-xyz123"));
        assert!(!is_placeholder_secret(""));
    }

    #[test]
    fn network_exposure_detects_non_loopback_binds() {
        // Loopback / host-only — safe to run without a secret.
        assert!(!is_network_exposed("127.0.0.1:8000"));
        assert!(!is_network_exposed("[::1]:8000"));
        assert!(!is_network_exposed("localhost:8000"));
        // Reachable off-host — must have a real secret (engine fails closed otherwise).
        assert!(is_network_exposed("0.0.0.0:8000"));
        assert!(is_network_exposed("[::]:8000"));
        assert!(is_network_exposed("192.168.1.50:8000"));
        assert!(is_network_exposed("10.0.0.5:8000"));
    }

    #[test]
    fn secret_compare_is_exact_and_length_safe() {
        assert!(secrets_match("hunter2hunter2hunter2", "hunter2hunter2hunter2"));
        assert!(!secrets_match("hunter2", "hunter3"));
        assert!(!secrets_match("short", "longer-value")); // differing lengths must not panic
        assert!(secrets_match("", ""));
        assert!(!secrets_match("x", ""));
    }
}

#[cfg(test)]
mod search_note_tests {
    use super::*;

    // beta.008: a search that finds nothing answers WHY, source by source. Only Prowlarr is in the
    // source order and it isn't configured, so the search returns at once without touching a network.
    #[tokio::test]
    async fn a_search_that_finds_nothing_says_what_each_source_did() {
        let base = std::env::temp_dir().join(format!("omnibus_search_note_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let db_file = base.join("s.db");
        std::fs::File::create(&db_file).unwrap();
        let db = db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        sqlx::query(r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('search_source_priority', '["prowlarr"]')"#).execute(&db.pool).await.unwrap();
        let state = Arc::new(AppState { db, limiter: Arc::new(rate_limiter::RateLimiter::new()), internal_secret: None });
        let payload: AutomationRequest = serde_json::from_value(serde_json::json!({ "name": "Zzqx Probe #1", "request_id": "req_probe" })).unwrap();

        let Json(answer) = handle_search(State(state), Json(payload)).await;

        assert!(!answer.success);
        assert_eq!(answer.search_note.as_deref(), Some("Prowlarr: nothing found · GetComics: off"));
        let _ = std::fs::remove_dir_all(&base);
    }
}

#[cfg(test)]
mod scan_lock_tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    const LOCK: &str = "LIBRARY_SCAN_lib1";

    async fn scan_db(tag: &str) -> (db::Db, PathBuf) {
        let base = std::env::temp_dir().join(format!("omnibus_scan_lock_{}_{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let db_file = base.join("s.db");
        std::fs::File::create(&db_file).unwrap();
        let db = db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        // Prisma's SQLite columns: DateTime = INTEGER epoch-ms (what now_expr() writes).
        sqlx::query(r#"CREATE TABLE "JobLock" (id TEXT PRIMARY KEY, "lockedAt" INTEGER NOT NULL)"#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "JobLog" (id TEXT PRIMARY KEY, "jobType" TEXT NOT NULL, status TEXT NOT NULL, "relatedItem" TEXT, "durationMs" INTEGER, attempts INTEGER NOT NULL DEFAULT 1, message TEXT, "createdAt" INTEGER NOT NULL)"#)
            .execute(&db.pool).await.unwrap();
        (db, base)
    }

    async fn locks(db: &db::Db) -> i64 {
        sqlx::query_scalar::<_, i64>(r#"SELECT COUNT(*) FROM "JobLock""#).fetch_one(&db.pool).await.unwrap()
    }

    async fn failed_scan_logs(db: &db::Db) -> Vec<String> {
        sqlx::query_scalar::<_, String>(r#"SELECT message FROM "JobLog" WHERE "jobType" = 'LIBRARY_SCAN' AND status = 'FAILED'"#)
            .fetch_all(&db.pool).await.unwrap()
    }

    async fn flagging_scan(ran: Arc<AtomicBool>) -> anyhow::Result<()> {
        ran.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// #278's panic, reproduced: a str slice cut inside "á".
    async fn panicking_scan() -> anyhow::Result<()> {
        let name = String::from("Pá 01.cbz");
        std::hint::black_box(&name[..2]);
        Ok(())
    }

    // #278: a scan that panicked never reached its lock release, so every scan of that library was
    // skipped as "already in progress" for the next 10 minutes - and with the bad file still there,
    // the next scan to get in panicked again. Now the crash is logged and the lock let go at once.
    #[tokio::test]
    async fn a_scan_that_panics_lets_go_of_its_lock_and_logs_the_crash() {
        let (db, base) = scan_db("panic").await;

        assert_eq!(run_locked_scan(&db, LOCK, "/comics", panicking_scan()).await, ScanRun::Crashed);

        assert_eq!(locks(&db).await, 0, "the crashed scan's lock is released at once");
        let logged = failed_scan_logs(&db).await;
        assert_eq!(logged.len(), 1, "{logged:?}");
        assert!(logged[0].starts_with("Library scan crashed") && logged[0].contains("not a char boundary"), "{logged:?}");

        // The next scan of that library runs straight away.
        let ran = Arc::new(AtomicBool::new(false));
        assert_eq!(run_locked_scan(&db, LOCK, "/comics", flagging_scan(ran.clone())).await, ScanRun::Finished);
        assert!(ran.load(Ordering::SeqCst));
        assert_eq!(locks(&db).await, 0);
        assert_eq!(failed_scan_logs(&db).await.len(), 1, "a finished scan logs no failure");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn a_scan_that_fails_lets_go_of_its_lock_and_logs_the_error() {
        let (db, base) = scan_db("error").await;

        let outcome = run_locked_scan(&db, LOCK, "/comics", async { Err(anyhow::anyhow!("library root unreachable")) }).await;

        assert_eq!(outcome, ScanRun::Failed);
        assert_eq!(locks(&db).await, 0);
        let logged = failed_scan_logs(&db).await;
        assert_eq!(logged.len(), 1, "{logged:?}");
        assert!(logged[0].starts_with("Library scan failed") && logged[0].contains("library root unreachable"), "{logged:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn a_running_scan_keeps_its_lock_and_a_second_one_is_skipped() {
        let (db, base) = scan_db("held").await;
        sqlx::query(sqlx::AssertSqlSafe(format!(r#"INSERT INTO "JobLock" (id, "lockedAt") VALUES ($1, {})"#, db.now_expr())))
            .bind(LOCK).execute(&db.pool).await.unwrap();

        let ran = Arc::new(AtomicBool::new(false));
        assert_eq!(run_locked_scan(&db, LOCK, "/comics", flagging_scan(ran.clone())).await, ScanRun::Skipped);
        assert!(!ran.load(Ordering::SeqCst), "the second scan never starts");
        assert_eq!(locks(&db).await, 1, "the running scan's lock stays put");
        assert!(failed_scan_logs(&db).await.is_empty());

        // Another library isn't held up by it.
        let other = Arc::new(AtomicBool::new(false));
        assert_eq!(run_locked_scan(&db, "LIBRARY_SCAN_lib2", "/manga", flagging_scan(other.clone())).await, ScanRun::Finished);
        assert!(other.load(Ordering::SeqCst));
        assert_eq!(locks(&db).await, 1);
        let _ = std::fs::remove_dir_all(&base);
    }

    // beta.071: a scan that runs longer than its lock lasts keeps the lock fresh, so a second one of the same
    // library isn't started beside it. The scan here ages its own lock past the ten minutes, then goes on.
    #[tokio::test]
    async fn a_long_scan_keeps_its_lock_fresh() {
        let (db, base) = scan_db("long").await;
        let scanning = db.clone();
        let long_scan = async move {
            sqlx::query(sqlx::AssertSqlSafe(format!(r#"UPDATE "JobLock" SET "lockedAt" = {} - 660000"#, scanning.now_expr()))).execute(&scanning.pool).await?;
            tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
            Ok(())
        };
        let first = { let db = db.clone(); tokio::spawn(async move { run_locked_scan_refreshing(&db, LOCK, "/comics", long_scan, std::time::Duration::from_millis(100)).await }) };
        tokio::time::sleep(std::time::Duration::from_millis(900)).await;
        let ran = Arc::new(AtomicBool::new(false));
        assert_eq!(run_locked_scan(&db, LOCK, "/comics", flagging_scan(ran.clone())).await, ScanRun::Skipped);
        assert!(!ran.load(Ordering::SeqCst), "the second scan never starts");
        assert_eq!(first.await.unwrap(), ScanRun::Finished);
        assert_eq!(locks(&db).await, 0, "and the lock is let go at the end");
        assert!(SCAN_LOCK_REFRESH.as_secs() * 3 < 600, "refreshed well before the ten minutes are over");
        let _ = std::fs::remove_dir_all(&base);
    }

    // #283: a scan lock left by the previous engine process is cleared at start-up; other locks stay.
    #[tokio::test]
    async fn engine_start_clears_only_library_scan_locks() {
        let (db, base) = scan_db("startup").await;
        for id in [LOCK, "LIBRARY_SCAN_lib2", "LIBRARYXSCANXlib3", "METADATA_SYNC", "library_scan_x"] {
            sqlx::query(sqlx::AssertSqlSafe(format!(r#"INSERT INTO "JobLock" (id, "lockedAt") VALUES ($1, {})"#, db.now_expr())))
                .bind(id).execute(&db.pool).await.unwrap();
        }

        assert_eq!(clear_stale_scan_locks(&db).await, 2);
        let left: Vec<String> = sqlx::query_scalar(r#"SELECT id FROM "JobLock" ORDER BY id"#).fetch_all(&db.pool).await.unwrap();
        assert_eq!(left, ["LIBRARYXSCANXlib3", "METADATA_SYNC", "library_scan_x"]);

        // The library whose lock was left behind scans straight away.
        let ran = Arc::new(AtomicBool::new(false));
        assert_eq!(run_locked_scan(&db, LOCK, "/comics", flagging_scan(ran.clone())).await, ScanRun::Finished);
        assert!(ran.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn a_lock_older_than_ten_minutes_is_taken_over() {
        let (db, base) = scan_db("stale").await;
        // SQLite's now_expr() is epoch-ms: 11 minutes ago.
        sqlx::query(sqlx::AssertSqlSafe(format!(r#"INSERT INTO "JobLock" (id, "lockedAt") VALUES ($1, {} - 660000)"#, db.now_expr())))
            .bind(LOCK).execute(&db.pool).await.unwrap();

        let ran = Arc::new(AtomicBool::new(false));
        assert_eq!(run_locked_scan(&db, LOCK, "/comics", flagging_scan(ran.clone())).await, ScanRun::Finished);
        assert!(ran.load(Ordering::SeqCst));
        assert_eq!(locks(&db).await, 0);
        let _ = std::fs::remove_dir_all(&base);
    }
}

#[cfg(test)]
mod version_tests {
    use super::*;

    #[test]
    fn resolve_version_prefers_baked_file_else_dev() {
        // A real baked version is reported as a release.
        assert_eq!(resolve_version(Some("1.1.0-beta.041".into())), ("1.1.0-beta.041".to_string(), true));
        // Trailing whitespace/newline from the build-time write is trimmed.
        assert_eq!(resolve_version(Some("1.1.0-beta.041\n".into())), ("1.1.0-beta.041".to_string(), true));
        // Blank or missing file -> crate version, flagged as a dev build so drift detection is skipped.
        assert!(!resolve_version(Some(String::new())).1);
        assert!(!resolve_version(Some("  \n".into())).1);
        assert!(!resolve_version(None).1);
    }

    #[test]
    fn internal_auth_decision_matrix() {
        // No secret configured (loopback dev bind): open regardless of what the caller sends.
        assert!(internal_auth_ok(None, None));
        assert!(internal_auth_ok(Some("whatever"), None));
        // Secret configured: missing or wrong header is refused, exact match passes.
        assert!(internal_auth_ok(Some("s3cret"), Some("s3cret")));
        assert!(!internal_auth_ok(None, Some("s3cret")));
        assert!(!internal_auth_ok(Some("wrong"), Some("s3cret")));
        assert!(!internal_auth_ok(Some(""), Some("s3cret")));
    }

    #[tokio::test]
    async fn auth_health_acknowledges() {
        // The endpoint's value is WHERE it sits (behind require_internal_auth); the body is a
        // constant ack the Node health check treats as "handshake verified".
        let Json(v) = handle_auth_health().await;
        assert_eq!(v["ok"], true);
    }
}

/// Pure decision core of `require_internal_auth`, split out so the accept/reject matrix is
/// unit-testable without an axum harness. No configured secret = open (the engine refuses to start
/// non-loopback without one, so this only ever applies to a loopback dev bind); with a secret, the
/// header must be present and match in constant time.
fn internal_auth_ok(provided: Option<&str>, configured: Option<&str>) -> bool {
    match configured {
        None => true,
        Some(secret) => provided.map(|p| secrets_match(p, secret)).unwrap_or(false),
    }
}

/// Authenticates Node→engine calls with the shared NEXTAUTH_SECRET (X-Internal-Secret header),
/// mirroring Node's /api/internal/notify guard in reverse. The engine refuses to START without a
/// real secret when bound to a non-loopback address (see `run`), so this skip path only applies to a
/// loopback-only dev bind, where the endpoints aren't reachable off-host anyway.
async fn require_internal_auth(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let provided = req.headers().get("x-internal-secret").and_then(|v| v.to_str().ok());
    if !internal_auth_ok(provided, state.internal_secret.as_deref()) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(next.run(req).await)
}

/// Parse an octal UMASK env value ("000", "002", "0022", ...). None = unset/invalid → leave the
/// process umask alone (today's behavior). Shared shape with the Node side (instrumentation.ts).
#[cfg_attr(not(unix), allow(dead_code))] // only the unix build applies it; tests run everywhere
fn parse_umask(raw: &str) -> Option<u32> {
    let t = raw.trim();
    if t.is_empty() || t.len() > 4 || !t.chars().all(|c| ('0'..='7').contains(&c)) {
        return None;
    }
    u32::from_str_radix(t, 8).ok()
}

/// #199: honor the *arr-convention UMASK env var before anything touches disk, so every file and
/// folder the engine creates (converted CBZs, embedded archives, folder covers, backups) gets the
/// operator's chosen default modes. The engine container runs as root; without this its new entries
/// are 0755/0644 — read-only for every other account on shared storage.
#[cfg(unix)]
fn apply_umask_from_env() {
    if let Some(mask) = std::env::var("UMASK").ok().as_deref().and_then(parse_umask) {
        // SAFETY: umask(2) only swaps the process file-mode creation mask; no memory is involved.
        // The cast looks redundant on linux-gnu (mode_t = u32) but mode_t is u16 elsewhere (musl, mac).
        #[allow(clippy::unnecessary_cast)]
        unsafe { libc::umask(mask as libc::mode_t) };
        log::info!(
            "[boot] UMASK={:03o} applied — new files default to {:o}, new folders to {:o}",
            mask, 0o666 & !mask, 0o777 & !mask
        );
    }
}

#[cfg(test)]
mod umask_tests {
    use super::parse_umask;

    #[test]
    fn parses_valid_octal_with_whitespace() {
        assert_eq!(parse_umask("000"), Some(0));
        assert_eq!(parse_umask("002"), Some(0o2));
        assert_eq!(parse_umask("022"), Some(0o22));
        assert_eq!(parse_umask("0022"), Some(0o22));
        assert_eq!(parse_umask(" 077 "), Some(0o77));
    }

    #[test]
    fn rejects_unset_and_garbage() {
        assert_eq!(parse_umask(""), None);
        assert_eq!(parse_umask("   "), None);
        assert_eq!(parse_umask("8"), None);   // not octal
        assert_eq!(parse_umask("abc"), None);
        assert_eq!(parse_umask("00000"), None); // longer than a mode
        assert_eq!(parse_umask("0o22"), None);
    }
}

/// Stack size for rayon's threads (#282). Rust's default is 2 MiB, and jobs on this pool run on top of
/// one another while a thread waits (walks started side by side, a conversion's pages). It's reserved
/// address space: memory is only used as the stack grows.
const RAYON_STACK_BYTES: usize = 8 * 1024 * 1024;

/// Rayon's global pool: the converter's page jobs and jwalk's directory reads run on it. Its threads
/// are named so a crash on one says which pool it was (#282 only got `thread '<unknown>'`).
fn rayon_pool_builder(threads: usize) -> rayon::ThreadPoolBuilder {
    rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .thread_name(|i| format!("omnibus-rayon-{i}"))
        .stack_size(RAYON_STACK_BYTES)
}

#[cfg(test)]
mod rayon_pool_tests {
    use super::*;

    // #282: the engine died with `thread '<unknown>' (26) has overflowed its stack` - an unnamed thread
    // of this pool (its 24 threads are the first the engine creates after start-up).

    #[test]
    fn the_pool_names_its_threads() {
        let pool = rayon_pool_builder(2).build().unwrap();
        let name = pool.install(|| std::thread::current().name().map(str::to_owned));
        let name = name.expect("a crash on this pool says which thread it was");
        assert!(name.starts_with("omnibus-rayon-"), "{name}");
    }

    /// Recurses until the stack is `bytes` below `top` (measured, so debug and release builds use the
    /// same amount whatever their frame sizes). Each frame stays in use across the call below it, so
    /// the recursion can't be turned into a loop.
    #[inline(never)]
    fn use_stack(top: usize, bytes: usize) -> u64 {
        let frame = std::hint::black_box([1u8; 16 * 1024]);
        let here = &frame as *const _ as usize;
        let deeper = if top.saturating_sub(here) >= bytes { 0 } else { use_stack(top, bytes) };
        std::hint::black_box(&frame);
        deeper + frame[frame.len() - 1] as u64
    }

    #[test]
    fn the_pool_runs_a_job_that_needs_more_than_rusts_default_2_mib_of_stack() {
        // 4 MiB: overflows a default 2 MiB thread (and aborts the test binary), fits the pool's 8 MiB.
        let pool = rayon_pool_builder(1).build().unwrap();
        let used = pool.install(|| {
            let top = std::hint::black_box(0u8);
            use_stack(&top as *const u8 as usize, 4 * 1024 * 1024)
        });
        assert!(used > 0);
    }
}

fn main() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    // Installs the global logger: prints to stdout as before AND mirrors lines to the Node app's
    // unified logger (drained by a task spawned in `run`). RUST_LOG still controls verbosity.
    log_forward::init();
    #[cfg(unix)]
    apply_umask_from_env();

    // Fail fast on a missing/empty DATABASE_URL (parity with Node/Prisma's `env("DATABASE_URL")`,
    // which refuses to start). Silently falling back to a hardcoded localhost DB would mask a
    // misconfiguration and risk connecting to (or creating) an unintended database.
    let db_url = match std::env::var("DATABASE_URL") {
        Ok(url) if !url.trim().is_empty() => url,
        _ => {
            log::error!(
                "DATABASE_URL is not set. Provide it via the environment or a .env file \
                 (e.g. postgresql://user:pass@host:5432/omnibus?schema=public). Refusing to start."
            );
            anyhow::bail!("DATABASE_URL must be set");
        }
    };

    // Pre-flight: read the runtime concurrency knobs (cpu_cap, blocking_threads) BEFORE building the
    // real runtime — worker_threads / max_blocking_threads can only be set at construction time.
    let cfg = {
        let boot = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
        boot.block_on(async {
            match db::Db::connect(&db_url, 1).await {
                Ok(d) => {
                    let c = engine_config::EngineConfig::load(&d.pool).await;
                    d.pool.close().await;
                    c
                }
                Err(e) => {
                    log::warn!("[Config] Preflight DB read failed ({}); using default concurrency limits.", e);
                    engine_config::EngineConfig::defaults()
                }
            }
        })
    };

    log::info!(
        "[Config] Concurrency limits → cpu_cap={} blocking_threads={} scan_workers={} convert_workers={} db_connections={} memory_ceiling_mb={}",
        cfg.cpu_cap, cfg.blocking_threads, cfg.scan_workers, cfg.convert_workers, cfg.db_connections, cfg.memory_ceiling_mb
    );

    // Size rayon's global pool (used for per-page WebP encoding in the converter) to the CPU cap.
    if let Err(e) = rayon_pool_builder(cfg.cpu_cap).build_global() {
        log::warn!("[Config] Could not set the rayon global pool size: {}", e);
    }

    // Build the real multi-threaded runtime with the configured CPU + blocking-pool caps.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(cfg.cpu_cap)
        .max_blocking_threads(cfg.blocking_threads)
        .enable_all()
        .build()?;

    runtime.block_on(run(db_url, cfg.db_connections))
}

const DB_CONNECT_ATTEMPTS: u32 = 30;
const DB_RETRY_SECS: u64 = 3;

/// The SQLite file DATABASE_URL names, while it doesn't exist yet. The web app creates it on its
/// first start (`prisma db push` in its entrypoint), and the engine usually gets there first (#269).
fn sqlite_file_pending(db_url: &str) -> Option<PathBuf> {
    let (url, _) = db::Db::normalize_url(db_url);
    let file = url.strip_prefix("sqlite:")?.split('?').next().unwrap_or_default();
    if file.is_empty() || file == ":memory:" {
        return None;
    }
    let path = PathBuf::from(file);
    (!path.exists()).then_some(path)
}

/// The line logged after a failed connection attempt. Waiting for the web app to create a new SQLite
/// file is a normal first start, not a fault (#269); only running out of attempts makes it an error.
fn db_retry_log(db_url: &str, err: &anyhow::Error, attempt: u32) -> (log::Level, String) {
    let pending = sqlite_file_pending(db_url);
    if attempt >= DB_CONNECT_ATTEMPTS {
        let secs = DB_CONNECT_ATTEMPTS as u64 * DB_RETRY_SECS;
        let line = match pending {
            Some(path) => format!(
                "The database at {} still doesn't exist after ~{}s. The web app creates it on its first start: \
                 check that the omnibus container is running and that both containers mount the same config folder. Giving up.",
                path.display(), secs
            ),
            None => format!("Database unreachable after {} attempts (~{}s). Giving up.", DB_CONNECT_ATTEMPTS, secs),
        };
        return (log::Level::Error, line);
    }
    match pending {
        Some(path) => (log::Level::Info, format!(
            "Waiting for the web app to create the database at {} (it does that on its first start); checking again in {}s (attempt {}/{}).",
            path.display(), DB_RETRY_SECS, attempt, DB_CONNECT_ATTEMPTS
        )),
        None => (log::Level::Warn, format!(
            "Database not reachable yet ({}); retrying in {}s (attempt {}/{}).",
            err, DB_RETRY_SECS, attempt, DB_CONNECT_ATTEMPTS
        )),
    }
}

/// Connects to the database (Postgres or SQLite, selected by DATABASE_URL — src/db.rs), retrying
/// with backoff for up to ~90s before giving up. The engine and DB often share a Docker bridge
/// whose ports take time to start forwarding (e.g. STP forward-delay on a QNAP virtual switch adds
/// a ~15-30s dead window when a container's interface first joins), and the DB container may still
/// be starting. Without this, the process would exit on the first failure and `restart: always`
/// would reset the bridge port — a loop that can never outlast the window.
async fn connect_with_retry(db_url: &str, max_connections: u32) -> anyhow::Result<db::Db> {
    let mut attempt = 1;
    loop {
        log::info!("Connecting to the database (attempt {}/{})...", attempt, DB_CONNECT_ATTEMPTS);
        match db::Db::connect(db_url, max_connections).await {
            Ok(pool) => return Ok(pool),
            Err(e) => {
                let (level, line) = db_retry_log(db_url, &e, attempt);
                log::log!(level, "{}", line);
                // db_retry_log turns to Error on the last attempt.
                if level == log::Level::Error {
                    return Err(e);
                }
                tokio::time::sleep(std::time::Duration::from_secs(DB_RETRY_SECS)).await;
                attempt += 1;
            }
        }
    }
}

#[cfg(test)]
mod db_wait_tests {
    use super::{db_retry_log, sqlite_file_pending, DB_CONNECT_ATTEMPTS};
    use std::path::PathBuf;

    fn temp_db(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("omnibus-db-wait-{}-{}", std::process::id(), name));
        let _ = std::fs::remove_file(&path);
        path
    }

    #[test]
    fn a_sqlite_file_the_web_app_has_not_created_yet_is_pending() {
        let path = temp_db("missing.db");
        assert_eq!(sqlite_file_pending(&format!("file:{}", path.display())), Some(path.clone()));
        assert_eq!(sqlite_file_pending(&format!("file:{}?mode=rwc", path.display())), Some(path.clone()));
        assert_eq!(sqlite_file_pending(&format!("sqlite:{}", path.display())), Some(path));
    }

    #[test]
    fn an_existing_file_postgres_and_memory_are_not_pending() {
        let path = temp_db("present.db");
        std::fs::write(&path, b"").unwrap();
        assert_eq!(sqlite_file_pending(&format!("file:{}", path.display())), None);
        std::fs::remove_file(&path).unwrap();
        assert_eq!(sqlite_file_pending("postgresql://omnibus:pw@db:5432/omnibus?schema=public"), None);
        assert_eq!(sqlite_file_pending("sqlite::memory:"), None);
        assert_eq!(sqlite_file_pending("file:"), None);
    }

    #[test]
    fn waiting_for_a_new_sqlite_file_is_info_until_the_last_attempt() {
        let path = temp_db("first-start.db");
        let url = format!("file:{}", path.display());
        let err = anyhow::anyhow!("unable to open database file");

        let (level, line) = db_retry_log(&url, &err, 1);
        assert_eq!(level, log::Level::Info);
        assert!(line.starts_with(&format!("Waiting for the web app to create the database at {} ", path.display())), "{line}");
        assert!(line.ends_with(&format!("(attempt 1/{DB_CONNECT_ATTEMPTS}).")), "{line}");

        let (level, line) = db_retry_log(&url, &err, DB_CONNECT_ATTEMPTS - 1);
        assert_eq!(level, log::Level::Info, "{line}");

        let (level, line) = db_retry_log(&url, &err, DB_CONNECT_ATTEMPTS);
        assert_eq!(level, log::Level::Error);
        assert!(line.starts_with(&format!("The database at {} still doesn't exist after ~90s.", path.display())), "{line}");
        assert!(line.contains("both containers mount the same config folder"), "{line}");
    }

    #[test]
    fn any_other_failure_still_warns_then_errors() {
        let url = "postgresql://omnibus:pw@db:5432/omnibus?schema=public";
        let err = anyhow::anyhow!("connection refused");

        let (level, line) = db_retry_log(url, &err, 2);
        assert_eq!(level, log::Level::Warn);
        assert_eq!(line, format!("Database not reachable yet (connection refused); retrying in 3s (attempt 2/{DB_CONNECT_ATTEMPTS})."));

        let (level, line) = db_retry_log(url, &err, DB_CONNECT_ATTEMPTS);
        assert_eq!(level, log::Level::Error);
        assert_eq!(line, "Database unreachable after 30 attempts (~90s). Giving up.");
    }
}

/// Async entrypoint. The runtime is built manually in `main` so its size honors EngineConfig.
async fn run(db_url: String, db_connections: u32) -> anyhow::Result<()> {
    // Start draining buffered log lines to the Node app now that the runtime exists. Any lines
    // emitted during startup (preflight, the DB-connect retries below) were buffered and flush here.
    log_forward::spawn_forwarder();

    let db = connect_with_retry(&db_url, db_connections).await?;

    log::info!("✅ Connected to the database ({:?})!", db.dialect);

    clear_stale_scan_locks(&db).await;

    let limiter = Arc::new(rate_limiter::RateLimiter::new());

    // Resolve the bind address up front: whether a missing auth secret is tolerable depends on
    // whether the engine is reachable off-host.
    let bind_addr =
        std::env::var("OMNIBUS_ENGINE_BIND").unwrap_or_else(|_| "127.0.0.1:8000".to_string());

    // Treat empty AND the shipped placeholder values as "unset", so a copy-pasted compose file can't
    // silently authenticate every request with a token that is public in the repo.
    let internal_secret = std::env::var("NEXTAUTH_SECRET")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !is_placeholder_secret(s));

    if internal_secret.is_none() {
        if is_network_exposed(&bind_addr) {
            // Fail closed: never serve the DB-/filesystem-mutating endpoints unauthenticated on an
            // interface other devices can reach.
            log::error!(
                "NEXTAUTH_SECRET is unset or still a placeholder, but the engine is bound to a \
                 non-loopback address ({bind_addr}). Refusing to start unauthenticated and \
                 network-exposed — set NEXTAUTH_SECRET to the same value as the Node app."
            );
            anyhow::bail!("NEXTAUTH_SECRET must be set when OMNIBUS_ENGINE_BIND is not loopback");
        }
        log::warn!(
            "NEXTAUTH_SECRET is not set — engine HTTP endpoints are UNAUTHENTICATED, but the bind \
             address ({bind_addr}) is loopback-only, so they are not reachable off-host (dev/single-host)."
        );
    }
    let shared_state = Arc::new(AppState { db, limiter, internal_secret });

    let api = Router::new()
        // Authenticated liveness probe: behind require_internal_auth like every /api route, so a
        // 200 proves the caller's X-Internal-Secret matches this container's — while /health below
        // only proves the process is up. The Node health panel maps a 401 here to a
        // NEXTAUTH_SECRET-mismatch error (prod incident 2026-07-20: mismatched secrets read as a
        // healthy engine while every forwarded job failed with 401).
        .route("/api/health/auth", get(handle_auth_health))
        .route("/api/repack", post(handle_repack))
        .route("/api/scan", post(handle_scan))
        .route("/api/converter/cbr-sweep", post(handle_cbr_sweep))
        .route("/api/converter/convert-file", post(handle_convert_file))
        .route("/api/converter/extract-cover", post(handle_extract_cover))
        .route("/api/importer/nested", post(handle_nested_archives))
        .route("/api/library/rename", post(handle_bulk_rename))
        .route("/api/reader/page", post(handle_reader_page))
        .route("/api/reader/entries", post(handle_reader_entries))
        .route("/api/reader/panels", post(handle_reader_panels))
        .route("/api/archive/remove-pages", post(handle_remove_pages))
        .route("/api/archive/insert-cover", post(handle_insert_cover))
        .route("/api/archive/find-page", post(handle_find_page))
        .route("/api/watched-sync", post(handle_watched_sync))
        .route("/api/matcher/sweep", post(handle_matcher_sweep))
        .route("/api/backup", post(handle_backup))
        .route("/api/diagnostics/ghosts", post(handle_ghost_check))
        .route("/api/diagnostics/storage", post(handle_storage_scan))
        .route("/api/diagnostics/orphans", post(handle_orphan_scan))
        .route("/api/diagnostics/orphans/inspect", post(handle_orphan_inspect))
        .route("/api/diagnostics/integrity", post(handle_integrity_scan))
        .route("/api/metadata/sync", post(handle_metadata_sync))
        .route("/api/metadata/embed", post(handle_metadata_embed))
        .route("/api/metadata/export-series-json", post(handle_export_series_json))
        .route("/api/metadata/attach-sync", post(handle_attach_sync))
        .route("/api/metadata/refill-blanks", post(handle_refill_blanks))
        .route("/api/discover/sync", post(handle_discover_sync))
        .route("/api/discover/for-you", post(handle_for_you_sync))
        .route("/api/monitor/sync", post(handle_monitor_sync))
        .route("/api/download/stream", post(handle_download_stream))
        .route("/api/automation/search", post(handle_search))
        .route("/api/search/interactive", post(handle_interactive_search))
        .route("/api/getcomics/scrape", post(handle_getcomics_scrape))
        .route("/api/getcomics/resolve", post(handle_getcomics_resolve))
        .layer(middleware::from_fn_with_state(shared_state.clone(), require_internal_auth))
        .with_state(shared_state);

    // /health is intentionally UNAUTHENTICATED (liveness + version report): the Node app reads the
    // running engine version from it for web/engine drift detection, and a container healthcheck can
    // hit it without the shared secret.
    let app = Router::new()
        .route("/health", get(handle_health))
        .merge(api);

    // bind_addr was resolved above (OMNIBUS_ENGINE_BIND; 0.0.0.0 inside a container).
    let listener = tokio::net::TcpListener::bind(&bind_addr).await.unwrap();
    log::info!("🚀 Omnibus Engine listening on http://{}", bind_addr);
    axum::serve(listener, app).await.unwrap();

    Ok(())
}

/// Path of the release-version marker baked into the image at build time. A FILE — not a runtime env —
/// is used deliberately: container platforms like QNAP Container Station materialize an image's `ENV`
/// vars into the container definition and then freeze them, silently pinning a stale version across
/// image updates. A baked file can't be overridden that way, so the engine always reports the version
/// it was actually built with.
pub(crate) const VERSION_FILE: &str = "/etc/omnibus-version";

/// Resolves the reported (version, is_release) from the baked version file's contents. A present,
/// non-blank value is a real release; missing/blank (a local `cargo run`, or an image built without the
/// build-arg) falls back to the crate version, flagged as a dev build so the Node health check skips the
/// drift warning.
pub(crate) fn resolve_version(baked: Option<String>) -> (String, bool) {
    match baked.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => (v.to_string(), true),
        None => (env!("CARGO_PKG_VERSION").to_string(), false),
    }
}

/// Unauthenticated liveness + version endpoint. The release version is baked into the image at build
/// time (CI writes the package.json version to `/etc/omnibus-version` via the OMNIBUS_VERSION
/// build-arg); the Node health check reads it for web/engine drift detection.
async fn handle_health() -> Json<serde_json::Value> {
    let (version, release) = resolve_version(std::fs::read_to_string(VERSION_FILE).ok());
    Json(serde_json::json!({
        "status": "ok",
        "version": version,
        "release": release,
    }))
}

/// Handler for the authenticated liveness probe (GET /api/health/auth — see the route comment).
/// Reaching it at all is the proof; the body is a constant acknowledgment.
async fn handle_auth_health() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "ok": true }))
}

/// Records a FAILED JobLog so a background-task failure is DB-visible (BullMQ already got its 202,
/// so without this the failure would only appear in the Rust logs and silently vanish from the UI).
async fn write_failed_joblog(db: &db::Db, job_type: &str, duration_ms: i32, message: String) {
    write_joblog(db, job_type, "FAILED", duration_ms, message).await;
}

/// Records a JobLog row via the per-dialect "now" expression (src/db.rs). All handler success/
/// failure logging funnels through here so the dialect handling lives in one place.
async fn write_joblog(db: &db::Db, job_type: &str, status: &str, duration_ms: i32, message: String) {
    if let Err(e) = sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"INSERT INTO "JobLog" (id, "jobType", status, "durationMs", message, "createdAt", attempts)
           VALUES ($1, $2, $3, $4, $5, {now}, 1)"#,
        now = db.now_expr()
    )))
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(job_type)
    .bind(status)
    .bind(duration_ms)
    .bind(message)
    .execute(&db.pool)
    .await
    {
        log::error!("Failed to write {} JobLog for {}: {:?}", status, job_type, e);
    }
}

/// Best-effort callback to the Node app so a detached job's user-facing notification fires on actual
/// COMPLETION, not at the 202 handoff (the BullMQ worker only awaits the 202). Reuses NEXTAUTH_SECRET
/// as a shared internal auth token (verified by Node's /api/internal/notify route). Never fatal.
async fn notify_node(event: &str, description: &str) {
    let secret = std::env::var("NEXTAUTH_SECRET").unwrap_or_default();
    if secret.is_empty() {
        log::debug!("[Notify] NEXTAUTH_SECRET unset; skipping completion notification '{}'.", event);
        return;
    }
    let node_url = std::env::var("OMNIBUS_NODE_URL").unwrap_or_else(|_| "http://localhost:3000".to_string());
    let url = format!("{}/api/internal/notify", node_url.trim_end_matches('/'));
    let body = serde_json::json!({ "event": event, "payload": { "description": description } });
    match shared_http_client()
        .post(&url)
        .header("X-Internal-Secret", &secret)
        .json(&body)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
    {
        Ok(resp) if !resp.status().is_success() => {
            log::warn!("[Notify] Node /api/internal/notify returned {} for '{}'.", resp.status(), event);
        }
        Err(e) => log::warn!("[Notify] Could not reach Node for completion notification '{}': {}", event, e),
        _ => {}
    }
}

async fn handle_cbr_sweep(
    State(state): State<Arc<AppState>>,
    payload: Option<Json<CbrSweepRequest>>,
) -> StatusCode {
    // An optional issue_id converts just that issue (beta.034 targeted conversion); no body = full sweep.
    let issue_id = payload.and_then(|Json(p)| p.issue_id);
    match &issue_id {
        Some(id) => log::info!("Received request to run targeted CBR conversion for issue {}.", id),
        None => log::info!("Received request to run CBR Conversion Sweep."),
    }

    tokio::spawn(async move {
        let db = state.db.clone();
        let start_time = std::time::Instant::now();

        match converter::process_cbr_sweep(db.clone(), issue_id).await {
            Ok((success, fail, details)) => {
                let duration = start_time.elapsed().as_millis() as i32;
                let status = if fail > 0 { "COMPLETED_WITH_ERRORS" } else { "COMPLETED" };
                
                let msg = if success == 0 && fail == 0 {
                    "No CBR files found to convert.".to_string()
                } else {
                    format!("{}\nSummary: {} Converted, {} Failed.", details, success, fail)
                };
                
                log::info!("{}", msg);

                write_joblog(&db, "CBR_CONVERTER", status, duration, msg).await;
            },
            Err(e) => {
                log::error!("❌ Background CBR Sweep failed: {:?}", e);
                write_failed_joblog(&db, "CBR_CONVERTER", start_time.elapsed().as_millis() as i32, format!("CBR sweep failed: {:?}", e)).await;
            },
        }
    });

    StatusCode::ACCEPTED
}

#[derive(Deserialize)]
struct ExtractCoverRequest {
    path: String,
}

/// Lightweight guard for the trusted internal cover endpoint: require an ABSOLUTE path with no `..`
/// components. Node (the only authenticated caller) already admin-gates the request and range-checks
/// the path against the library/unmatched roots, then resolves it to absolute before calling. The
/// engine deliberately does NOT re-derive those roots: it can run from a different working directory
/// than Node (dev: separate processes; prod: separate containers), so a relative root (e.g. an
/// unmatched dir) can't be resolved to the same absolute path on both sides — which is exactly what
/// made an earlier canonicalize-based check reject valid paths. Absolute + no-`..` blocks the obvious
/// abuses (cwd-relative tricks, traversal) without that cwd dependency, and matches how the other
/// engine endpoints (scan, download, embed) already trust Node-supplied paths behind the shared secret.
fn is_absolute_non_traversing(path: &str) -> bool {
    use std::path::{Component, Path};
    let p = Path::new(path);
    p.is_absolute() && !p.components().any(|c| matches!(c, Component::ParentDir))
}

/// On-demand first-page extraction for the Smart Matcher (hybrid design): the engine reuses the same
/// multi-format `extract_first_image` the scanner uses — so CBR/RAR/CB7 work, unlike a Node-only
/// adm-zip path — and returns the RAW page bytes; the Node /api/library/archive-cover route resizes
/// them with sharp. Synchronous (Node awaits the bytes). Node admin-gates + range-checks the path and
/// sends it absolute; here we only require absolute + no `..` (see is_absolute_non_traversing).
async fn handle_extract_cover(
    Json(req): Json<ExtractCoverRequest>,
) -> Result<Response, StatusCode> {
    if !is_absolute_non_traversing(&req.path) {
        log::warn!("[Cover Extract] Rejected non-absolute or traversing path: {}", req.path);
        return Err(StatusCode::FORBIDDEN);
    }

    // extract_first_image reads the archive and shells out to unrar/unar for RAR — blocking work, so
    // it runs on the blocking pool to keep the async runtime free.
    let path = req.path.clone();
    let extracted = tokio::task::spawn_blocking(move || converter::extract_first_image(std::path::Path::new(&path)))
        .await
        .map_err(|e| { log::error!("[Cover Extract] join error: {:?}", e); StatusCode::INTERNAL_SERVER_ERROR })?
        .map_err(|e| { log::warn!("[Cover Extract] extraction failed for {}: {:?}", req.path, e); StatusCode::INTERNAL_SERVER_ERROR })?;

    match extracted {
        Some((bytes, ext)) => {
            let content_type = match ext.as_str() {
                "jpg" | "jpeg" => "image/jpeg",
                "png" => "image/png",
                "webp" => "image/webp",
                "gif" => "image/gif",
                "bmp" => "image/bmp",
                _ => "application/octet-stream",
            };
            Response::builder()
                .header(header::CONTENT_TYPE, content_type)
                .body(axum::body::Body::from(bytes))
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
        }
        None => Err(StatusCode::NOT_FOUND),
    }
}

#[derive(serde::Deserialize)]
struct ReaderEntriesRequest {
    path: String,
}

/// Page LIST for the web reader: image entry names in reader order for any natively readable
/// archive (zip directly, RAR via unrar). Node's reader/pages route has no RAR reader, so it asks
/// here for non-zip archives instead of telling the user to wait for conversion.
/// Same path trust model as the page endpoint below.
async fn handle_reader_entries(
    Json(req): Json<ReaderEntriesRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !is_absolute_non_traversing(&req.path) {
        log::warn!("[Reader Entries] Rejected non-absolute or traversing path: {}", req.path);
        return Err(StatusCode::FORBIDDEN);
    }
    let path = req.path.clone();
    let pages = tokio::task::spawn_blocking(move || converter::list_image_entries(std::path::Path::new(&path)))
        .await
        .map_err(|e| { log::error!("[Reader Entries] join error: {:?}", e); StatusCode::INTERNAL_SERVER_ERROR })?
        .map_err(|e| { log::warn!("[Reader Entries] listing failed for {}: {:?}", req.path, e); StatusCode::INTERNAL_SERVER_ERROR })?;
    Ok(Json(serde_json::json!({ "pages": pages })))
}

#[derive(serde::Deserialize)]
struct RemovePagesRequest {
    file_path: String,
    entry_names: Vec<String>,
}

#[derive(serde::Deserialize)]
struct InsertCoverRequest {
    file_path: String,
    /// The uploaded image on the shared /config volume (Node writes the sidecar, we read it —
    /// no base64 over the internal wire for a 15MB image).
    image_path: String,
    /// Lowercase extension for the embedded entry name ("jpg" | "png" | "webp").
    image_ext: String,
}

/// Cover embedding (issue #189 follow-up): inserts an uploaded issue cover as the archive's
/// first page. Insert-only — existing pages are never touched; CBZ rewrites in place, RAR/7z
/// repack as a sibling .cbz (`new_file_path` says where the file lives now). The Node route owns
/// identity (issueId → paths) and the DB fixups; this endpoint trusts the internal caller like
/// every other path-taking route behind require_internal_auth.
async fn handle_insert_cover(
    Json(req): Json<InsertCoverRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let err = |code: StatusCode, msg: String| (code, Json(serde_json::json!({ "error": msg })));
    if !is_absolute_non_traversing(&req.file_path) || !is_absolute_non_traversing(&req.image_path) {
        log::warn!("[Insert Cover] Rejected non-absolute or traversing path: {} / {}", req.file_path, req.image_path);
        return Err(err(StatusCode::FORBIDDEN, "Invalid path.".to_string()));
    }
    let ext = match req.image_ext.as_str() {
        "jpg" | "jpeg" | "png" | "webp" => req.image_ext.clone(),
        other => {
            log::warn!("[Insert Cover] Rejected unexpected image extension: {}", other);
            return Err(err(StatusCode::UNPROCESSABLE_ENTITY, "Unsupported cover image type.".to_string()));
        }
    };
    let path = req.file_path.clone();
    let image_path = req.image_path.clone();
    let (final_path, entry_name, new_count) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let image = std::fs::read(&image_path)?;
        converter::insert_cover_into_archive(std::path::Path::new(&path), &image, &ext)
    })
    .await
    .map_err(|e| {
        log::error!("[Insert Cover] join error: {:?}", e);
        err(StatusCode::INTERNAL_SERVER_ERROR, "Internal error.".to_string())
    })?
    .map_err(|e| {
        log::warn!("[Insert Cover] embed refused/failed for {}: {}", req.file_path, e);
        // Converter messages are operator-actionable — surface them verbatim.
        err(StatusCode::UNPROCESSABLE_ENTITY, e.to_string())
    })?;
    log::info!(
        "[Insert Cover] Embedded uploaded cover as {} — {} page(s) at {} (issue #189 follow-up).",
        entry_name, new_count, final_path.display()
    );
    Ok(Json(serde_json::json!({
        "new_page_count": new_count,
        "entry_name": entry_name,
        "new_file_path": final_path.to_string_lossy(),
    })))
}

/// Page removal (issue #189): rewrites an archive without the named page entries. CBZ rewrites in
/// place; RAR/7z are repacked as a sibling .cbz (write-back impossible) and the original retired —
/// `new_file_path` tells the caller where the file lives now. Destructive — the heavy lifting
/// (name verification, at-least-one-page floor, temp-write + verify + atomic swap) lives in
/// converter::remove_pages_from_archive; failures leave the original file untouched. The Node
/// route resolves issueId → path and owns the DB fixups; this endpoint trusts the internal caller
/// like every other path-taking route behind require_internal_auth.
async fn handle_remove_pages(
    Json(req): Json<RemovePagesRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let err = |code: StatusCode, msg: String| (code, Json(serde_json::json!({ "error": msg })));
    if !is_absolute_non_traversing(&req.file_path) {
        log::warn!("[Remove Pages] Rejected non-absolute or traversing path: {}", req.file_path);
        return Err(err(StatusCode::FORBIDDEN, "Invalid path.".to_string()));
    }
    let path = req.file_path.clone();
    let names = req.entry_names.clone();
    let removed_count = names.len();
    let (final_path, new_count) = tokio::task::spawn_blocking(move || {
        converter::remove_pages_from_archive(std::path::Path::new(&path), &names)
    })
    .await
    .map_err(|e| {
        log::error!("[Remove Pages] join error: {:?}", e);
        err(StatusCode::INTERNAL_SERVER_ERROR, "Internal error.".to_string())
    })?
    .map_err(|e| {
        log::warn!("[Remove Pages] rewrite refused/failed for {}: {}", req.file_path, e);
        // The converter's messages are operator-actionable (stale list, last page, unsupported
        // format) — surface them verbatim as a client error so the UI can show the real reason.
        err(StatusCode::UNPROCESSABLE_ENTITY, e.to_string())
    })?;
    log::info!(
        "[Remove Pages] Removed {} page(s) from {} — {} page(s) remain at {} (issue #189).",
        removed_count, req.file_path, new_count, final_path.display()
    );
    Ok(Json(serde_json::json!({
        "new_page_count": new_count,
        "removed": removed_count,
        "new_file_path": final_path.to_string_lossy(),
    })))
}

#[derive(serde::Deserialize)]
struct FindPageRequest {
    source_path: String,
    source_entry: String,
    candidate_paths: Vec<String>,
}

/// Series page sweep, scan step (issue #189 Phase 3): fingerprints one page and reports every
/// byte-identical copy across a BATCH of candidate archives. Read-only. CBZ candidates use the
/// central-directory size prefilter (fast); non-zip candidates are reported as skipped — the
/// caller shows a convert-first note (hashing a RAR page-by-page would spawn one unrar per page).
/// Per-candidate failures land in `errors` without failing the batch.
async fn handle_find_page(
    Json(req): Json<FindPageRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let err = |code: StatusCode, msg: String| (code, Json(serde_json::json!({ "error": msg })));
    if !is_absolute_non_traversing(&req.source_path) {
        return Err(err(StatusCode::FORBIDDEN, "Invalid source path.".to_string()));
    }
    let result = tokio::task::spawn_blocking(move || -> anyhow::Result<serde_json::Value> {
        let (hash, size) = converter::hash_archive_entry(
            std::path::Path::new(&req.source_path), &req.source_entry,
        )?;
        let mut matches: Vec<serde_json::Value> = Vec::new();
        let mut skipped: Vec<serde_json::Value> = Vec::new();
        let mut errors: Vec<serde_json::Value> = Vec::new();
        for cand in &req.candidate_paths {
            if !is_absolute_non_traversing(cand) {
                errors.push(serde_json::json!({ "path": cand, "error": "invalid path" }));
                continue;
            }
            let p = std::path::Path::new(cand);
            // A RAR/7z can't be rewritten in place ("not_cbz"); an EPUB isn't edited at all ("epub").
            if let Some(reason) = converter::sweep_skip_reason(p) {
                skipped.push(serde_json::json!({ "path": cand, "reason": reason }));
                continue;
            }
            match converter::find_matching_pages_in_cbz(p, &hash, size) {
                Ok(found) => {
                    for (entry_name, index) in found {
                        matches.push(serde_json::json!({ "path": cand, "entry_name": entry_name, "index": index }));
                    }
                }
                Err(e) => errors.push(serde_json::json!({ "path": cand, "error": e.to_string() })),
            }
        }
        Ok(serde_json::json!({
            "source_hash": hash, "source_size": size,
            "matches": matches, "skipped": skipped, "errors": errors,
        }))
    })
    .await
    .map_err(|e| {
        log::error!("[Find Page] join error: {:?}", e);
        err(StatusCode::INTERNAL_SERVER_ERROR, "Internal error.".to_string())
    })?
    .map_err(|e| {
        log::warn!("[Find Page] scan failed: {}", e);
        err(StatusCode::UNPROCESSABLE_ENTITY, e.to_string())
    })?;
    Ok(Json(result))
}

#[derive(serde::Deserialize)]
struct ReaderPageRequest {
    path: String,
    /// The zip entry name of the page (the reader already knows it from the page list).
    entry: Option<String>,
    /// 0-based natural-sort page index — the OPDS-PSE addressing mode. Ignored when `entry` is set.
    index: Option<u32>,
    #[serde(default = "default_reader_width")]
    width: u32,
    #[serde(default = "default_reader_quality")]
    quality: f32,
}
fn default_reader_width() -> u32 { 1600 }
fn default_reader_quality() -> f32 { 80.0 }

/// On-demand reader page: extract a page from a cbz/zip (by entry name for the web reader, by
/// natural-sort index for OPDS-PSE), resize to `width`, and return WebP bytes — moving the
/// whole-archive buffer + image work off the Node event loop. Node keeps a local fallback for both
/// callers (and owns the auto-crop path), so this only needs to serve the common case.
/// Same path trust model as the cover endpoint (absolute, no `..`; Node auth-gates + range-checks).
async fn handle_reader_page(
    Json(req): Json<ReaderPageRequest>,
) -> Result<Response, StatusCode> {
    if !is_absolute_non_traversing(&req.path) {
        log::warn!("[Reader Page] Rejected non-absolute or traversing path: {}", req.path);
        return Err(StatusCode::FORBIDDEN);
    }
    if req.entry.is_none() && req.index.is_none() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let path = req.path.clone();
    let entry = req.entry.clone();
    let index = req.index;
    let width = req.width.clamp(1, 10_000);
    let quality = req.quality.clamp(1.0, 100.0);

    let out = tokio::task::spawn_blocking(move || {
        match entry {
            Some(entry) => converter::extract_page_webp(std::path::Path::new(&path), &entry, width, quality),
            None => converter::extract_page_index_webp(std::path::Path::new(&path), index.unwrap_or(0) as usize, width, quality),
        }
    })
    .await
    .map_err(|e| { log::error!("[Reader Page] join error: {:?}", e); StatusCode::INTERNAL_SERVER_ERROR })?
    .map_err(|e| { log::warn!("[Reader Page] extraction failed for {}: {:?}", req.path, e); StatusCode::INTERNAL_SERVER_ERROR })?;

    match out {
        Some(bytes) => Response::builder()
            .header(header::CONTENT_TYPE, "image/webp")
            .body(axum::body::Body::from(bytes))
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR),
        None => Err(StatusCode::NOT_FOUND),
    }
}

#[derive(serde::Deserialize)]
struct ReaderPanelsRequest { path: String, entry: String }

/// Guided view: where a page's panels are and the order they're read in (panels.rs). The boxes are
/// fractions of the page, so they fit it at whatever size it's shown. Same path trust as the page route.
async fn handle_reader_panels(Json(req): Json<ReaderPanelsRequest>) -> Result<Json<serde_json::Value>, StatusCode> {
    if !is_absolute_non_traversing(&req.path) {
        log::warn!("[Panels] Rejected non-absolute or traversing path: {}", req.path);
        return Err(StatusCode::FORBIDDEN);
    }
    // Held by the work itself, not by the request: a reader who has turned the page doesn't free a place
    // that's still in use.
    let permit = panel_cache::permits().acquire_owned().await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let (path, entry) = (req.path.clone(), req.entry.clone());
    let (found, ms) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let started = std::time::Instant::now();
        let found = panel_cache::for_page(&panel_cache::folder(), std::path::Path::new(&path), &entry);
        (found, started.elapsed().as_millis() as u64)
    })
    .await
    .map_err(|e| { log::error!("[Panels] join error: {:?}", e); StatusCode::INTERNAL_SERVER_ERROR })?;
    let found = found
        .map_err(|e| { log::warn!("[Panels] Couldn't look at {} in {}: {:?}", req.entry, req.path, e); StatusCode::UNPROCESSABLE_ENTITY })?
        .ok_or(StatusCode::NOT_FOUND)?;

    log::debug!("[Panels] {} in {}: {:?}, {} panels, {} ms{}", found.entry, req.path, found.page.kind, found.page.panels.len(), ms, if found.cached { " (kept)" } else { "" });
    let mut reply = serde_json::to_value(&found.page).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    reply["entry"] = found.entry.into();
    reply["key"] = found.key.into();
    reply["cached"] = found.cached.into();
    reply["ms"] = ms.into();
    Ok(Json(reply))
}

#[derive(serde::Deserialize)]
struct NestedArchivesRequest {
    path: String,
    /// Extraction destination (the WATCHED dir). Omitted = list-only mode, which is how the
    /// importer detects a batch payload without loading the pack into the Node heap.
    dest_dir: Option<String>,
}

/// Importer nested-pack offload: list (detection) or extract (routing to WATCHED) the comic
/// archives nested inside a batch zip, streaming entry-by-entry instead of buffering the whole
/// pack. Node keeps its AdmZip path as a full fallback, so failures here just mean a slower import.
async fn handle_nested_archives(
    Json(req): Json<NestedArchivesRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !is_absolute_non_traversing(&req.path)
        || !req.dest_dir.as_deref().is_none_or(is_absolute_non_traversing)
    {
        log::warn!("[Importer Nested] Rejected non-absolute or traversing path: {}", req.path);
        return Err(StatusCode::FORBIDDEN);
    }
    let path = req.path.clone();
    let dest_dir = req.dest_dir.clone();

    let result = tokio::task::spawn_blocking(move || {
        let archive = std::path::Path::new(&path);
        match dest_dir {
            None => converter::list_nested_archives(archive)
                .map(|entries| serde_json::json!({ "count": entries.len(), "entries": entries })),
            Some(dest) => converter::extract_nested_archives(archive, std::path::Path::new(&dest))
                .map(|files| {
                    let files: Vec<String> = files.iter().map(|p| p.to_string_lossy().to_string()).collect();
                    serde_json::json!({ "count": files.len(), "files": files })
                }),
        }
    })
    .await
    .map_err(|e| { log::error!("[Importer Nested] join error: {:?}", e); StatusCode::INTERNAL_SERVER_ERROR })?
    .map_err(|e| { log::warn!("[Importer Nested] failed for {}: {:?}", req.path, e); StatusCode::INTERNAL_SERVER_ERROR })?;

    Ok(Json(result))
}

#[derive(serde::Deserialize)]
struct BulkRenameRequest {
    series_ids: Vec<String>,
    folder_pattern: String,
    file_pattern: String,
    /// Manga series use this template when present (worklist item 8); absent = comic pattern for all.
    #[serde(default)]
    manga_file_pattern: Option<String>,
    /// #203 COLLECTED: attached collected editions (TPBs, omnibuses) use this template; absent =
    /// the built-in default. Configurable because TPB conventions vary far more than annuals do.
    #[serde(default)]
    collected_file_pattern: Option<String>,
    /// #244: the issue_number_padding setting ("none" / "2" / "3"); absent = 3 digits.
    #[serde(default)]
    issue_padding: Option<String>,
}

/// Bulk rename / standardize, ported from the Node route. Runs SYNCHRONOUSLY (Node calls it via
/// engineFetchLong and passes the summary straight back to the UI, which navigates to `newPath`),
/// so this responds only when every move + DB update has finished. Node admin-gates the route and
/// keeps its local loop as the fallback.
async fn handle_bulk_rename(
    State(state): State<Arc<AppState>>,
    Json(req): Json<BulkRenameRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if req.series_ids.is_empty() || req.folder_pattern.trim().is_empty() || req.file_pattern.trim().is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let padding = naming::IssuePadding::from_setting(req.issue_padding.as_deref());
    match renamer::run_bulk_rename(&state.db, &req.series_ids, &req.folder_pattern, &req.file_pattern, req.manga_file_pattern.as_deref(), req.collected_file_pattern.as_deref(), padding).await {
        Ok(summary) => Ok(Json(serde_json::json!({
            "filesRenamed": summary.files_renamed,
            "foldersRenamed": summary.folders_renamed,
            "conflicts": summary.conflicts,
            "newPath": summary.last_path,
        }))),
        Err(e) => {
            log::error!("[Renamer] Bulk rename failed: {:?}", e);
            Err(StatusCode::INTERNAL_SERVER_ERROR)
        }
    }
}

#[derive(serde::Deserialize)]
struct ConvertFileRequest {
    path: String,
}

/// Path-based CBR→CBZ conversion for the importer, which converts files BEFORE their Issue row
/// exists (so the issue-id based cbr-sweep can't serve it). Honors the user's WebP settings and,
/// like the Node converter, repoints any Issue row that already references the old path.
async fn handle_convert_file(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ConvertFileRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !is_absolute_non_traversing(&req.path) {
        log::warn!("[Convert File] Rejected non-absolute or traversing path: {}", req.path);
        return Err(StatusCode::FORBIDDEN);
    }
    let (convert_to_webp, webp_quality) = converter::get_webp_settings(&state.db.pool).await;
    let path = req.path.clone();

    let new_path = tokio::task::spawn_blocking(move || {
        converter::process_archive(std::path::Path::new(&path), convert_to_webp, webp_quality)
    })
    .await
    .map_err(|e| { log::error!("[Convert File] join error: {:?}", e); StatusCode::INTERNAL_SERVER_ERROR })?
    .map_err(|e| { log::warn!("[Convert File] conversion failed for {}: {:?}", req.path, e); StatusCode::INTERNAL_SERVER_ERROR })?;

    let new_path_str = new_path.to_string_lossy().to_string();
    // Parity with Node convertCbrToCbz: an Issue already pointing at the old file follows it —
    // and gains its now-countable page count (OPDS-PSE pse:count).
    let pages = converter::count_zip_pages(&new_path).unwrap_or(0);
    if let Err(e) = sqlx::query(
        r#"UPDATE "Issue" SET "filePath" = $1,
               "pageCount" = CASE WHEN $2 > 0 THEN $2 ELSE "pageCount" END
           WHERE "filePath" = $3"#
    )
        .bind(&new_path_str)
        .bind(pages)
        .bind(&req.path)
        .execute(&state.db.pool)
        .await
    {
        log::error!("[Convert File] Converted {} but failed to update its database path: {:?}", new_path_str, e);
    }

    Ok(Json(serde_json::json!({ "path": new_path_str })))
}

#[cfg(test)]
mod reader_panels_tests {
    use super::*;
    use std::io::Write;

    #[tokio::test]
    async fn the_panels_route_answers_with_boxes_or_the_reason_it_cannot() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = std::env::temp_dir().join(format!("omnibus_panels_route_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let book = dir.join("book.cbz");
        let mut img = image::RgbImage::from_pixel(600, 900, image::Rgb([255; 3]));
        // Two panels side by side. The random corner keeps this run's page out of an earlier run's cache.
        let shade = uuid::Uuid::new_v4().as_bytes()[0] / 4;
        for y in 30..870 { for x in (30..290).chain(310..570) { img.put_pixel(x, y, image::Rgb([90, shade, 40])); } }
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(img).write_to(&mut png, image::ImageOutputFormat::Png).unwrap();
        let mut zw = zip::ZipWriter::new(std::fs::File::create(&book).unwrap());
        for (name, bytes) in [("art/01.png", png.get_ref().as_slice()), ("02.png", b"not a picture".as_slice())] {
            zw.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(bytes).unwrap();
        }
        zw.finish().unwrap();
        let ask = |path: String, entry: &str| handle_reader_panels(Json(ReaderPanelsRequest { path, entry: entry.to_string() }));
        let path = book.to_string_lossy().to_string();

        let Json(reply) = ask(path.clone(), "01.png").await.unwrap();
        assert_eq!((reply["kind"].as_str(), reply["entry"].as_str(), reply["width"].as_u64()), (Some("panels"), Some("art/01.png"), Some(600)));
        assert_eq!((&reply["order"]["ltr"], &reply["order"]["rtl"]), (&serde_json::json!([0, 1]), &serde_json::json!([1, 0])));
        assert_eq!(reply["panels"].as_array().map(|p| p.len()), Some(2));
        assert!(reply["ms"].is_u64() && reply["key"].is_string() && reply["v"].is_u64());
        let Json(again) = ask(path.clone(), "01.png").await.unwrap();
        assert_eq!((again["cached"].as_bool(), &again["panels"]), (Some(true), &reply["panels"]));

        assert_eq!(ask(path.clone(), "nope.png").await.unwrap_err(), StatusCode::NOT_FOUND);
        assert_eq!(ask(path.clone(), "02.png").await.unwrap_err(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(ask("book.cbz".into(), "01.png").await.unwrap_err(), StatusCode::FORBIDDEN);
        assert_eq!(ask(dir.join("..").join("book.cbz").to_string_lossy().to_string(), "01.png").await.unwrap_err(), StatusCode::FORBIDDEN);
        let free = panel_cache::permits().available_permits();
        assert!(free >= 1, "every place is given back, after a failure too");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(panel_cache::folder().join(format!("v{}-{}.json", panels::ALGO_VERSION, reply["key"].as_str().unwrap())));
    }
}

#[cfg(test)]
mod path_guard_tests {
    use super::is_absolute_non_traversing;

    #[test]
    fn requires_absolute_and_rejects_traversal() {
        // An absolute path (temp_dir is absolute on every platform) is accepted.
        let abs = std::env::temp_dir().join("series 01.cbz");
        assert!(is_absolute_non_traversing(&abs.to_string_lossy()));

        // Relative paths are rejected — Node resolves to absolute before calling the engine.
        assert!(!is_absolute_non_traversing("unmatched/series 01.cbz"));
        assert!(!is_absolute_non_traversing(""));

        // `..` is rejected even on an otherwise-absolute path.
        let traversal = std::env::temp_dir().join("..").join("etc");
        assert!(!is_absolute_non_traversing(&traversal.to_string_lossy()));
    }
}

#[cfg(test)]
mod find_page_tests {
    use super::{handle_find_page, FindPageRequest};
    use axum::Json;
    use std::io::Write as _;

    fn zip_with(path: &std::path::Path, entries: &[(&str, &[u8])]) {
        let mut zw = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for (name, bytes) in entries {
            zw.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(bytes).unwrap();
        }
        zw.finish().unwrap();
    }

    fn text(path: &std::path::Path) -> String {
        path.to_string_lossy().to_string()
    }

    // beta.062: the series page sweep never offers an EPUB's copy of the page for removal - it is
    // skipped with its own reason, while a CBZ holding the same page is still found.
    #[tokio::test]
    async fn the_sweep_scan_skips_an_epub_holding_the_same_page() {
        let dir = std::env::temp_dir().join(format!("omnibus_find_page_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let page: &[u8] = b"the scanner's credits page";
        let source = dir.join("S 001.cbz");
        let cbz = dir.join("S 002.cbz");
        let epub = dir.join("S 003.epub");
        zip_with(&source, &[("01.jpg", b"cover one"), ("credits.jpg", page)]);
        zip_with(&cbz, &[("01.jpg", b"cover two"), ("zz.jpg", page)]);
        zip_with(&epub, &[("mimetype", b"application/epub+zip"), ("OEBPS/images/zz.jpg", page)]);

        let req = FindPageRequest { source_path: text(&source), source_entry: "credits.jpg".into(), candidate_paths: vec![text(&cbz), text(&epub)] };
        let Ok(Json(reply)) = handle_find_page(Json(req)).await else { panic!("the scan failed") };

        let matches = reply["matches"].as_array().unwrap();
        assert_eq!(matches.len(), 1, "{reply}");
        assert_eq!(matches[0]["path"], text(&cbz));
        assert_eq!(reply["skipped"], serde_json::json!([{ "path": text(&epub), "reason": "epub" }]));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

async fn handle_repack(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<RepackRequest>,
) -> StatusCode {
    log::info!("Received bulk repack job for {} series", payload.series_ids.len());

    tokio::spawn(async move {
        let db = state.db.clone();
        let start_time = std::time::Instant::now();
        let mut success_count = 0;
        let mut fail_count = 0;

        // Honor the user's WebP settings instead of hardcoding (parity with converter.ts).
        let (convert_to_webp, webp_quality) = converter::get_webp_settings(&db.pool).await;
        log::info!("[Repack] WebP conversion: {} (quality {})", convert_to_webp, webp_quality);

        // Collect every issue across all requested series, then process them through one bounded pool.
        // This fixes the previously strictly-sequential repack (P-2) without going unbounded (P-1).
        let mut targets: Vec<(String, String)> = Vec::new();
        for series_id in &payload.series_ids {
            let issues = sqlx::query(r#"SELECT id, "filePath" FROM "Issue" WHERE "seriesId" = $1 AND "filePath" IS NOT NULL"#)
                .bind(series_id)
                .fetch_all(&db.pool)
                .await
                .unwrap_or_default();
            for issue in issues {
                targets.push((issue.get("id"), issue.get("filePath")));
            }
        }
        log::info!("[Repack] Processing {} archives across {} series.", targets.len(), payload.series_ids.len());

        let cfg = engine_config::EngineConfig::load(&db.pool).await;
        let sem = Arc::new(tokio::sync::Semaphore::new(cfg.convert_workers));
        let mut join_set = tokio::task::JoinSet::new();
        for (issue_id, file_path) in targets {
            let sem = sem.clone();
            join_set.spawn(async move {
                let _permit = sem.acquire_owned().await.ok();
                let path = PathBuf::from(&file_path);
                let result = tokio::task::spawn_blocking(move || converter::process_archive(&path, convert_to_webp, webp_quality)).await;
                (issue_id, file_path, result)
            });
        }

        while let Some(res) = join_set.join_next().await {
            let (issue_id, file_path, result) = match res {
                Ok(t) => t,
                Err(e) => { log::error!("[Repack] task join error: {:?}", e); fail_count += 1; continue; }
            };
            match result {
                Ok(Ok(new_path)) => {
                    let new_path_str = new_path.to_string_lossy().to_string();
                    // Flattening can drop junk entries, so refresh the pageCount the OPDS feed
                    // advertises (parity with Node repackArchive); the CASE keeps an unreadable
                    // result from zeroing a previously-known count.
                    let count_path = new_path.clone();
                    let pages = tokio::task::spawn_blocking(move || converter::count_zip_pages(&count_path))
                        .await.ok().flatten().unwrap_or(0);
                    let mut db_ok = true;
                    // process_archive already deleted the original and renamed the .cbz, so a failed
                    // UPDATE would orphan the Issue row pointing at a now-deleted path — surface it.
                    if let Err(e) = sqlx::query(
                        r#"UPDATE "Issue" SET "filePath" = $1,
                               "pageCount" = CASE WHEN $2 > 0 THEN $2 ELSE "pageCount" END
                           WHERE id = $3"#
                    )
                        .bind(&new_path_str)
                        .bind(pages)
                        .bind(&issue_id)
                        .execute(&db.pool)
                        .await
                    {
                        log::error!("[Repack] Repacked {} on disk but failed to update its database record: {:?}", file_path, e);
                        db_ok = false;
                    }
                    if db_ok { success_count += 1; } else { fail_count += 1; }
                }
                Ok(Err(e)) => { log::error!("Failed to repack {}: {:?}", file_path, e); fail_count += 1; }
                Err(e) => { log::error!("[Repack] conversion task panicked for {}: {:?}", file_path, e); fail_count += 1; }
            }
        }

        let duration_ms = start_time.elapsed().as_millis() as i32;
        let status = if fail_count > 0 { "COMPLETED_WITH_ERRORS" } else { "COMPLETED" };
        let message = format!("Internal repack complete. Processed {} archives successfully. Failed: {}.", success_count, fail_count);

        write_joblog(&db, "REPACK_ARCHIVES", status, duration_ms, message.clone()).await;

        log::info!("Job complete: {}", message);
    });

    StatusCode::ACCEPTED
}

async fn handle_scan(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<ScanRequest>,
) -> StatusCode {
    log::info!("Received library scan request for path: {}", payload.library_path);

    tokio::spawn(async move {
        let db = state.db.clone();
        let lock_id = format!("LIBRARY_SCAN_{}", payload.library_id);
        // A future does nothing until polled, so building it here starts no scan before the lock is held.
        let scan = scanner::scan_library(db.clone(), payload.library_path.clone(), payload.library_id.clone(), payload.specific_path);
        run_locked_scan(&db, &lock_id, &payload.library_path, scan).await;
    });

    StatusCode::ACCEPTED
}

/// How one library scan request ended.
#[derive(Debug, PartialEq)]
enum ScanRun {
    /// Another scan of the same library holds the lock; this one never started.
    Skipped,
    Finished,
    /// The scan returned an error (logged + a FAILED JobLog).
    Failed,
    /// The scan panicked (logged + a FAILED JobLog naming the panic).
    Crashed,
}

/// The text of a panic that ended a spawned task ("cancelled" when it didn't panic).
fn panic_text(err: tokio::task::JoinError) -> String {
    if !err.is_panic() {
        return "cancelled".to_string();
    }
    let payload = err.into_panic();
    payload
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".to_string())
}

/// Deletes every library-scan JobLock at engine start (#283). Only the engine takes these locks and
/// there is one engine, so any row still there was left by the previous process and would otherwise
/// skip that library's scans until it is 10 minutes old.
async fn clear_stale_scan_locks(db: &db::Db) -> u64 {
    match sqlx::query(r#"DELETE FROM "JobLock" WHERE substr(id, 1, 13) = 'LIBRARY_SCAN_'"#).execute(&db.pool).await {
        Ok(r) => {
            log::info!("[Scanner] Cleared {} library scan lock(s) left from before the restart.", r.rows_affected());
            r.rows_affected()
        }
        Err(e) => {
            log::warn!("[Scanner] Could not clear library scan locks at startup: {:?}", e);
            0
        }
    }
}

/// How often a running scan says it still runs: well under the ten minutes its lock lasts (beta.071). The lock
/// was written once, so any scan longer than that had a second one of the same library start beside it, and
/// both added the same new series.
const SCAN_LOCK_REFRESH: std::time::Duration = std::time::Duration::from_secs(120);

/// Runs one library scan under its per-library JobLock and always lets go of the lock afterwards,
/// a panic included (#278).
async fn run_locked_scan<F>(db: &db::Db, lock_id: &str, library_path: &str, scan: F) -> ScanRun
where
    F: std::future::Future<Output = anyhow::Result<()>> + Send + 'static,
{
    run_locked_scan_refreshing(db, lock_id, library_path, scan, SCAN_LOCK_REFRESH).await
}

async fn run_locked_scan_refreshing<F>(db: &db::Db, lock_id: &str, library_path: &str, scan: F, refresh: std::time::Duration) -> ScanRun
where
    F: std::future::Future<Output = anyhow::Result<()>> + Send + 'static,
{
    // Concurrency lock (parity with the pristine Node JobLock): refuse to start a second scan of the
    // SAME library while one is active, so overlapping scheduled+manual triggers can't race two
    // inserts of the same issue. Per-library so different libraries still scan concurrently. A stale
    // lock (>10 min, e.g. from an engine that died mid-scan) is atomically taken over; a running scan
    // keeps its own fresh.
    match sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"INSERT INTO "JobLock" (id, "lockedAt") VALUES ($1, {now})
           ON CONFLICT (id) DO UPDATE SET "lockedAt" = {now}
           WHERE {stale}"#,
        now = db.now_expr(),
        stale = db.older_than(r#""JobLock"."lockedAt""#, 600)
    )))
    .bind(lock_id)
    .execute(&db.pool)
    .await
    {
        Ok(r) if r.rows_affected() == 0 => {
            log::warn!("[Scanner] Library scan for '{}' already in progress; skipping.", library_path);
            return ScanRun::Skipped;
        }
        Err(e) => log::warn!("[Scanner] Non-fatal JobLock error, proceeding without lock: {:?}", e),
        _ => {}
    }

    let start_time = std::time::Instant::now();
    // The scan runs as its own task, so a panic inside it (#278: a str slice cut inside "á") comes
    // back here as a JoinError instead of unwinding past the lock release below.
    let mut running = tokio::spawn(scan);
    let joined = loop {
        tokio::select! {
            joined = &mut running => break joined,
            _ = tokio::time::sleep(refresh) => {
                let _ = sqlx::query(sqlx::AssertSqlSafe(format!(r#"UPDATE "JobLock" SET "lockedAt" = {} WHERE id = $1"#, db.now_expr())))
                    .bind(lock_id).execute(&db.pool).await;
            }
        }
    };
    let outcome = match joined {
        Ok(Ok(())) => ScanRun::Finished,
        Ok(Err(e)) => {
            log::error!("❌ Library scan failed: {:?}", e);
            write_failed_joblog(db, "LIBRARY_SCAN", start_time.elapsed().as_millis() as i32, format!("Library scan failed: {:?}", e)).await;
            ScanRun::Failed
        }
        Err(join_err) => {
            let why = panic_text(join_err);
            log::error!("❌ Library scan for '{}' crashed: {}", library_path, why);
            write_failed_joblog(db, "LIBRARY_SCAN", start_time.elapsed().as_millis() as i32, format!("Library scan crashed: {}", why)).await;
            ScanRun::Crashed
        }
    };

    let _ = sqlx::query(r#"DELETE FROM "JobLock" WHERE id = $1"#).bind(lock_id).execute(&db.pool).await;
    outcome
}

async fn handle_metadata_sync(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<MetadataRequest>,
) -> StatusCode {
    log::info!("Received request to route metadata synchronization to background threads.");

    tokio::spawn(async move {
        let db = state.db.clone();
        let start_time = std::time::Instant::now();
        match metadata::sync_metadata(state.db.clone(), payload.series_ids, payload.fetch_credits, payload.write_comicinfo).await {
            Ok(_) => notify_node("job_metadata_sync", "Metadata synchronization completed.").await,
            Err(e) => {
                log::error!("❌ Background Metadata Synchronization failed: {:?}", e);
                write_failed_joblog(&db, "METADATA_SYNC", start_time.elapsed().as_millis() as i32, format!("Metadata sync failed: {:?}", e)).await;
                notify_node("job_metadata_sync", "Metadata synchronization failed. Check the engine logs.").await;
            }
        }
    });

    StatusCode::ACCEPTED
}

async fn handle_metadata_embed(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<metadata_writer::EmbedRequest>,
) -> StatusCode {
    log::info!("Received request to embed metadata into archives.");

    tokio::spawn(async move {
        let db = state.db.clone();
        let start_time = std::time::Instant::now();

        match metadata_writer::process_embed_job(state.db.clone(), payload).await {
            Ok((success, fail, json_count)) => {
                let duration = start_time.elapsed().as_millis() as i32;
                let status = if fail > 0 { "COMPLETED_WITH_ERRORS" } else { "COMPLETED" };
                let msg = format!("Metadata embedding complete. Updated {} files. Failed: {}. Exported {} series.json files.", success, fail, json_count);
                
                log::info!("{}", msg);

                write_joblog(&db, "EMBED_METADATA", status, duration, msg).await;
            },
            Err(e) => {
                log::error!("❌ Background Metadata Embedding failed: {:?}", e);
                write_failed_joblog(&db, "EMBED_METADATA", start_time.elapsed().as_millis() as i32, format!("Metadata embedding failed: {:?}", e)).await;
            },
        }
    });

    StatusCode::ACCEPTED
}

#[derive(serde::Deserialize)]
struct ExportSeriesJsonRequest {
    series_ids: Option<Vec<String>>,
}

/// Standalone Mylar series.json export (the Node EXPORT_SERIES_JSON job forwards here).
/// Synchronous — file writes only, fast — so Node can log the counts in its own JobLog.
async fn handle_export_series_json(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<ExportSeriesJsonRequest>,
) -> Json<serde_json::Value> {
    log::info!("Received request to export Mylar series.json files.");
    let (exported, total) = metadata_writer::run_series_json_export(&state.db, payload.series_ids).await;
    log::info!("series.json export complete. Wrote {} of {} series folders.", exported, total);
    Json(serde_json::json!({ "exported": exported, "total": total }))
}

#[derive(serde::Deserialize)]
struct RefillBlanksRequest {
    series_id: String,
}

/// beta.031 (item 30): a series' Refill Blank Fields (refill.rs). SYNCHRONOUS like attach-sync, so the
/// button reports what it filled; the Metron half is the series' locked Metron issues missing a credit.
async fn handle_refill_blanks(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<RefillBlanksRequest>,
) -> Json<serde_json::Value> {
    let auth = metadata::metron_auth(&state.db.pool).await;
    let client = reqwest::Client::new();
    let base = scanner::metron_base_url();
    let metron = auth.as_ref().map(|auth| refill::MetronAccess { client: &client, auth, base: &base });
    match refill::refill_blank_fields(&state.db, &payload.series_id, metron).await {
        Ok(summary) => Json(serde_json::json!({ "ok": true, "summary": summary })),
        Err(e) => {
            log::error!("❌ Refill Blank Fields failed for series {}: {:?}", payload.series_id, e);
            Json(serde_json::json!({ "ok": false, "error": e.to_string() }))
        }
    }
}

/// #203 Phase 1: import/refresh an attached volume's issues. SYNCHRONOUS on purpose — the attach
/// dialog reports what the pass actually did ("claimed N · created M · K unclaimed"), so the route
/// waits for the numbers instead of firing a background job and guessing.
async fn handle_attach_sync(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<attached_volumes::AttachSyncRequest>,
) -> Json<serde_json::Value> {
    match attached_volumes::sync_request(&state.db, payload).await {
        Ok(summaries) => Json(serde_json::json!({ "ok": true, "results": summaries })),
        Err(e) => {
            log::error!("❌ Attached-volume sync failed: {:?}", e);
            Json(serde_json::json!({ "ok": false, "error": e.to_string() }))
        }
    }
}

async fn handle_search(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<AutomationRequest>,
) -> Json<SearchResponse> {
    log::info!("Received automation search request for: {} (request {})", payload.name, payload.request_id);

    let is_manga = payload.is_manga.unwrap_or(false);
    let skip_indexers = payload.skip_indexers.unwrap_or(false);
    let req_year = payload.year.clone();
    // The original series year (pack queries search against it); fall back to the dynamic year.
    let series_year = payload.series_year.clone().or_else(|| req_year.clone());

    // Pack isolation (beta.035): packs are only used when the global setting allows them AND the
    // request's series owns zero downloaded files; prioritization additionally needs its own flag.
    let global_allow_bulk = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'allow_bulk_packs'"#)
        .fetch_optional(&state.db.pool).await.ok().flatten().as_deref() == Some("true");
    let global_prioritize = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'prioritize_packs'"#)
        .fetch_optional(&state.db.pool).await.ok().flatten().as_deref() == Some("true");
    let use_packs = global_allow_bulk && payload.allow_packs.unwrap_or(false);
    let prioritize_packs = global_prioritize && use_packs;

    let acronyms = search_engine::get_custom_acronyms(&state.db.pool).await.unwrap_or_default();
    let year_str = req_year.clone().unwrap_or_default();
    let mut queries = search_engine::generate_search_queries(&payload.name, &year_str, &acronyms, prioritize_packs, use_packs);

    if !queries.contains(&payload.name) {
        queries.insert(0, payload.name.clone());
    }

    // Resolve the admin-configured source order (default: GetComics → Prowlarr).
    // skip_indexers (DDL-only requests) drops Prowlarr from the order.
    let ssp: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'search_source_priority'"#)
        .fetch_optional(&state.db.pool).await.ok().flatten();
    let mut source_order = search_engine::parse_search_source_order(ssp.as_deref());
    if skip_indexers {
        log::info!("skip_indexers set — excluding Prowlarr from the source order.");
        source_order.retain(|s| s != "prowlarr");
    }
    log::info!("Search source order for {}: [{}]", payload.name, source_order.join(", "));

    let run_get = source_order.iter().any(|s| s == "getcomics");
    let run_prow = source_order.iter().any(|s| s == "prowlarr");

    // Search every enabled source concurrently; the priority loop below picks the first that yields a
    // downloadable match.
    let (get_res_raw, prow_res_raw) = tokio::join!(
        async { if run_get {
            getcomics::search(&state.db.pool, &state.limiter, &queries, false, &payload.name, req_year.as_deref(), series_year.as_deref(), is_manga, Some(use_packs), &acronyms).await
        } else { Ok::<Vec<prowlarr::ProwlarrResult>, anyhow::Error>(Vec::new()) } },
        async { if run_prow {
            // Manga (beta.034): Prowlarr is also asked for "{Series} v03" and "{Series} Vol. 3" - the
            // way manga releases are named. GetComics keeps the list (its pacing).
            let prow_queries = search_engine::prowlarr_queries(&queries, &payload.name, is_manga);
            prowlarr::search(&state.db.pool, &state.limiter, &prow_queries, is_manga, true).await
        } else { Ok::<Vec<prowlarr::ProwlarrResult>, anyhow::Error>(Vec::new()) } }
    );

    // Drop blocklisted releases (previously-failed downloads) before stall counting + scoring (parity
    // with automation.ts failedItems): blocked if the list contains its title, download URL, GUID, or
    // info-hash (the latter cover Prowlarr's trackingHash = infoHash||guid||downloadUrl).
    let blocklist = payload.failed_links.clone().unwrap_or_default();
    let not_blocked = |r: &prowlarr::ProwlarrResult| -> bool {
        !blocklist.iter().any(|f| {
            f == &r.title || f == &r.download_url || f == &r.guid || r.info_hash.as_deref() == Some(f.as_str())
        })
    };
    // What each source answered, before the blocklist - for the no-match summary (beta.008).
    let found = |raw: &anyhow::Result<Vec<prowlarr::ProwlarrResult>>| (raw.is_err(), raw.as_ref().map_or(0, |v| v.len()));
    let ((get_err, get_found), (prow_err, prow_found)) = (found(&get_res_raw), found(&prow_res_raw));
    // beta.057: GetComics waited out its rate limit - when nothing else matches, Node searches again when it ends.
    let get_paused_until = getcomics::paused_until_of(&get_res_raw);
    let get_res: Vec<prowlarr::ProwlarrResult> = get_res_raw.unwrap_or_default().into_iter().filter(|r| not_blocked(r)).collect();
    let prow_res: Vec<prowlarr::ProwlarrResult> = prow_res_raw.unwrap_or_default().into_iter().filter(|r| not_blocked(r)).collect();

    let mut best_match: Option<prowlarr::ProwlarrResult> = None;
    // A GetComics match whose only hosters are user-disabled is held here, then surfaced as a MANUAL_DDL
    // link if nothing else wins (parity with automation.ts fallbackManualUrl).
    let mut manual_fallback: Option<(String, String)> = None;
    // Ranked DDL links for the chosen match — Node tries them in order at download time.
    let mut ddl_candidates: Vec<DdlCandidate> = Vec::new();

    // Section-target a multi-pack GetComics article to the requested issue (node main beta.047): only
    // when the request explicitly names an issue (same marker rule as Node's caller); the dynamic
    // per-issue year disambiguates same-numbered issues across volumes. Derived once, outside the
    // source loop (it depends only on the request itself).
    let re_target_issue = regex::Regex::new(r"(?i)(?:#|issue\s*#?|ch(?:apter)?\s*\.?)\s*0*(-?\d+(?:\.\d+)?)").unwrap();
    let dl_target = re_target_issue.captures(&payload.name)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<f32>().ok())
        .map(|n| getcomics::DeepLinkTarget { issue_num: n, year: req_year.clone() });

    // Evaluate sources in the configured priority order; the first downloadable match wins.
    for source in &source_order {
        match source.as_str() {
            "getcomics" => {
                if get_res.is_empty() { continue; }

                // Multiple distinct GetComics editions for one request → stall for human review. This is
                // a GetComics-specific ambiguity (curated articles); Prowlarr's many results are
                // resolved by scoring instead, so the stall doesn't apply there.
                let editions: std::collections::HashSet<String> =
                    get_res.iter().map(|r| search_engine::normalize_edition_title(&r.title)).collect();
                if get_res.len() > 1 && editions.len() > 1 {
                    log::warn!("Multiple distinct DDL editions found for {}. Stalling for admin review.", payload.name);
                    return Json(SearchResponse { success: false, best_match: None, stall_for_review: true, stall_reason: None, manual_ddl: None, ddl_candidates: Vec::new(), search_note: None, retry_at: None });
                }

                // GetComics results are already relevance-filtered in getcomics::search → operator
                // junk/exclude lists + scoring only (skip_relevance = true).
                if let Ok(Some(mut best_ddl)) = search_engine::filter_and_score(
                    &state.db.pool, get_res.clone(), &payload.name, is_manga, req_year.clone(), series_year.clone(), true, Some(use_packs), &acronyms
                ).await {
                    // Resolve the article to concrete hoster links; scrape_deep_link drops disabled
                    // hosters, so an empty list means no enabled hoster can serve this match.
                    let outcome = getcomics::scrape_deep_link(&state.db.pool, &state.limiter, &best_ddl.download_url, dl_target.as_ref())
                        .await.unwrap_or(getcomics::DeepLinkOutcome::Links(Vec::new()));
                    let candidates = match outcome {
                        getcomics::DeepLinkOutcome::Ambiguous => {
                            // Multi-pack page and no single archive cleanly contains the requested issue —
                            // grabbing an arbitrary archive would download the wrong volume, so stall for
                            // the admin to pick via Interactive Search (parity with automation.ts beta.047).
                            log::warn!("[GetComics] \"{}\" is a multi-pack page and no single archive cleanly matched {}. Stalling for admin review.", best_ddl.title, payload.name);
                            return Json(SearchResponse {
                                success: false,
                                best_match: None,
                                stall_for_review: true,
                                stall_reason: Some(format!(
                                    "GetComics lists **{}** only on a multi-pack page with several separate archives, and none cleanly contains the requested issue. Please use Interactive Search in the Active Downloads queue to select the correct archive.",
                                    payload.name
                                )),
                                manual_ddl: None,
                                ddl_candidates: Vec::new(),
                                search_note: None,
                                retry_at: None,
                            });
                        }
                        getcomics::DeepLinkOutcome::Links(c) => c,
                    };
                    if let Some(top) = candidates.first() {
                        log::info!("[GetComics] Matched a Direct Download for {}.", payload.name);
                        best_ddl.download_url = top.url.clone();
                        best_ddl.indexer = top.hoster.clone();
                        ddl_candidates = candidates.iter()
                            .map(|c| DdlCandidate { url: c.url.clone(), hoster: c.hoster.clone(), via_redirect: c.via_redirect })
                            .collect();
                        best_match = Some(best_ddl);
                        break;
                    } else if manual_fallback.is_none() {
                        log::warn!("[GetComics] Best match for {} has no enabled hoster. Holding the manual link and trying the next source...", payload.name);
                        manual_fallback = Some((best_ddl.download_url.clone(), best_ddl.title.clone()));
                    }
                }
            }
            "prowlarr" => {
                if prow_res.is_empty() { continue; }
                if let Ok(Some(best_prow)) = search_engine::filter_and_score(
                    &state.db.pool, prow_res.clone(), &payload.name, is_manga, req_year.clone(), series_year.clone(), false, Some(use_packs), &acronyms
                ).await {
                    log::info!("[Prowlarr] Matched an indexer release for {}.", payload.name);
                    best_match = Some(best_prow);
                    break;
                }
            }
            _ => {}
        }
    }

    // DDL deep-links are already resolved above; Prowlarr results are torrents/usenet, returned as-is.
    if let Some(best) = best_match {
        return Json(SearchResponse { success: true, best_match: Some(best), stall_for_review: false, stall_reason: None, manual_ddl: None, ddl_candidates, search_note: None, retry_at: None });
    }

    // Nothing auto-downloadable. If we held a GetComics link and GetComics is an enabled hoster, surface
    // it for manual download (parity with the automation.ts MANUAL_DDL fallback).
    let gc_no_hoster = manual_fallback.is_some();
    if let Some((url, name)) = manual_fallback {
        if getcomics::is_getcomics_enabled(&state.db.pool).await {
            log::warn!("No downloadable release for {}. Reverting to the GetComics manual DDL fallback.", payload.name);
            return Json(SearchResponse { success: false, best_match: None, stall_for_review: false, stall_reason: None, manual_ddl: Some(ManualDdl { url, name }), ddl_candidates: Vec::new(), search_note: None, retry_at: None });
        }
    }

    // WHY nothing was found, source by source (beta.008): logged, and returned for the request's note.
    let summary = search_engine::summarize_search(&source_order, &[
        search_engine::SourceRun { source: "getcomics", errored: get_err, found: get_found, kept: get_res.len(), no_hoster: gc_no_hoster, paused: get_paused_until.is_some() },
        search_engine::SourceRun { source: "prowlarr", errored: prow_err, found: prow_found, kept: prow_res.len(), no_hoster: false, paused: false },
    ]);
    let note = search_engine::describe_search_summary(&summary);
    log::warn!("No valid release found for {} after checking all sources: {}", payload.name, note);
    Json(SearchResponse { success: false, best_match: None, stall_for_review: false, stall_reason: None, manual_ddl: None, ddl_candidates: Vec::new(), search_note: Some(note), retry_at: get_paused_until })
}

async fn handle_interactive_search(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<InteractiveSearchQuery>,
) -> Json<InteractiveResponse> {
    log::info!("Received Interactive Search request for: {}", payload.query);
    
    // Prowlarr gets a specific→broad query ladder walked in first-hit mode: the raw modal term
    // alone ("…49 2026") misses zero-padded scene names ("…049…") and year-less tracker names
    // entirely, because newznab free-text search AND-matches every token (field report on
    // SIKTC #49). GetComics keeps the single raw query — it fans out / paginates internally
    // (getcomics::interactive_query_variants incl. de-pad), so handing it the ladder would multiply
    // its anti-ban throttle.
    let ladder = search_engine::interactive_search_ladder(&payload.query, payload.year.as_deref());
    log::info!("[Interactive] Prowlarr query ladder ({} rung(s)): {:?}", ladder.len(), ladder);
    let queries = vec![payload.query.clone()];
    let is_manga = payload.is_manga.unwrap_or(false);
    // The GetComics filter compares acronym-expanded words on both sides ("TMNT" vs "Teenage
    // Mutant Ninja Turtles"), interactive included.
    let acronyms = search_engine::get_custom_acronyms(&state.db.pool).await.unwrap_or_default();

    let (prow_res, get_res) = tokio::join!(
        prowlarr::search(&state.db.pool, &state.limiter, &ladder, is_manga, false),
        getcomics::search(&state.db.pool, &state.limiter, &queries, true, &payload.query, payload.year.as_deref(), payload.year.as_deref(), is_manga, None, &acronyms),
    );

    Json(InteractiveResponse {
        prowlarr: prow_res.unwrap_or_default(),
        getcomics: get_res.unwrap_or_default(),
    })
}

#[derive(serde::Deserialize)]
struct ScrapeRequest {
    url: String,
    /// The requested issue number, when the request names one — enables multi-pack section targeting.
    #[serde(default)]
    issue_num: Option<f32>,
    /// Dynamic per-issue year, to disambiguate same-numbered issues across volumes.
    #[serde(default)]
    year: Option<String>,
}

#[derive(serde::Serialize)]
struct ScrapeResponse {
    success: bool,
    /// True when the article is a multi-pack page and no single archive cleanly contains the requested
    /// issue — the caller should NOT grab an arbitrary archive (it may be the wrong volume).
    ambiguous: bool,
    /// Ranked enabled-hoster links (highest priority first); empty when none resolved.
    links: Vec<getcomics::DeepLinkResult>,
}

/// Resolve a GetComics article page to concrete, enabled-hoster download links — the same
/// section-targeting logic the automated search uses. Node's retry/manual routes forward here instead
/// of their own flat scraper so a multi-pack article can't hand back the wrong volume's archive.
async fn handle_getcomics_scrape(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<ScrapeRequest>,
) -> Json<ScrapeResponse> {
    let target = payload.issue_num.map(|n| getcomics::DeepLinkTarget { issue_num: n, year: payload.year.clone() });
    match getcomics::scrape_deep_link(&state.db.pool, &state.limiter, &payload.url, target.as_ref()).await {
        Ok(getcomics::DeepLinkOutcome::Links(links)) => Json(ScrapeResponse { success: true, ambiguous: false, links }),
        Ok(getcomics::DeepLinkOutcome::Ambiguous) => Json(ScrapeResponse { success: false, ambiguous: true, links: Vec::new() }),
        Err(e) => {
            log::warn!("[GetComics] scrape endpoint failed for {}: {:?}", payload.url, e);
            Json(ScrapeResponse { success: false, ambiguous: false, links: Vec::new() })
        }
    }
}

/// #209: follow a GetComics /dls/ redirect to the mirror it points at, for a candidate the scraper
/// classified by its button label. Node hands the landed URL to the hoster's resolver (PixelDrain
/// needs its /u/<id> form); a failure here just moves Node on to the next candidate.
#[derive(Deserialize)]
struct ResolveRequest {
    url: String,
}

#[derive(Serialize)]
struct ResolveResponse {
    success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    landed_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

async fn handle_getcomics_resolve(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<ResolveRequest>,
) -> Json<ResolveResponse> {
    match getcomics::resolve_redirect(&state.db.pool, &payload.url).await {
        Ok(Some(landed)) => Json(ResolveResponse { success: true, landed_url: Some(landed), error: None }),
        Ok(None) => Json(ResolveResponse {
            success: false,
            landed_url: None,
            error: Some("redirect stayed on getcomics.org (challenge not cleared, or no solver configured)".to_string()),
        }),
        Err(e) => {
            log::warn!("[GetComics] resolve endpoint failed for {}: {:?}", payload.url, e);
            Json(ResolveResponse { success: false, landed_url: None, error: Some(e.to_string()) })
        }
    }
}

async fn handle_matcher_sweep(State(state): State<Arc<AppState>>) -> StatusCode {
    log::info!("Received request to run the unmatched-series retry sweep.");

    tokio::spawn(async move {
        let db = state.db.clone();
        let start_time = std::time::Instant::now();
        match matcher::run_unmatched_sweep(state.db.clone()).await {
            Ok(outcome) => {
                let duration = start_time.elapsed().as_millis() as i32;
                write_joblog(&db, "UNMATCHED_SWEEP", "COMPLETED", duration, outcome.summary.clone()).await;
                // Notify only when the sweep actually matched something — an hourly "nothing to do"
                // would train admins to ignore the event entirely.
                if outcome.matched > 0 {
                    notify_node("job_unmatched_sweep", outcome.summary.trim_start_matches("[Matcher] ")).await;
                }
            }
            Err(e) => {
                let duration = start_time.elapsed().as_millis() as i32;
                log::error!("[Matcher] Unmatched sweep failed: {:?}", e);
                matcher::record_sweep_result(&db, serde_json::json!({
                    "status": "FAILED", "error": e.to_string(), "finishedAt": matcher::now_ms(),
                })).await;
                write_joblog(&db, "UNMATCHED_SWEEP", "FAILED", duration, format!("Unmatched sweep failed: {}", e)).await;
                notify_node("job_unmatched_sweep", "The unmatched-series sweep failed. Check the engine logs.").await;
            }
        }
    });

    StatusCode::OK
}

async fn handle_watched_sync(State(state): State<Arc<AppState>>) -> StatusCode {
    log::info!("Received request to process Watched Folder.");

    // One sweep at a time (#240): a trigger during a sweep becomes one more sweep after it.
    let spawned = watched_sync::spawn_exclusive(&watched_sync::WATCHED_SWEEP, move || {
        let db = state.db.clone();
        async move {
            let start_time = std::time::Instant::now();

            match watched_sync::process_watched_folder(db.clone()).await {
                Ok((_success, _unmatched, details)) => {
                    let duration = start_time.elapsed().as_millis() as i32;
                    log::info!("{}", details);

                    write_joblog(&db, "WATCHED_FOLDER_SYNC", "COMPLETED", duration, details).await;
                },
                Err(e) => {
                    log::error!("❌ Background Watched Sync failed: {:?}", e);
                    write_failed_joblog(&db, "WATCHED_FOLDER_SYNC", start_time.elapsed().as_millis() as i32, format!("Watched folder sync failed: {:?}", e)).await;
                },
            }
        }
    });
    if spawned.is_none() {
        log::info!("[Watched Sync] A sweep is already running; it will sweep once more when it finishes.");
    }

    StatusCode::ACCEPTED
}

async fn handle_backup(State(state): State<Arc<AppState>>) -> StatusCode {
    log::info!("Received request to run Database Backup.");

    tokio::spawn(async move {
        let db = state.db.clone();
        let start_time = std::time::Instant::now();

        match backup::process_backup(db.clone()).await {
            Ok((_, details)) => {
                let duration = start_time.elapsed().as_millis() as i32;
                log::info!("{}", details);
                notify_node("job_db_backup", &details).await;

                write_joblog(&db, "DATABASE_BACKUP", "COMPLETED", duration, details).await;
            },
            Err(e) => {
                log::error!("❌ Background Database Backup failed: {:?}", e);
                write_failed_joblog(&db, "DATABASE_BACKUP", start_time.elapsed().as_millis() as i32, format!("Database backup failed: {:?}", e)).await;
                notify_node("job_db_backup", "Database backup failed. Check the engine logs.").await;
            },
        }
    });

    StatusCode::ACCEPTED
}

async fn handle_discover_sync(State(state): State<Arc<AppState>>) -> StatusCode {
    log::info!("Received request to run Discover Sync.");

    tokio::spawn(async move {
        let db = state.db.clone();
        let start_time = std::time::Instant::now();

        match discover::run_discover_sync(state.db.clone()).await {
            Ok((_count, details)) => {
                let duration = start_time.elapsed().as_millis() as i32;
                log::info!("{}", details);

                write_joblog(&db, "DISCOVER_SYNC", "COMPLETED", duration, details).await;
            },
            Err(e) => {
                log::error!("❌ Background Discover Sync failed: {:?}", e);
                write_failed_joblog(&db, "DISCOVER_SYNC", start_time.elapsed().as_millis() as i32, format!("Discover sync failed: {:?}", e)).await;
            },
        }
    });

    StatusCode::ACCEPTED
}

/// FOR_YOU_SYNC (library-aware recommendations, Beta B): rebuilds the `discover_cache_for_you`
/// cache from the SeriesCredit ledger. Accept-then-background like the Discover sync; the JobLog
/// carries the outcome.
async fn handle_for_you_sync(State(state): State<Arc<AppState>>) -> StatusCode {
    log::info!("Received request to run the For-You recommendations sync.");

    tokio::spawn(async move {
        let db = state.db.clone();
        let start_time = std::time::Instant::now();

        match recommendations::run_for_you_sync(state.db.clone()).await {
            Ok((_count, details)) => {
                let duration = start_time.elapsed().as_millis() as i32;
                log::info!("[For You] {}", details);
                write_joblog(&db, "FOR_YOU_SYNC", "COMPLETED", duration, details).await;
            },
            Err(e) => {
                log::error!("❌ Background For-You sync failed: {:?}", e);
                write_failed_joblog(&db, "FOR_YOU_SYNC", start_time.elapsed().as_millis() as i32, format!("For-You sync failed: {:?}", e)).await;
            },
        }
    });

    StatusCode::ACCEPTED
}

/// SERIES_MONITOR (heavy half). Synchronous — Node needs the candidates to create requests + trigger
/// searches, so this awaits the full multi-minute fetch and returns skeleton count + candidates.
async fn handle_monitor_sync(State(state): State<Arc<AppState>>) -> Result<Json<monitor::MonitorOutput>, StatusCode> {
    log::info!("Received request to run Series Monitor (fetch/match/skeleton phase).");
    match monitor::run_series_monitor(state.db.clone()).await {
        Ok(out) => {
            log::info!("Series Monitor engine phase complete: {} skeletons, {} candidates.", out.skeletons_created, out.candidates.len());
            Ok(Json(out))
        }
        Err(e) => {
            log::error!("❌ Series Monitor engine phase failed: {:?}", e);
            Err(StatusCode::INTERNAL_SERVER_ERROR)
        }
    }
}

/// Streams a single DDL (raw byte pump + stall-watchdog + progress). Synchronous — Node awaits the
/// result to know whether to hand off to the importer. The Mega SDK path + hoster resolution + the
/// failure alert stay in Node.
async fn handle_download_stream(
    State(state): State<Arc<AppState>>,
    Json(req): Json<download::StreamRequest>,
) -> Json<download::StreamResponse> {
    log::info!("[Internal DL] Streaming download for request {} -> {}", req.request_id, req.dest_path);
    match download::stream_download(&state.db.pool, req).await {
        Ok(final_path) => {
            log::info!("[Internal DL] Engine stream complete: {}", final_path);
            Json(download::StreamResponse { success: true, final_path: Some(final_path), error: None })
        }
        Err(e) => {
            log::error!("[Internal DL] Engine stream failed: {:?}", e);
            Json(download::StreamResponse { success: false, final_path: None, error: Some(e.to_string()) })
        }
    }
}

async fn handle_ghost_check(State(state): State<Arc<AppState>>) -> StatusCode {
    log::info!("Received request to run Ghost File Diagnostics.");

    tokio::spawn(async move {
        let db = state.db.clone();
        let start_time = std::time::Instant::now();

        match diagnostics::run_ghost_check(db.clone()).await {
            Ok((_, _, details)) => {
                let duration = start_time.elapsed().as_millis() as i32;
                log::info!("{}", details);
                notify_node("job_diagnostics", &details).await;

                write_joblog(&db, "DIAGNOSTICS", "COMPLETED", duration, details).await;
            }
            Err(e) => {
                log::error!("❌ Ghost File Diagnostics failed: {:?}", e);
                write_failed_joblog(&db, "DIAGNOSTICS", start_time.elapsed().as_millis() as i32, format!("Ghost check failed: {:?}", e)).await;
                notify_node("job_diagnostics", "Ghost file diagnostics failed. Check the engine logs.").await;
            }
        }
    });

    StatusCode::ACCEPTED
}

async fn handle_storage_scan(State(state): State<Arc<AppState>>) -> StatusCode {
    log::info!("Received request to run Deep Storage Scan.");

    tokio::spawn(async move {
        let db = state.db.clone();
        let start_time = std::time::Instant::now();

        match diagnostics::run_storage_scan(db.clone()).await {
            Ok((_, _, details)) => {
                let duration = start_time.elapsed().as_millis() as i32;
                log::info!("{}", details);
                notify_node("job_diagnostics", &details).await;

                write_joblog(&db, "STORAGE_SCAN", "COMPLETED", duration, details).await;
            }
            Err(e) => {
                log::error!("❌ Deep Storage Scan failed: {:?}", e);
                write_failed_joblog(&db, "STORAGE_SCAN", start_time.elapsed().as_millis() as i32, format!("Storage scan failed: {:?}", e)).await;
                notify_node("job_diagnostics", "Deep storage scan failed. Check the engine logs.").await;
            }
        }
    });

    StatusCode::ACCEPTED
}

#[derive(Serialize)]
struct OrphanResponse {
    success: bool,
    orphaned_files: Vec<String>,
}

async fn handle_orphan_scan(State(state): State<Arc<AppState>>) -> Json<OrphanResponse> {
    log::info!("Received request to run Orphaned File Scan.");
    
    match diagnostics::run_orphan_scan(state.db.clone()).await {
        Ok(orphans) => {
            log::info!("Manual Orphan Scan complete. Found {} orphaned files.", orphans.len());
            Json(OrphanResponse { success: true, orphaned_files: orphans })
        },
        Err(e) => {
            log::error!("❌ Orphan Scan failed: {:?}", e);
            Json(OrphanResponse { success: false, orphaned_files: vec![] })
        }
    }
}

#[derive(Deserialize)]
struct OrphanInspectRequest {
    paths: Vec<String>,
}

async fn handle_orphan_inspect(
    State(state): State<Arc<AppState>>,
    Json(req): Json<OrphanInspectRequest>,
) -> Result<Json<Vec<diagnostics::OrphanDetails>>, StatusCode> {
    diagnostics::inspect_orphans(&state.db, req.paths).await.map(Json).map_err(|e| {
        log::error!("Orphan inspection failed: {e:?}");
        StatusCode::INTERNAL_SERVER_ERROR
    })
}

async fn handle_integrity_scan(State(state): State<Arc<AppState>>) -> StatusCode {
    log::info!("Received request to run Archive Integrity Scan.");

    tokio::spawn(async move {
        let db = state.db.clone();
        let start_time = std::time::Instant::now();

        match diagnostics::run_integrity_scan(db.clone()).await {
            Ok((_, _, details)) => {
                let duration = start_time.elapsed().as_millis() as i32;
                log::info!("{}", details);

                write_joblog(&db, "DIAGNOSTICS", "COMPLETED", duration, details).await;
            }
            Err(e) => {
                log::error!("❌ Archive Integrity Scan failed: {:?}", e);
                write_failed_joblog(&db, "DIAGNOSTICS", start_time.elapsed().as_millis() as i32, format!("Integrity scan failed: {:?}", e)).await;
            }
        }
    });

    StatusCode::ACCEPTED
}
