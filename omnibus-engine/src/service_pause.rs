// A download service that throttles us is paused for a while (v1.4.12-beta.035): one SystemSetting row
// per service, download_pause_<service>, holding camelCase JSON the web app reads and writes too
// (src/lib/service-pause.ts, its twin). The engine arms GetComics when it answers a download or a
// redirect with 429 past the backoff, and clears it when a getcomics.org download goes through. Node's
// queue skips a paused service's links and the retry cron waits for the pause to end.
//
// Arm keeps the LATER end and counts strikes (a lost update in a race is harmless: the next 429 re-arms).
// Clear is a compare-and-swap that only a success started after the last arm may do. A corrupt row is
// "not paused"; an end past the cap reads as the cap.
use serde::{Deserialize, Serialize};

pub const GETCOMICS: &str = "getcomics";
const MINUTE_MS: i64 = 60_000;
/// GetComics' rate-limit pause never runs longer than an hour.
pub const GETCOMICS_RATE_LIMIT_CAP_MS: i64 = 60 * MINUTE_MS;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServicePause {
    pub blocked_until: i64,
    pub reason: String,
    pub since: i64,
    pub strikes: i64,
    pub updated_at: i64,
}

pub fn pause_key(service: &str) -> String {
    format!("download_pause_{service}")
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// GetComics' rate-limit window for its `strikes`-th 429 in a row: its Retry-After when it sent one, else
/// 5 minutes doubling; at least a minute, at most the cap. (Node's pauseWindowMs, same numbers.)
pub fn rate_limit_window_ms(strikes: i64, retry_after_ms: Option<i64>) -> i64 {
    let doubling = 5 * MINUTE_MS * (1i64 << (strikes.clamp(1, 16) - 1));
    let window = retry_after_ms.filter(|ms| *ms > 0).unwrap_or(doubling);
    window.clamp(MINUTE_MS, GETCOMICS_RATE_LIMIT_CAP_MS)
}

fn cap_ms(reason: &str) -> i64 {
    if reason == "cloudflare" { 2 * GETCOMICS_RATE_LIMIT_CAP_MS } else { GETCOMICS_RATE_LIMIT_CAP_MS }
}

/// A stored GetComics pause, or None when absent or corrupt; an end past the cap reads as the cap.
pub fn parse_pause(raw: Option<&str>, now: i64) -> Option<ServicePause> {
    let mut p: ServicePause = serde_json::from_str(raw?).ok()?;
    if !["rate_limited", "cloudflare", "quota"].contains(&p.reason.as_str()) {
        return None;
    }
    p.blocked_until = p.blocked_until.min(now + cap_ms(&p.reason));
    p.strikes = p.strikes.max(1);
    Some(p)
}

/// The pause after one more 429: the later of the running pause's end and this strike's window.
pub fn next_rate_limit_pause(prev: Option<&ServicePause>, retry_after_ms: Option<i64>, now: i64) -> ServicePause {
    let strikes = prev.map(|p| p.strikes).unwrap_or(0) + 1;
    let end = now + rate_limit_window_ms(strikes, retry_after_ms);
    let running = prev.filter(|p| p.blocked_until > now).map(|p| p.blocked_until).unwrap_or(0);
    ServicePause {
        blocked_until: running.max(end),
        reason: "rate_limited".into(),
        since: prev.map(|p| p.since).filter(|s| *s > 0).unwrap_or(now),
        strikes,
        updated_at: now,
    }
}

async fn read_raw(db: &sqlx::AnyPool, key: &str) -> Option<String> {
    sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = $1"#)
        .bind(key)
        .fetch_optional(db).await.ok().flatten()
}

/// Pauses GetComics for its rate limit (or extends the pause). Best effort.
pub async fn arm_getcomics_rate_limit(db: &sqlx::AnyPool, retry_after_ms: Option<i64>) {
    let key = pause_key(GETCOMICS);
    let now = now_ms();
    let prev = parse_pause(read_raw(db, &key).await.as_deref(), now);
    let next = next_rate_limit_pause(prev.as_ref(), retry_after_ms, now);
    let Ok(value) = serde_json::to_string(&next) else { return };
    let written = sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#)
        .bind(&key).bind(&value).execute(db).await;
    if written.is_ok() {
        log::warn!("[Pause] GetComics is rate limiting downloads: paused for {}s (strike {}).", (next.blocked_until - now) / 1000, next.strikes);
    }
}

/// When GetComics' running RATE-LIMIT pause ends (epoch ms), or None (beta.057: automated searches wait it
/// out). A Cloudflare pause is about its download links (/dls/), not its search pages, so it stops no search.
pub async fn getcomics_rate_limited_until(db: &sqlx::AnyPool) -> Option<i64> {
    let now = now_ms();
    rate_limited_until(parse_pause(read_raw(db, &pause_key(GETCOMICS)).await.as_deref(), now).as_ref(), now)
}

/// A pause's end when it is a rate limit still running at `now`.
pub fn rate_limited_until(pause: Option<&ServicePause>, now: i64) -> Option<i64> {
    pause.filter(|p| p.reason == "rate_limited" && p.blocked_until > now).map(|p| p.blocked_until)
}

/// Ends GetComics' pause after a download that started at `started_ms` went through - unless it was armed
/// after that. A compare-and-swap: an arm landing meanwhile stays. True when a pause was cleared.
pub async fn clear_getcomics_if_armed_before(db: &sqlx::AnyPool, started_ms: i64) -> bool {
    let key = pause_key(GETCOMICS);
    let Some(raw) = read_raw(db, &key).await else { return false };
    if parse_pause(Some(&raw), now_ms()).is_some_and(|p| p.updated_at > started_ms) {
        return false;
    }
    let cleared = sqlx::query(r#"DELETE FROM "SystemSetting" WHERE key = $1 AND value = $2"#)
        .bind(&key).bind(&raw).execute(db).await
        .map(|r| r.rows_affected() > 0).unwrap_or(false);
    if cleared {
        log::info!("[Pause] A GetComics download went through; its pause is over.");
    }
    cleared
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn the_window_doubles_follows_retry_after_and_stays_within_bounds() {
        assert_eq!(rate_limit_window_ms(1, None), 5 * MINUTE_MS);
        assert_eq!(rate_limit_window_ms(2, None), 10 * MINUTE_MS);
        assert_eq!(rate_limit_window_ms(4, None), 40 * MINUTE_MS);
        assert_eq!(rate_limit_window_ms(5, None), GETCOMICS_RATE_LIMIT_CAP_MS);
        assert_eq!(rate_limit_window_ms(99, None), GETCOMICS_RATE_LIMIT_CAP_MS);
        assert_eq!(rate_limit_window_ms(1, Some(120_000)), 120_000, "Retry-After wins");
        assert_eq!(rate_limit_window_ms(1, Some(5_000)), MINUTE_MS, "at least a minute");
        assert_eq!(rate_limit_window_ms(1, Some(10 * GETCOMICS_RATE_LIMIT_CAP_MS)), GETCOMICS_RATE_LIMIT_CAP_MS);
    }

    #[test]
    fn arming_keeps_the_later_end_and_counts_strikes() {
        let now = 1_000_000_000_000;
        let first = next_rate_limit_pause(None, None, now);
        assert_eq!((first.blocked_until, first.strikes, first.since, first.updated_at), (now + 5 * MINUTE_MS, 1, now, now));
        let second = next_rate_limit_pause(Some(&first), None, now + MINUTE_MS);
        assert_eq!(second.strikes, 2);
        assert_eq!(second.blocked_until, now + MINUTE_MS + 10 * MINUTE_MS);
        assert_eq!(second.since, now, "the run of strikes keeps its start");
        // A short Retry-After never shortens a running pause.
        let third = next_rate_limit_pause(Some(&second), Some(60_000), now + 2 * MINUTE_MS);
        assert_eq!(third.blocked_until, second.blocked_until);
    }

    #[test]
    fn a_missing_or_corrupt_row_is_not_paused_and_an_end_past_the_cap_reads_as_the_cap() {
        let now = 1_000_000_000_000;
        assert_eq!(parse_pause(None, now), None);
        assert_eq!(parse_pause(Some("{not json"), now), None);
        assert_eq!(parse_pause(Some(r#"{"blockedUntil":1,"reason":"nap","since":0,"strikes":1,"updatedAt":0}"#), now), None);
        let far = format!(r#"{{"blockedUntil":{},"reason":"rate_limited","since":{now},"strikes":3,"updatedAt":{now}}}"#, now + 99 * GETCOMICS_RATE_LIMIT_CAP_MS);
        assert_eq!(parse_pause(Some(&far), now).unwrap().blocked_until, now + GETCOMICS_RATE_LIMIT_CAP_MS);
        // The web app's JSON (camelCase) reads as-is.
        let node = format!(r#"{{"blockedUntil":{},"reason":"cloudflare","since":{now},"strikes":2,"updatedAt":{now}}}"#, now + 30 * MINUTE_MS);
        assert_eq!(parse_pause(Some(&node), now).unwrap().reason, "cloudflare");
    }

    /// A scratch database with the SystemSetting table (the pattern of getcomics.rs' 429 tests).
    pub(crate) async fn scratch_with_settings() -> crate::db::Db {
        let dir = std::env::temp_dir().join(format!("omnibus_pause_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("pause.db");
        std::fs::File::create(&file).unwrap();
        let db = crate::db::Db::connect(&format!("file:{}", file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        sqlx::query(r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#).execute(&db.pool).await.unwrap();
        db
    }

    /// The stored GetComics pause, as the web app would read it.
    pub(crate) async fn stored_getcomics_pause(db: &sqlx::AnyPool) -> Option<ServicePause> {
        parse_pause(read_raw(db, &pause_key(GETCOMICS)).await.as_deref(), now_ms())
    }

    #[tokio::test]
    async fn only_a_success_started_after_the_last_arm_clears_the_pause() {
        let owned = scratch_with_settings().await;
        let db = &owned.pool;
        let before = now_ms() - 1_000;
        arm_getcomics_rate_limit(db, None).await;
        let raw = read_raw(db, &pause_key(GETCOMICS)).await.unwrap();
        let p = parse_pause(Some(&raw), now_ms()).unwrap();
        assert_eq!(p.strikes, 1);
        assert!(p.blocked_until > now_ms() + 4 * MINUTE_MS);

        // A download that started before the 429 doesn't end the pause.
        assert!(!clear_getcomics_if_armed_before(db, before).await);
        assert!(read_raw(db, &pause_key(GETCOMICS)).await.is_some());

        // A second 429 counts a second strike.
        arm_getcomics_rate_limit(db, Some(90_000)).await;
        let p2 = parse_pause(read_raw(db, &pause_key(GETCOMICS)).await.as_deref(), now_ms()).unwrap();
        assert_eq!(p2.strikes, 2);

        // One started after it does.
        assert!(clear_getcomics_if_armed_before(db, now_ms() + 1).await);
        assert!(read_raw(db, &pause_key(GETCOMICS)).await.is_none());
        assert!(!clear_getcomics_if_armed_before(db, now_ms()).await, "nothing left to clear");
    }

    // beta.057: only a running rate limit stops an automated search.
    #[test]
    fn only_a_running_rate_limit_stops_a_search() {
        let now = 1_000_000_000_000;
        let p = |reason: &str, until: i64| ServicePause { blocked_until: until, reason: reason.into(), since: now, strikes: 1, updated_at: now };
        assert_eq!(rate_limited_until(Some(&p("rate_limited", now + 60_000)), now), Some(now + 60_000));
        assert_eq!(rate_limited_until(Some(&p("rate_limited", now - 1)), now), None, "over");
        assert_eq!(rate_limited_until(Some(&p("cloudflare", now + 60_000)), now), None, "a Cloudflare pause is about downloads");
        assert_eq!(rate_limited_until(None, now), None);
    }

    #[tokio::test]
    async fn the_stored_rate_limit_is_read_back() {
        let owned = scratch_with_settings().await;
        assert_eq!(getcomics_rate_limited_until(&owned.pool).await, None);
        arm_getcomics_rate_limit(&owned.pool, Some(120_000)).await;
        let until = getcomics_rate_limited_until(&owned.pool).await.expect("rate limited");
        assert!(until > now_ms() + 100_000 && until <= now_ms() + 120_000);
    }
}
