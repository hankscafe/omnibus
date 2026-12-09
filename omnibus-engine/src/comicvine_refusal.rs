//! A ComicVine 401/403, named. ComicVine sits behind Cloudflare, so a 403 can mean five different
//! things, and only the reply's body and headers tell them apart:
//!   - Cloudflare challenging the server's IP (`cf-mitigated: challenge`, a "Just a moment..." page).
//!     A browser passes it; an app can't. Usual cause: traffic leaving through a VPN, a proxy or a
//!     hosting provider's network.
//!   - A Cloudflare block ("error code: 1010" and the like): by IP address or by how a request looks.
//!   - ComicVine's own bot filter ("Anonymous Bot or Scraper Blocked"): no User-Agent, or a scraper's.
//!   - ComicVine's "API Key Blocked ... due to malicious use" page. Despite the wording, ComicVine
//!     sends it for a blocked IP address whatever the key (seen 2026-12-04 from a VPN with a made-up key).
//!   - A 403 that says nothing.
//!
//! A 401 is ComicVine saying the API key is invalid. The call sites used to parse these pages as JSON
//! ("error decoding response body") or log reqwest's error_for_status text, which carries the request
//! URL and so the api_key. Node parity: src/lib/metadata/comicvine-refusal.ts, same rules, same words.
//! A failed send (no reply at all) keeps the URL too; `without_api_key` takes the key out of it.

/// beta.025: a ComicVine rate limit (a 429, or the 420 velocity block) on any engine call. It marks
/// cv_rate_limit_time - System Health counts down from it, and the For-You rebuild backs off while it
/// is fresh - and fails the call with an error that names it ("429" in it: the batch loops stop on that).
/// Every call site reads its reply's status through this first; two of them failed the call without
/// the mark, and the Series Monitor and Discover's volume lookup didn't see the limit at all.
pub(crate) async fn stop_on_rate_limit(pool: &sqlx::AnyPool, status: reqwest::StatusCode, what: &str) -> anyhow::Result<()> {
    if crate::metadata::is_cv_rate_limited(status) {
        crate::metadata::mark_flag_on(pool, "cv_rate_limit_time").await;
        anyhow::bail!("ComicVine rate limited (429/420) on {what}");
    }
    Ok(())
}

/// Whether a ComicVine reply is a refusal this module names (401/403). Every other status is left to
/// the call site, exactly as before (a 404's JSON, a rate limit's own handling).
pub(crate) fn is_cv_refusal(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 401 | 403)
}

/// What a ComicVine reply's refusal means and what to look at, or None when it isn't a 401/403.
pub(crate) fn describe_cv_refusal(status: u16, cf_mitigated: Option<&str>, body: &str) -> Option<String> {
    if status == 401 {
        return Some("ComicVine says the API key is invalid (HTTP 401). Copy it again from comicvine.gamespot.com/api and save it in Settings → Metadata.".to_string());
    }
    if status != 403 {
        return None;
    }
    let lower = body.to_lowercase();
    let challenged = cf_mitigated.is_some_and(|v| v.eq_ignore_ascii_case("challenge"))
        || lower.contains("just a moment")
        || lower.contains("challenge-platform")
        || lower.contains("cf_chl_");
    if challenged {
        return Some("ComicVine's Cloudflare protection is challenging this server's IP address (HTTP 403), and an app can't answer that challenge. It usually means Omnibus's traffic goes out through a VPN, a proxy or a hosting provider's network. The same IP can still work in a browser.".to_string());
    }
    if let Some(code) = cloudflare_error_code(&lower) {
        return Some(format!("ComicVine's Cloudflare protection blocked this server (HTTP 403, Cloudflare error {code}). Cloudflare blocks by IP address or by how a request looks; a VPN, a proxy or a hosting provider's IP address is the usual cause."));
    }
    if lower.contains("anonymous bot or scraper blocked") {
        return Some(r#"ComicVine's bot filter blocked the request (HTTP 403). It blocks requests with no User-Agent or a scraper's. Omnibus sends "Omnibus/1.0", so a proxy or a custom User-Agent header may be replacing it."#.to_string());
    }
    if lower.contains("api key blocked") || lower.contains("blocked due to malicious use") {
        return Some(r#"ComicVine blocked the request for "malicious use" (HTTP 403, "API Key Blocked"). Despite its wording, ComicVine sends this for a blocked IP address whatever the key, so the usual cause is a VPN or proxy address that someone else overused. Run Omnibus outside the VPN or switch VPN servers; if it still happens, the key itself may be blocked."#.to_string());
    }
    Some("ComicVine refused the request (HTTP 403) without saying why. If ComicVine works in your browser, its Cloudflare protection may be blocking this server's IP address.".to_string())
}

/// The four-digit Cloudflare error in a block reply: "error code: 1010" (text), or the number after
/// `cf-error-code` (a block page). `lower` is the lowercased body.
fn cloudflare_error_code(lower: &str) -> Option<String> {
    let four_digits_after = |marker: &str, gap: usize| -> Option<String> {
        let rest = &lower[lower.find(marker)? + marker.len()..];
        let start = rest.char_indices().take(gap + 1).find(|(_, c)| c.is_ascii_digit())?.0;
        let digits: String = rest[start..].chars().take_while(|c| c.is_ascii_digit()).collect();
        (digits.len() == 4).then_some(digits)
    };
    four_digits_after("error code", 4).or_else(|| four_digits_after("cf-error-code", 40))
}

/// A refused (or otherwise failed) ComicVine reply as an error that says why, ending with `what`
/// (the call: "volume fetch"). It never includes the request URL. The body is read, capped at 64 KB.
pub(crate) async fn cv_refusal_error(resp: reqwest::Response, what: &str) -> anyhow::Error {
    let status = resp.status().as_u16();
    let cf_mitigated = resp.headers().get("cf-mitigated").and_then(|v| v.to_str().ok()).map(str::to_string);
    let body = resp.text().await.unwrap_or_default();
    let body = match body.char_indices().nth(64 * 1024) {
        Some((cut, _)) => &body[..cut],
        None => body.as_str(),
    };
    let why = describe_cv_refusal(status, cf_mitigated.as_deref(), body)
        .unwrap_or_else(|| format!("ComicVine answered HTTP {status}"));
    anyhow::anyhow!("{why} ({what})")
}

/// A failed send of a ComicVine request (a timeout, a refused connection, a DNS failure) with the
/// api_key taken out of the URL reqwest keeps on the error. reqwest prints that URL in the error's
/// text ("error sending request for url (...)") and in its Debug output, and every ComicVine call
/// puts the key in the query string, so a call site's `?` carried the key into the log. The rest of
/// the URL stays, with `api_key=REDACTED`, so the log still says which call failed.
pub(crate) fn without_api_key(mut e: reqwest::Error) -> reqwest::Error {
    if let Some(url) = e.url_mut() {
        if url.query_pairs().any(|(k, _)| k == "api_key") {
            let pairs: Vec<(String, String)> = url
                .query_pairs()
                .map(|(k, v)| {
                    let v = if k == "api_key" { "REDACTED".to_string() } else { v.into_owned() };
                    (k.into_owned(), v)
                })
                .collect();
            url.query_pairs_mut().clear().extend_pairs(pairs);
        }
    }
    e
}

#[cfg(test)]
mod tests {
    use super::*;

    // The bodies each refusal really sends (probed 2026-12-04); src/lib/metadata/comicvine-refusal.ts
    // classifies the same cases (__tests__/lib/comicvine-refusal.test.ts).
    const CHALLENGE_PAGE: &str = r#"<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title>"#;
    const BOT_FILTER_PAGE: &str = "<html> <body> \t<h1>Wordpress RSS Reader, Anonymous Bot or Scraper Blocked</h1> \t<p> \t\tSorry we do not allow";
    const INVALID_KEY: &str = r#"{"error":"Invalid API Key","limit":0,"offset":0,"number_of_page_results":0,"number_of_total_results":0,"status_code":100,"results":[]}"#;
    // What a user's server behind a VPN got on 2026-12-04, with a made-up key; the same request from
    // elsewhere got INVALID_KEY. So ComicVine sends it for a blocked IP address, whatever the key.
    const KEY_BLOCKED_PAGE: &str = "<html> <body> <h1>API Key Blocked</h1> <p> Your API key was blocked due to malicious use. </p>";

    fn says(status: u16, cf: Option<&str>, body: &str) -> String {
        describe_cv_refusal(status, cf, body).unwrap_or_default()
    }

    #[test]
    fn each_refusal_is_named_by_what_comicvine_sent() {
        assert!(says(401, None, INVALID_KEY).contains("API key is invalid (HTTP 401)"));
        assert!(says(403, Some("challenge"), "").contains("Cloudflare protection is challenging this server's IP address (HTTP 403)"));
        assert!(says(403, Some("Challenge"), "").contains("challenging this server's IP address"), "header value in any case");
        assert!(says(403, None, CHALLENGE_PAGE).contains("challenging this server's IP address"), "a challenge page with no header");
        assert!(says(403, None, "error code: 1010").contains("Cloudflare protection blocked this server (HTTP 403, Cloudflare error 1010)"));
        assert!(says(403, None, r#"<span class="cf-error-code">1020</span>"#).contains("Cloudflare error 1020"));
        assert!(says(403, None, BOT_FILTER_PAGE).contains(r#"bot filter blocked the request (HTTP 403). It blocks requests with no User-Agent or a scraper's. Omnibus sends "Omnibus/1.0""#));
        assert!(says(403, None, KEY_BLOCKED_PAGE).contains(r#"blocked the request for "malicious use" (HTTP 403, "API Key Blocked")"#), "ComicVine's API Key Blocked page");
        assert!(says(403, None, KEY_BLOCKED_PAGE).contains("a blocked IP address whatever the key"));
        assert!(says(403, None, "Your API key was blocked due to malicious use.").contains(r#""API Key Blocked""#), "its sentence alone");
        assert!(says(403, None, "<h1>API Key Blocked</h1>").contains(r#""API Key Blocked""#), "its title alone");
        assert!(says(403, None, "Forbidden").contains("refused the request (HTTP 403) without saying why"));
    }

    #[test]
    fn anything_but_a_401_or_403_is_left_to_the_caller() {
        assert_eq!(describe_cv_refusal(404, None, r#"{"error":"Object Not Found"}"#), None);
        assert_eq!(describe_cv_refusal(420, None, ""), None);
        assert_eq!(describe_cv_refusal(500, None, "error code: 1010"), None);
        assert!(is_cv_refusal(reqwest::StatusCode::UNAUTHORIZED));
        assert!(is_cv_refusal(reqwest::StatusCode::FORBIDDEN));
        for other in [200u16, 404, 420, 429, 500] {
            assert!(!is_cv_refusal(reqwest::StatusCode::from_u16(other).unwrap()), "{other}");
        }
    }

    /// A server that answers every request with `status`, `headers` and `body`.
    async fn answering(status: u16, headers: &'static [(&'static str, &'static str)], body: &'static str) -> String {
        use axum::{http::StatusCode, response::IntoResponse, routing::get, Router};
        let app = Router::new().route("/api/volume/4050-1/", get(move || async move {
            let mut res = (StatusCode::from_u16(status).unwrap(), body).into_response();
            for (k, v) in headers {
                res.headers_mut().insert(*k, v.parse().unwrap());
            }
            res
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{}/api/volume/4050-1/?api_key=SECRETKEY&format=json", addr)
    }

    // The error a call site returns names the refusal and the call, and never carries the request
    // URL (it holds the api_key; reqwest's error_for_status put it in the log).
    #[tokio::test]
    async fn a_refused_reply_becomes_an_error_that_names_it_and_never_shows_the_url() {
        let url = answering(403, &[("cf-mitigated", "challenge")], CHALLENGE_PAGE).await;
        let resp = reqwest::get(&url).await.unwrap();

        let err = cv_refusal_error(resp, "volume fetch").await.to_string();

        assert!(err.contains("challenging this server's IP address (HTTP 403)"), "{err}");
        assert!(err.ends_with("(volume fetch)"), "{err}");
        assert!(!err.contains("SECRETKEY"), "{err}");
    }

    #[tokio::test]
    async fn a_reply_it_cannot_name_still_says_its_status() {
        let url = answering(500, &[], "oops").await;
        let resp = reqwest::get(&url).await.unwrap();

        let err = cv_refusal_error(resp, "volume fetch").await.to_string();

        assert_eq!(err, "ComicVine answered HTTP 500 (volume fetch)");
    }

    /// The error from sending a request to a port nothing listens on: a refused connection, or the
    /// short timeout, whichever comes first. Both keep the request URL.
    async fn failed_send(url_tail: &str, query: &[(&str, &str)]) -> reqwest::Error {
        let addr = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        reqwest::Client::new()
            .get(format!("http://{addr}{url_tail}"))
            .query(query)
            .timeout(std::time::Duration::from_millis(500))
            .send()
            .await
            .expect_err("nothing listens there")
    }

    // A call site's `?` turns the send error into the anyhow error that gets logged, so the key must
    // be gone from its text, its Debug output and the anyhow chain.
    #[tokio::test]
    async fn a_failed_send_keeps_its_url_but_not_the_api_key() {
        let err = failed_send("/api/issues/", &[("api_key", "SECRETKEY"), ("format", "json"), ("filter", "volume:123")]).await;
        assert!(err.to_string().contains("api_key=SECRETKEY"), "reqwest shows the key by itself: {err}");

        let err = without_api_key(err);
        let text = err.to_string();
        let debug = format!("{err:?}");
        let logged = format!("{:#}", anyhow::Error::from(err));

        for shown in [&text, &debug, &logged] {
            assert!(!shown.contains("SECRETKEY"), "{shown}");
        }
        assert!(text.contains("/api/issues/?api_key=REDACTED&format=json&filter=volume"), "the rest of the URL stays: {text}");
    }

    #[tokio::test]
    async fn a_url_without_an_api_key_is_left_exactly_as_it_was() {
        // %20 would come back as + if the query were rebuilt.
        let err = failed_send("/api/search/?query=a%20b", &[]).await;
        let before = err.to_string();

        assert_eq!(without_api_key(err).to_string(), before);
    }

    // beta.025: a rate limit marks cv_rate_limit_time and fails the call by name, at every call site.
    async fn settings_pool() -> sqlx::AnyPool {
        sqlx::any::install_default_drivers();
        let pool = sqlx::any::AnyPoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#).execute(&pool).await.unwrap();
        pool
    }

    async fn rate_limit_flag(pool: &sqlx::AnyPool) -> Option<String> {
        sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'cv_rate_limit_time'"#)
            .fetch_optional(pool).await.unwrap()
    }

    #[tokio::test]
    async fn a_rate_limit_marks_the_flag_and_fails_the_call_by_name() {
        for status in [420u16, 429] {
            let pool = settings_pool().await;
            let before = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();

            let err = stop_on_rate_limit(&pool, reqwest::StatusCode::from_u16(status).unwrap(), "the attached volume fetch")
                .await.unwrap_err().to_string();

            assert_eq!(err, "ComicVine rate limited (429/420) on the attached volume fetch", "{status}");
            let at: u128 = rate_limit_flag(&pool).await.expect("the flag is marked").parse().unwrap();
            assert!(at >= before, "{status}");
        }
    }

    #[tokio::test]
    async fn any_other_reply_passes_and_marks_nothing() {
        let pool = settings_pool().await;
        for status in [200u16, 401, 403, 404, 500, 503] {
            assert!(stop_on_rate_limit(&pool, reqwest::StatusCode::from_u16(status).unwrap(), "volume fetch").await.is_ok(), "{status}");
        }
        assert_eq!(rate_limit_flag(&pool).await, None);
    }
}
