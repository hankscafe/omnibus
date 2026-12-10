use crate::db::Db;
use sqlx::Row;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use regex::Regex;
use reqwest::Client;
use crate::metron_client::MetronAuth;

/// SQL predicate (embeddable in a WHERE, table referenced as "Series") matching a FILE-COMPLETE
/// series — one whose local files already supplied everything a provider sync would add
/// (discussion #182, local-first ingest): a description, at least one owned issue, and every
/// owned issue enrichment-complete (DEEP_SYNCED — stamped by the scanner/watched-sync when the
/// file's ComicInfo carried credits, by view-time enrichment, or by metron_detail_credits).
/// The scheduled sweep EXCLUDES these; a targeted/manual refresh never applies this predicate.
pub(crate) fn file_complete_predicate() -> &'static str {
    r#"("Series".description IS NOT NULL AND "Series".description <> ''
        AND EXISTS (SELECT 1 FROM "Issue" fi WHERE fi."seriesId" = "Series".id AND fi."filePath" IS NOT NULL)
        AND NOT EXISTS (
            SELECT 1 FROM "Issue" fi WHERE fi."seriesId" = "Series".id AND fi."filePath" IS NOT NULL
              AND (fi."matchState" IS NULL OR fi."matchState" <> 'DEEP_SYNCED')
        ))"#
}

/// WHERE fragment matching issue rows that have never been provider-paired: scanner-born rows
/// carry `unmatched_<uuid>` ids (scanner.rs) until a sync's number-anchored pairing links them,
/// and provider-created rows always carry a real id. `_` is a LIKE wildcard, hence the ESCAPE.
pub(crate) fn unenriched_issue_predicate() -> &'static str {
    r#"("metadataId" IS NULL OR "metadataId" LIKE 'unmatched!_%' ESCAPE '!')"#
}

/// The VOLUME resource's credit fields (library-aware recommendations, Beta A). The old
/// `person_credits,character_credits` are ISSUE-resource names the volume silently ignored;
/// `people` and `characters` each arrive with the provider's appearance `count` (a string).
/// Twin: src/lib/utils/volume-credits.ts CV_VOLUME_CREDIT_FIELDS.
pub(crate) const CV_VOLUME_CREDIT_FIELDS: &str = "people,characters";
/// Series the scheduled sweep backfills credits for per run — one cached, credits-only volume
/// call each, so an existing library fills in over a few sweeps inside the hourly budget.
pub(crate) const CREDITS_BACKFILL_PER_SWEEP: usize = 50;

/// One volume-level credit: a person or character on the volume, weighted by the provider's
/// appearance count. Written to SeriesCredit by [`persist_series_credits`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct VolumeCredit {
    pub kind: &'static str, // "PERSON" | "CHARACTER"
    pub provider_id: String,
    pub name: String,
    pub count: i64,
}

/// Exact twin of parseVolumeCredits (volume-credits.ts). None when the payload carries NEITHER
/// key — an older cached payload, or a field_list that didn't ask — so the caller leaves the
/// existing rows alone rather than wiping them. A key that is present but not an array (CV sends
/// null for an empty list) reads as empty for that kind. An entry needs a non-negative integer id
/// and a name; a duplicate (kind, id) keeps its first appearance; a count that isn't a positive
/// number or an all-digit string is 0.
pub(crate) fn parse_volume_credits(vol: &serde_json::Value) -> Option<Vec<VolumeCredit>> {
    let obj = vol.as_object()?;
    if !obj.contains_key("people") && !obj.contains_key("characters") {
        return None;
    }
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (kind, key) in [("PERSON", "people"), ("CHARACTER", "characters")] {
        let Some(list) = obj.get(key).and_then(|v| v.as_array()) else { continue };
        for entry in list {
            let provider_id = match &entry["id"] {
                serde_json::Value::Number(n) => n.as_i64().filter(|i| *i >= 0).map(|i| i.to_string()),
                serde_json::Value::String(s) => {
                    let t = s.trim();
                    (!t.is_empty() && t.chars().all(|c| c.is_ascii_digit())).then(|| t.to_string())
                }
                _ => None,
            };
            let name = entry["name"].as_str().map(str::trim).filter(|s| !s.is_empty());
            let (Some(provider_id), Some(name)) = (provider_id, name) else { continue };
            if !seen.insert(format!("{kind}:{provider_id}")) {
                continue;
            }
            let count = match &entry["count"] {
                serde_json::Value::Number(n) => n.as_f64().filter(|f| f.is_finite() && *f > 0.0).map(|f| f.floor() as i64).unwrap_or(0),
                serde_json::Value::String(s) => {
                    let t = s.trim();
                    if !t.is_empty() && t.chars().all(|c| c.is_ascii_digit()) { t.parse::<i64>().unwrap_or(0) } else { 0 }
                }
                _ => 0,
            };
            out.push(VolumeCredit { kind, provider_id, name: name.to_string(), count });
        }
    }
    Some(out)
}

/// Exact twin of persistSeriesCredits (volume-credits.ts): replace the series' rows for one
/// provider with `credits` and stamp Series.creditsSyncedAt, in ONE transaction so a reader never
/// sees the half-written state. Provider facts in a side table — written regardless of the
/// curation locks. Never fatal to the caller: a failure rolls back and is logged.
pub(crate) async fn persist_series_credits(db: &Db, series_id: &str, source: &str, credits: &[VolumeCredit]) {
    let mut tx = match db.pool.begin().await {
        Ok(t) => t,
        Err(e) => {
            log::warn!("[Metadata] Credits write for {} could not open a transaction: {:?}", series_id, e);
            return;
        }
    };
    if let Err(e) = sqlx::query(r#"DELETE FROM "SeriesCredit" WHERE "seriesId" = $1 AND source = $2"#)
        .bind(series_id)
        .bind(source)
        .execute(&mut *tx)
        .await
    {
        log::warn!("[Metadata] Credits write for {} failed clearing old rows: {:?}", series_id, e);
        return;
    }
    let insert = format!(
        r#"INSERT INTO "SeriesCredit" (id, "seriesId", source, kind, "providerId", name, count, "updatedAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7, {now})"#,
        now = db.now_expr()
    );
    for c in credits {
        if let Err(e) = sqlx::query(sqlx::AssertSqlSafe(insert.as_str()))
            .bind(uuid::Uuid::new_v4().to_string())
            .bind(series_id)
            .bind(source)
            .bind(c.kind)
            .bind(&c.provider_id)
            .bind(&c.name)
            .bind(c.count)
            .execute(&mut *tx)
            .await
        {
            log::warn!("[Metadata] Credits write for {} failed on {} {}: {:?}", series_id, c.kind, c.provider_id, e);
            return;
        }
    }
    if let Err(e) = stamp_credits_synced_in(&mut tx, db, series_id).await {
        log::warn!("[Metadata] Credits write for {} failed stamping the series: {:?}", series_id, e);
        return;
    }
    if let Err(e) = tx.commit().await {
        log::warn!("[Metadata] Credits write for {} failed to commit: {:?}", series_id, e);
    }
}

/// Series.creditsSyncedAt = now, inside the caller's transaction.
async fn stamp_credits_synced_in(tx: &mut sqlx::Transaction<'_, sqlx::Any>, db: &Db, series_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"UPDATE "Series" SET "creditsSyncedAt" = {now_utc} WHERE id = $1"#,
        now_utc = db.now_utc_ts_expr()
    )))
    .bind(series_id)
    .execute(&mut **tx)
    .await
    .map(|_| ())
}

/// Rows in OTHER series that carry one of these provider issue ids — the cross-series adoption
/// candidates (a request-created skeleton that predates this series). The resolver only honors one
/// when its number also agrees (issue #194).
///
/// Never an annual (#203: a different numbering domain) and never a row bound to an attached volume
/// (#239): an attached lane's skeleton belongs to its parent's lane. Adopting it moved the row into
/// the volume's own series still carrying the parent's attachment id — the parent's shelf lost the
/// book, a Refresh then "updated" the row inside the other series, and absorbing that series found
/// the row as its own twin (delete, then update → "Record to update not found").
/// Twin of the Node adoption lookups in metadata-fetcher.ts.
/// beta.026: the columns of a row a ComicVine sync pairs an issue with - one of the series' own, or
/// another series' it heals (cross_series_candidates). One list for both: the cross-series lookups had
/// their own, without "filePath", so a filed issue found there read as a placeholder and the provider's
/// date replaced its own (synced_release_date's "has a file" half).
pub(crate) const CV_TARGET_COLUMNS: &str = r#"id, number, "seriesId", "metadataId", CAST("hasCustomMetadata" AS INTEGER) AS "hasCustomMetadata", name, "releaseDate", genres, description, CAST("hasCustomCover" AS INTEGER) AS "hasCustomCover", "coverUrl", "matchState", writers, artists, "coverArtists", colorists, letterers, characters, teams, locations, "filePath""#;
/// The same for a Metron sync. Its cross-series list also lacked "hasCustomCover" and "coverUrl": a
/// custom cover set in the Smart Matcher on a row found there was replaced by Metron's.
pub(crate) const METRON_TARGET_COLUMNS: &str = r#"id, number, "seriesId", "metadataId", CAST("hasCustomMetadata" AS INTEGER) AS "hasCustomMetadata", name, "releaseDate", CAST("hasCustomCover" AS INTEGER) AS "hasCustomCover", "coverUrl", "matchState", genres, "filePath""#;

pub(crate) async fn cross_series_candidates(db: &Db, series_id: &str, source: &str, columns: &str, ids: &[String]) -> anyhow::Result<Vec<sqlx::any::AnyRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        r#"SELECT {columns} FROM "Issue" WHERE "metadataId" IN ({ids}) AND "metadataSource" = $2 AND "seriesId" <> $1 AND "isAnnual" = false AND "attachedVolumeId" IS NULL"#,
        ids = Db::in_placeholders(3, ids.len())
    );
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str())).bind(series_id).bind(source);
    for id in ids {
        q = q.bind(id);
    }
    Ok(q.fetch_all(&db.pool).await?)
}

/// The series' own RUN rows — what a provider sync pairs its volume's issues against. Never an
/// annual (#203: its numbers belong to a different provider volume, and the number-only heal would
/// stamp the parent's "#1" onto "Annual #1"), and never a book on one of THIS series' attached lanes
/// (#255): a Special's "#1" or a trade's "Vol. 1" is the lane's, so a parent missing its own #1 must
/// create it, not take the lane's row by number and overwrite its provider id. A row still carrying
/// ANOTHER series' lane id (a #239 stray) is not this series' lane book and pairs as before — the
/// rule is matkozera's from #258. Twin of the Node snapshots in metadata-fetcher.ts.
pub(crate) async fn run_rows(db: &Db, series_id: &str, columns: &str) -> anyhow::Result<Vec<sqlx::any::AnyRow>> {
    let sql = format!(
        r#"SELECT {columns} FROM "Issue" WHERE "seriesId" = $1 AND "isAnnual" = false
           AND ("attachedVolumeId" IS NULL OR "attachedVolumeId" NOT IN (SELECT id FROM "AttachedVolume" WHERE "seriesId" = $1))
           ORDER BY id"#
    );
    Ok(sqlx::query(sqlx::AssertSqlSafe(sql.as_str())).bind(series_id).fetch_all(&db.pool).await?)
}

/// #257: the step right before a series' provider fetch. Its LOCAL editions claim their books by
/// name (no provider call), so the pairing that follows — run_rows, which leaves this series' lane
/// rows out — never takes an unbound trade's "Vol. 1" for the run's #1. Provider lanes claim after
/// the fetch (sync_series_attachments). Twin of the Node claim before syncSeriesMetadata's pairing
/// (src/lib/local-attachment-claim.ts).
async fn claim_before_pairing(db: &Db, client: &Client, series_id: &str) {
    crate::attached_volumes::claim_local_attachments(db, client, series_id).await;
}

/// One ComicVine volume GET through the shared response cache — usage-logged, and 429-flagged,
/// only on a real upstream call. `field_list` is part of the cache key, so asking for new fields
/// is a fresh fetch rather than a stale hit.
async fn fetch_cv_volume(db: &Db, client: &Client, api_key: &str, metadata_id: &str, field_list: &str) -> anyhow::Result<serde_json::Value> {
    let vol_url = format!("https://comicvine.gamespot.com/api/volume/4050-{}/", metadata_id);
    log::debug!("[Metadata Fetcher Debug] Requesting ComicVine Volume: {}", vol_url);
    let vol_req = client
        .get(&vol_url)
        .query(&[("api_key", api_key), ("format", "json"), ("field_list", field_list)])
        .header("User-Agent", "Omnibus/1.0")
        .timeout(Duration::from_secs(15))
        .build()?;
    let vol_full_url = vol_req.url().to_string();
    match crate::metadata_cache::get(db, "comicvine", &vol_full_url).await {
        Some(hit) => Ok(hit),
        None => {
            let vol_resp = client.execute(vol_req).await.map_err(crate::comicvine_refusal::without_api_key)?;
            crate::api_usage::log(&db.pool, "comicvine", &vol_url).await;
            crate::comicvine_refusal::stop_on_rate_limit(&db.pool, vol_resp.status(), "volume fetch").await?;
            if crate::comicvine_refusal::is_cv_refusal(vol_resp.status()) {
                return Err(crate::comicvine_refusal::cv_refusal_error(vol_resp, "volume fetch").await);
            }
            let j: serde_json::Value = vol_resp.json().await?;
            crate::metadata_cache::put(db, "comicvine", &vol_full_url, &j).await;
            Ok(j)
        }
    }
}

/// The series a credits backfill pass considers, oldest-touched first: ComicVine-sourced, with a
/// real (paired, not `unmatched_*`) volume id, never stamped with creditsSyncedAt. `cap` bounds one
/// pass. Columns: id, name, "metadataId".
pub(crate) fn credits_backfill_candidates_sql(cap: usize) -> String {
    format!(
        r#"SELECT id, name, "metadataId" FROM "Series"
           WHERE "metadataSource" = 'COMICVINE' AND "metadataId" IS NOT NULL
             AND "metadataId" NOT LIKE 'unmatched!_%' ESCAPE '!'
             AND "creditsSyncedAt" IS NULL
           ORDER BY "updatedAt" ASC LIMIT {cap}"#
    )
}

/// Library-aware recommendations (Beta A): series never asked for their volume credits
/// (creditsSyncedAt IS NULL — every series from before the field-name fix) get one credits-only
/// volume call per scheduled sweep, `cap` at a time, so an existing library fills in over a few
/// sweeps with no new job or button. File-complete series never re-sync, so nothing else would
/// ever ask for them. A rate limit ends the pass; the next sweep resumes. A payload with no
/// credit fields at all (a volume ComicVine no longer has) is stamped so it can't starve the
/// queue — a manual refresh still re-asks. Targeted syncs write credits through fetch_comicvine.
async fn backfill_series_credits(db: &Db, client: &Client, api_key: &str, cap: usize) {
    let rows = match sqlx::query(sqlx::AssertSqlSafe(credits_backfill_candidates_sql(cap))).fetch_all(&db.pool).await {
        Ok(r) => r,
        Err(e) => {
            log::warn!("[Metadata] Credits backfill could not list series: {:?}", e);
            return;
        }
    };
    if rows.is_empty() {
        return;
    }
    log::info!("[Metadata] Backfilling volume credits for {} series (scheduled sweep).", rows.len());
    let mut written = 0usize;
    for row in &rows {
        let series_id: String = row.get("id");
        let name: String = row.get("name");
        let metadata_id: String = row.get("metadataId");
        match fetch_cv_volume(db, client, api_key, &metadata_id, CV_VOLUME_CREDIT_FIELDS).await {
            Ok(j) => match parse_volume_credits(&j["results"]) {
                Some(credits) => {
                    persist_series_credits(db, &series_id, "COMICVINE", &credits).await;
                    written += 1;
                }
                None => {
                    log::warn!("[Metadata] Volume {} for {} answered without credit fields — stamped, not retried by the sweep.", metadata_id, name);
                    if let Ok(mut tx) = db.pool.begin().await {
                        if stamp_credits_synced_in(&mut tx, db, &series_id).await.is_ok() {
                            let _ = tx.commit().await;
                        }
                    }
                }
            },
            Err(e) => {
                let msg = e.to_string();
                if msg.contains("429") {
                    log::warn!("[Metadata] Credits backfill halted by a ComicVine rate limit after {} series; the next sweep resumes.", written);
                    return;
                }
                log::warn!("[Metadata] Credits backfill failed for {}: {}", name, msg);
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    log::info!("[Metadata] Credits backfill wrote {} of {} series this sweep.", written, rows.len());
}

/// How many times a rate-limit-halted batch re-queues itself before giving up. The scheduled
/// sweep is the durable backstop either way — with the Ended-complete skip gated on enrichment,
/// nothing is stranded by giving up here.
pub(crate) const MAX_RATE_LIMIT_RETRIES: u32 = 2;
/// Delay before a halted batch retries — CV's budget window is hourly, so half of it lets the
/// window meaningfully refill without pushing the heal past the next sweep anyway.
pub(crate) const RATE_LIMIT_RETRY_DELAY_SECS: u64 = 30 * 60;

/// Retry plan for a rate-limit-halted batch: the series that hit the limit plus everything after
/// it in batch order, or None when the attempt cap is reached (or there is nothing to retry).
pub(crate) fn plan_rate_limit_retry(all_ids: &[String], halt_index: usize, attempt: u32) -> Option<Vec<String>> {
    if attempt >= MAX_RATE_LIMIT_RETRIES {
        return None;
    }
    let ids = all_ids.get(halt_index..)?;
    if ids.is_empty() {
        return None;
    }
    Some(ids.to_vec())
}

/// Series ids with a metadata sync currently in flight, shared across every spawned sync task, each
/// with the re-run its later triggers queued (None = none yet).
///
/// Two concurrent syncs of the same series interleave non-idempotent issue upserts and can
/// cross-pair rows (issue #194), so a later trigger never runs alongside the first. It isn't always
/// redundant, though (#275): after a re-match the running sync is still pairing against the volume it
/// read when it started. A targeted trigger therefore queues a re-run, and the claim holder runs it,
/// once, when its own pass ends.
fn in_flight_syncs() -> &'static Mutex<HashMap<String, Option<SyncOptions>>> {
    static MAP: OnceLock<Mutex<HashMap<String, Option<SyncOptions>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_in_flight() -> std::sync::MutexGuard<'static, HashMap<String, Option<SyncOptions>>> {
    in_flight_syncs().lock().unwrap_or_else(|p| p.into_inner())
}

/// One re-run for every trigger that arrived during a pass (#275): a full fetch or per-issue credits
/// if any of them asked for it, and the newest write-to-file choice. A trigger with no choice of its
/// own (None: the setting decides) doesn't erase an earlier trigger's explicit one.
pub(crate) fn merge_rerun(queued: Option<SyncOptions>, newer: SyncOptions) -> SyncOptions {
    match queued {
        None => newer,
        Some(q) => SyncOptions {
            full_fetch: q.full_fetch || newer.full_fetch,
            fetch_credits: q.fetch_credits || newer.fetch_credits,
            write_comicinfo: newer.write_comicinfo.or(q.write_comicinfo),
        },
    }
}

/// RAII claim on a series id in [`in_flight_syncs`]; released when the claim drops, including on
/// error/early-continue paths, or by [`SyncClaim::next_rerun`] when no re-run is queued.
pub(crate) struct SyncClaim {
    series_id: String,
    released: bool,
}

impl SyncClaim {
    /// Claims the series, or, when a sync for it is already in flight, queues `rerun` (if given) for
    /// the holder and returns None. Re-runs queued during one pass merge into one ([`merge_rerun`]).
    pub(crate) fn acquire_or_queue(series_id: &str, rerun: Option<SyncOptions>) -> Option<SyncClaim> {
        let mut map = lock_in_flight();
        match map.get_mut(series_id) {
            Some(queued) => {
                if let Some(request) = rerun {
                    *queued = Some(merge_rerun(*queued, request));
                }
                None
            }
            None => {
                map.insert(series_id.to_string(), None);
                Some(SyncClaim { series_id: series_id.to_string(), released: false })
            }
        }
    }

    /// Whether a trigger has queued a re-run during this pass.
    pub(crate) fn rerun_pending(&self) -> bool {
        lock_in_flight().get(&self.series_id).is_some_and(|q| q.is_some())
    }

    /// Ends the current pass. Some(options) when a re-run was queued meanwhile: the claim stays held
    /// for it. None when nothing was: the claim is released in the same lock as the check, so a
    /// trigger arriving now claims the series itself instead of queueing behind a pass that is over.
    pub(crate) fn next_rerun(&mut self) -> Option<SyncOptions> {
        if self.released {
            return None;
        }
        let mut map = lock_in_flight();
        if let Some(rerun) = map.get_mut(&self.series_id).and_then(|q| q.take()) {
            return Some(rerun);
        }
        map.remove(&self.series_id);
        self.released = true;
        None
    }

    /// Releases the claim and hands back whatever re-run was queued (a rate-limit halt reschedules it).
    pub(crate) fn release_with_queued(mut self) -> Option<SyncOptions> {
        self.released = true;
        lock_in_flight().remove(&self.series_id).flatten()
    }
}

impl Drop for SyncClaim {
    fn drop(&mut self) {
        if !self.released {
            lock_in_flight().remove(&self.series_id);
        }
    }
}

/// How one metadata sync runs.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct SyncOptions {
    /// A targeted sync (series ids given - a refresh, a match, an import): re-check everything, with
    /// no If-Modified-Since, no modified_gt and no Ended-and-complete shortcut. The scheduled sweep
    /// gets those call-reduction paths.
    pub full_fetch: bool,
    /// A person asked, on a series' Refresh Metadata, for its per-issue Metron credits too (the
    /// ask-with-a-count shown while the "per-issue credits" setting is off - Metron beta 4).
    pub fetch_credits: bool,
    /// #251: an edit's own "write to file" choice for this sync (the Smart Matcher's toggle), which
    /// outranks the metadata_write_comicinfo setting. None = the setting decides.
    pub write_comicinfo: Option<bool>,
}

impl SyncOptions {
    pub(crate) fn for_request(series_ids: &Option<Vec<String>>, fetch_credits: bool) -> Self {
        SyncOptions { full_fetch: series_ids.is_some(), fetch_credits, write_comicinfo: None }
    }
}

/// Whether a sync runs the per-issue Metron detail pass (one /issue/{id}/ request per issue): when the
/// "per-issue credits" setting (metron_detail_credits) is on, or a person asked for it on the Refresh
/// button. A targeted sync alone - Accept All, a match, an import, a bulk refresh - no longer forces
/// it (Metron beta 4: Metron asks clients not to fetch detail for every item of a list).
fn runs_detail_pass(detail_credits_setting: bool, opts: SyncOptions) -> bool {
    detail_credits_setting || opts.fetch_credits
}

/// A rate-limit re-queue continues its batch the way the batch ran: a halted scheduled sweep's tail
/// stays incremental even though it now carries series ids (it used to come back as a full, targeted
/// sync - no If-Modified-Since, no modified_gt, and the forced detail pass).
fn retry_options(opts: SyncOptions) -> SyncOptions {
    opts
}

/// The issues the detail pass fetches for a series (bind $1 = series id): Metron issues with a file on
/// disk that don't have their details yet (not DEEP_SYNCED) and aren't hand-edited (locked - the merge
/// would keep every column anyway). A missing issue gets its details when it's downloaded or opened.
/// Node twin: src/lib/metron/credit-candidates.ts (the Refresh button's count must match).
const DETAIL_PASS_CANDIDATES: &str = r#"SELECT id, "metadataId", number, name, writers, artists, "coverArtists", colorists, letterers, characters, teams, "storyArcs", inker, editor, translator
           FROM "Issue"
           WHERE "seriesId" = $1 AND "metadataSource" = 'METRON' AND "metadataId" IS NOT NULL
             AND "filePath" IS NOT NULL AND "filePath" <> ''
             AND "matchState" <> 'DEEP_SYNCED' AND CAST("hasCustomMetadata" AS INTEGER) = 0"#;

/// `fetch_credits`: a person asked for per-issue Metron credits on this refresh (see SyncOptions).
/// `write_comicinfo`: an edit's own write-to-file choice (#251); None = the setting decides.
pub async fn sync_metadata(db: Db, series_ids: Option<Vec<String>>, fetch_credits: bool, write_comicinfo: Option<bool>) -> anyhow::Result<()> {
    let opts = SyncOptions { write_comicinfo, ..SyncOptions::for_request(&series_ids, fetch_credits) };
    sync_metadata_attempt(db, series_ids, opts, 0).await.map(|_| ())
}

/// Boxed indirection for the retry recursion — an async fn cannot await itself directly; the
/// erased concrete return type breaks the Send-inference cycle.
fn sync_metadata_attempt_boxed(
    db: Db,
    series_ids: Option<Vec<String>>,
    opts: SyncOptions,
    attempt: u32,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = anyhow::Result<BatchTally>> + Send>> {
    Box::pin(sync_metadata_attempt(db, series_ids, opts, attempt))
}

/// Body of [`sync_metadata`]. `rate_limit_attempt` counts how many times this batch has already
/// re-queued itself after a provider rate-limit halt (0 = the original request). Returns the batch's
/// tally, the numbers its "Sync batch complete" line logs.
async fn sync_metadata_attempt(db: Db, series_ids: Option<Vec<String>>, opts: SyncOptions, rate_limit_attempt: u32) -> anyhow::Result<BatchTally> {
    // ComicVine API key (Metron series don't need it, so this is optional).
    let cv_api_key: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'cv_api_key'"#)
        .fetch_optional(&db.pool)
        .await?;
    let cv_api_key = crate::secret_crypto::decrypt_setting(&db.pool, cv_api_key).await;

    // Global cover-source preference: 'metadata' (provider wins, default) | 'archive' (keep an
    // extracted/local cover, don't overwrite with the provider) | 'metadata_only'. A custom-uploaded
    // cover (hasCustomCover) always wins regardless of this.
    let cover_source: String = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'cover_source'"#)
        .fetch_optional(&db.pool).await.ok().flatten().unwrap_or_else(|| "metadata".to_string());

    // Resolve target series records.
    let series_select = series_select_sql(&db);
    let series_list = match &series_ids {
        // Empty id list → no series (matches the old `= ANY('{}')`); `IN ()` is invalid SQL.
        Some(ids) if ids.is_empty() => Vec::new(),
        Some(ids) => {
            let sql = format!(
                r#"{series_select} WHERE id IN ({}) AND "metadataId" IS NOT NULL"#,
                Db::in_placeholders(1, ids.len())
            );
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
            for id in ids {
                q = q.bind(id);
            }
            q.fetch_all(&db.pool).await?
        }
        None => {
            // Local-first ingest (discussion #182): the scheduled sweep skips series whose FILES
            // already provided everything — for a fully-tagged library the recurring sync cost
            // drops to zero API calls. Gaps and untagged series keep syncing exactly as before,
            // and a manual "Refresh Metadata" (series_ids given) always fetches live.
            let skipped: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                r#"SELECT COUNT(*) FROM "Series" WHERE "metadataId" IS NOT NULL AND {fc}"#,
                fc = file_complete_predicate()
            )))
            .fetch_one(&db.pool)
            .await
            .unwrap_or(0);
            if skipped > 0 {
                log::info!("[Metadata] Scheduled sync skipping {} file-complete series (local metadata already covers them).", skipped);
            }
            let sql = format!(
                r#"{series_select} WHERE "metadataId" IS NOT NULL AND NOT {fc} ORDER BY "updatedAt" ASC LIMIT 15"#,
                fc = file_complete_predicate()
            );
            sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .fetch_all(&db.pool)
                .await?
        }
    };

    log::info!("Starting Rust Metadata Sync for {} series...", series_list.len());
    let client = Client::new();

    // A TARGETED sync (series_ids given — i.e. an admin "Refresh Metadata", a bulk refresh, or
    // post-import enrichment) ALWAYS does a complete fetch: it never skips issue pagination for
    // "Ended" series and never uses incremental (modified_gt). Only the scheduled maintenance sweep
    // (series_ids = None) gets the call-reduction optimizations. This guarantees a human-requested
    // refresh always re-checks every issue, even on a finished series. Decided once per batch
    // (SyncOptions): a rate-limit retry keeps the original batch's mode.
    let full_fetch = opts.full_fetch;

    // file_metadata_priority (discussion #177): provider syncs only fill blanks; embedded-file
    // metadata (ComicInfo.xml / series.json) is never overwritten unless the admin turns this off.
    let file_priority: bool = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'file_metadata_priority'"#)
        .fetch_optional(&db.pool).await.ok().flatten().as_deref() == Some("true");

    // #251: "Write metadata to ComicInfo.xml" (metadata_write_comicinfo, absent = on). Off, a sync
    // refreshes the database and series.json but never rewrites an archive; an edit's own choice
    // (the Smart Matcher's toggle, SyncOptions.write_comicinfo) outranks the setting either way.
    // Resolved per pass (sync_series_pass): a #275 re-run carries its own triggers' choice.
    let comicinfo_setting: Option<String> = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'metadata_write_comicinfo'"#)
        .fetch_optional(&db.pool).await.ok().flatten();

    // metron_detail_credits (opt-in, quota-heavy): fetch per-issue credits via Metron detail calls —
    // one /issue/{id}/ call per owned issue still missing them, budgeted against the account's daily
    // window. Off: only when a person asks on the Refresh button (runs_detail_pass).
    let metron_detail_credits: bool = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'metron_detail_credits'"#)
        .fetch_optional(&db.pool).await.ok().flatten().as_deref() == Some("true");

    let batch = BatchSettings {
        cv_api_key: cv_api_key.as_deref(),
        cover_source: &cover_source,
        file_priority,
        comicinfo_setting: comicinfo_setting.as_deref(),
        metron_detail_credits,
    };

    let mut tally = BatchTally::default();
    // Batch order snapshot — on a rate-limit halt, the tail from the halted series onward is
    // re-queued (best-effort, in-process; the scheduled sweep is the durable backstop).
    let all_ids: Vec<String> = series_list.iter().map(|r| r.get::<String, _>("id")).collect();
    let mut halted_at: Option<usize> = None;
    // #275: the re-run the halted series had queued, if any - rescheduled with its own options.
    let mut halted_rerun: Option<SyncOptions> = None;
    for (series_idx, series) in series_list.iter().enumerate() {
        let target = SeriesTarget::from_row(series);

        // Issue #194: a second trigger for a series mid-sync (double-queue, sweep overlap,
        // double-click) must not race the first — interleaved upserts cross-pair issue rows.
        // #275: a targeted trigger isn't dropped, though - after a re-match it carries the new
        // volume - so it queues a re-run that the claim holder runs when its pass ends. A sweep
        // (or a sweep's rate-limit tail) has nothing newer to say and just skips, as before.
        let claim = match SyncClaim::acquire_or_queue(&target.id, opts.full_fetch.then_some(opts)) {
            Some(claim) => claim,
            None if opts.full_fetch => {
                log::warn!("[Metadata] Sync already in flight for {} — it syncs once more when that one finishes.", target.name);
                continue;
            }
            None => {
                log::warn!("[Metadata] Sync already in flight for {} — skipping duplicate trigger.", target.name);
                continue;
            }
        };

        let run = run_series_passes(&db, &client, &batch, target, opts, claim).await;
        tally.add(&run);
        if let Some(halt) = run.halted {
            // Mirror Node's METADATA_SYNC batch halt: a ComicVine 429 or Metron FATAL_RATE_LIMIT means
            // the provider has cut us off, so stop the entire batch to protect our IP instead of
            // hammering the just-blocked API for every remaining series.
            log::warn!("[Metadata Sync] Halted batch due to rate limits to protect IP. ({})", halt.message);
            halted_at = Some(series_idx);
            halted_rerun = halt.queued_rerun;
            break;
        }
    }

    // Library-aware recommendations (Beta A): the scheduled sweep also backfills volume credits for
    // series that predate the field-name fix — file-complete series never re-sync, so nothing else
    // would ever ask for theirs. Skipped when this batch already hit a rate limit.
    if !full_fetch && halted_at.is_none() {
        if let Some(key) = cv_api_key.as_deref().filter(|k| !k.is_empty()) {
            backfill_series_credits(&db, &client, key, CREDITS_BACKFILL_PER_SWEEP).await;
        }
    }

    // 2026-07-26 (worklist item 10 follow-up): a halted batch used to evaporate — the BullMQ job
    // completes as soon as the engine ACCEPTs, so nothing upstream ever retries. Re-queue the
    // unfinished tail here (delayed, attempt-capped). A retried batch runs the way the original did
    // (retry_options): a halted sweep tail stays incremental, a targeted batch stays full.
    if let Some(idx) = halted_at {
        // #275: when the halted series had a re-run queued, that re-run's options are newer than
        // this batch's (say, a Fix Match with "Write to file" off), so it retries on its own with
        // them and the batch tail picks up after it. The retry re-reads the series either way.
        let tail_start = match halted_rerun {
            Some(rerun) => {
                schedule_rate_limit_retry(&db, vec![all_ids[idx].clone()], rerun, rate_limit_attempt);
                idx + 1
            }
            None => idx,
        };
        if tail_start < all_ids.len() {
            schedule_rate_limit_retry(&db, all_ids[tail_start..].to_vec(), retry_options(opts), rate_limit_attempt);
        }
    }

    log::info!("[Metadata] Sync batch complete: {}", tally.summary());
    Ok(tally)
}

/// Re-queues rate-limit-halted series after [`RATE_LIMIT_RETRY_DELAY_SECS`] (attempt-capped by
/// [`plan_rate_limit_retry`]; past the cap the scheduled sweep finishes them).
fn schedule_rate_limit_retry(db: &Db, ids: Vec<String>, opts: SyncOptions, rate_limit_attempt: u32) {
    let count = ids.len();
    match plan_rate_limit_retry(&ids, 0, rate_limit_attempt) {
        Some(retry_ids) => {
            let attempt = rate_limit_attempt + 1;
            let retry_db = db.clone();
            log::info!(
                "[Metadata Sync] Re-queuing {} rate-limit-halted series in {}s (attempt {}/{}).",
                retry_ids.len(), RATE_LIMIT_RETRY_DELAY_SECS, attempt, MAX_RATE_LIMIT_RETRIES
            );
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(RATE_LIMIT_RETRY_DELAY_SECS)).await;
                if let Err(e) = sync_metadata_attempt_boxed(retry_db, Some(retry_ids), opts, attempt).await {
                    log::error!("[Metadata Sync] Rate-limit retry attempt {} failed: {:?}", attempt, e);
                }
            });
        }
        None => log::warn!(
            "[Metadata Sync] Rate-limit halt left {} series unfinished and the retry cap ({}) is spent — the scheduled sweep will finish them.",
            count, MAX_RATE_LIMIT_RETRIES
        ),
    }
}

/// The series select every sync reads its targets through (the batch, and a #275 re-run's fresh
/// read). hasCustomCover is CAST and lastMetadataSync read via the per-dialect ISO expression —
/// SQLite's BOOLEAN/DATETIME decltypes have no Any-driver mapping.
fn series_select_sql(db: &Db) -> String {
    format!(
        r#"SELECT id, name, "metadataId", "metadataSource", "folderPath", year, "coverUrl", CAST("hasCustomCover" AS INTEGER) AS "hasCustomCover", {last_sync} as "lastMetadataSync" FROM "Series""#,
        last_sync = db.iso_utc_expr(r#""lastMetadataSync""#)
    )
}

/// One series as a sync pass needs it, read through [`series_select_sql`].
struct SeriesTarget {
    id: String,
    name: String,
    metadata_id: String,
    metadata_source: String,
    folder_path: String,
    year: i32,
    cover_url: Option<String>,
    has_custom_cover: bool,
    /// ISO timestamp of the last successful sync (UTC) — keys incremental fetches. None = never synced.
    last_sync: Option<String>,
}

impl SeriesTarget {
    fn from_row(series: &sqlx::any::AnyRow) -> Self {
        SeriesTarget {
            id: series.get("id"),
            name: series.get("name"),
            metadata_id: series.get("metadataId"),
            metadata_source: series.try_get("metadataSource").unwrap_or_else(|_| "COMICVINE".to_string()),
            folder_path: series.try_get("folderPath").unwrap_or_default(),
            year: series.try_get("year").unwrap_or(0),
            cover_url: series.try_get("coverUrl").unwrap_or(None),
            has_custom_cover: series.try_get::<i64, _>("hasCustomCover").map(|v| v != 0).unwrap_or(false),
            last_sync: series.try_get("lastMetadataSync").unwrap_or(None),
        }
    }
}

/// A #275 re-run's fresh read: the series by id, through the batch's select and its
/// `"metadataId" IS NOT NULL` filter. None = gone, or no longer matched.
async fn load_series_target(db: &Db, series_id: &str) -> anyhow::Result<Option<SeriesTarget>> {
    let sql = format!(r#"{} WHERE id = $1 AND "metadataId" IS NOT NULL"#, series_select_sql(db));
    let row = sqlx::query(sqlx::AssertSqlSafe(sql.as_str())).bind(series_id).fetch_optional(&db.pool).await?;
    Ok(row.as_ref().map(SeriesTarget::from_row))
}

/// The settings a sync batch reads once and every pass shares.
struct BatchSettings<'a> {
    cv_api_key: Option<&'a str>,
    cover_source: &'a str,
    file_priority: bool,
    comicinfo_setting: Option<&'a str>,
    metron_detail_credits: bool,
}

/// What a claimed series' passes came to: its own pass plus any #275 re-runs.
struct SeriesRun {
    /// How the series' last finished pass ended (true = synced) - the one with the current match.
    /// None when no pass finished (a rate-limit halt on its first).
    last_pass_synced: Option<bool>,
    /// #275 re-runs that finished after the series' own pass.
    reruns: usize,
    halted: Option<RateLimitHalt>,
}

/// A sync batch's counts. Each series counts once, by its last finished pass, so a #275 re-run
/// doesn't read as a second series; re-runs are counted beside it.
#[derive(Debug, Default, PartialEq)]
struct BatchTally {
    synced: usize,
    failed: usize,
    reruns: usize,
}

impl BatchTally {
    fn add(&mut self, run: &SeriesRun) {
        match run.last_pass_synced {
            Some(true) => self.synced += 1,
            Some(false) => self.failed += 1,
            None => {}
        }
        self.reruns += run.reruns;
    }

    /// "1 series synced, 0 failed (+1 re-run)." - the re-run note only when there was one.
    fn summary(&self) -> String {
        let counts = format!("{} series synced, {} failed", self.synced, self.failed);
        match self.reruns {
            0 => format!("{counts}."),
            1 => format!("{counts} (+1 re-run)."),
            n => format!("{counts} (+{n} re-runs)."),
        }
    }
}

/// A rate-limit halt, with the re-run the series had queued (rescheduled with its own options).
struct RateLimitHalt {
    message: String,
    queued_rerun: Option<SyncOptions>,
}

/// Runs a claimed series' pass, then every re-run queued meanwhile (#275), until none is left; the
/// claim is released on return. A re-run follows a failed fetch too, since the newer trigger may
/// name a different volume, and each re-run reads the series fresh by id through the batch's select,
/// so one whose match was cleared meanwhile is skipped.
async fn run_series_passes(db: &Db, client: &Client, batch: &BatchSettings<'_>, mut target: SeriesTarget, opts: SyncOptions, mut claim: SyncClaim) -> SeriesRun {
    let mut run = SeriesRun { last_pass_synced: None, reruns: 0, halted: None };
    let mut pass_opts = opts;
    let mut rerun_pass = false;
    'series: loop {
        match sync_series_pass(db, client, batch, &target, pass_opts, &claim).await {
            PassOutcome::Synced => run.last_pass_synced = Some(true),
            PassOutcome::Failed => run.last_pass_synced = Some(false),
            PassOutcome::RateLimited(message) => {
                let queued_rerun = rerun_after_halt(pass_opts, rerun_pass, claim.release_with_queued());
                run.halted = Some(RateLimitHalt { message, queued_rerun });
                return run;
            }
        }
        if rerun_pass {
            run.reruns += 1;
        }
        loop {
            let Some(rerun) = claim.next_rerun() else { break 'series };
            match load_series_target(db, &target.id).await {
                Ok(Some(fresh)) => {
                    log::info!("[Metadata] {} was triggered again while syncing — syncing it once more with the current match (#275).", fresh.name);
                    target = fresh;
                    pass_opts = rerun;
                    rerun_pass = true;
                    continue 'series;
                }
                Ok(None) => log::info!("[Metadata] {} is no longer matched — skipping its queued re-run.", target.name),
                Err(e) => log::error!("[Metadata] Couldn't re-read {} for its queued re-run: {:?}", target.name, e),
            }
        }
    }
    run
}

/// What a rate-limit halt reschedules for the halted series on its own: the halted pass's options when
/// that pass was itself a #275 re-run (so a Fix Match's "Write to file" off survives the halt), merged
/// with anything queued since; otherwise just the queued re-run, if any (None: the batch tail retries
/// it with the batch's options).
fn rerun_after_halt(pass_opts: SyncOptions, rerun_pass: bool, queued: Option<SyncOptions>) -> Option<SyncOptions> {
    match (rerun_pass, queued) {
        (true, Some(q)) => Some(merge_rerun(Some(pass_opts), q)),
        (true, None) => Some(pass_opts),
        (false, queued) => queued,
    }
}

/// How one series pass ended.
enum PassOutcome {
    Synced,
    Failed,
    /// The provider cut us off (ComicVine 429, Metron FATAL_RATE_LIMIT); the batch halts.
    RateLimited(String),
}

/// One sync of one series: the provider fetch, its attached volumes, the files, the timestamp.
/// `opts` is this pass's own (the batch's, or a #275 re-run's merged options).
async fn sync_series_pass(db: &Db, client: &Client, batch: &BatchSettings<'_>, target: &SeriesTarget, opts: SyncOptions, claim: &SyncClaim) -> PassOutcome {
    let series_id = &target.id;
    let series_name = &target.name;
    let full_fetch = opts.full_fetch;
    let run_detail_pass = runs_detail_pass(batch.metron_detail_credits, opts);
    let write_comicinfo = crate::metadata_writer::writes_comicinfo(batch.comicinfo_setting, opts.write_comicinfo);

    log::info!("Syncing metadata for: {} ({} ID: {})", series_name, target.metadata_source, target.metadata_id);

    claim_before_pairing(db, client, series_id).await;

    let fetch_result: anyhow::Result<i32> = match target.metadata_source.as_str() {
        "COMICVINE" => match batch.cv_api_key {
            Some(key) if !key.is_empty() => {
                fetch_comicvine(
                    db, client, key, series_id, series_name, &target.metadata_id, &target.folder_path, target.year, target.cover_url.clone(),
                    full_fetch, target.has_custom_cover, batch.cover_source, batch.file_priority,
                ).await
            }
            Some(_) => {
                log::warn!("[Metadata] cv_api_key is empty; skipping ComicVine fetch for {}", series_name);
                Ok(0)
            }
            None => {
                log::warn!("[Metadata] Missing cv_api_key; skipping ComicVine fetch for {}", series_name);
                Ok(0)
            }
        },
        "METRON" => {
            fetch_metron(
                db, client, series_id, series_name, &target.metadata_id, &target.folder_path, target.year, target.cover_url.clone(),
                target.last_sync.as_deref(), full_fetch, target.has_custom_cover, batch.cover_source, batch.file_priority, run_detail_pass,
            ).await
        }
        other => {
            log::debug!("[Metadata] No provider fetch for source '{}' ({})", other, series_name);
            Ok(0)
        }
    };

    if let Err(e) = fetch_result {
        let msg = e.to_string();
        if msg.contains("FATAL_RATE_LIMIT") || msg.contains("429") {
            return PassOutcome::RateLimited(msg);
        }
        log::error!("[Metadata] {} fetch failed for {}: {:?}", target.metadata_source, series_name, e);
        // Non-fatal: don't re-embed stale data for this series; move on to the next one.
        return PassOutcome::Failed;
    }

    // #203 Phase 1: the series' attached volumes (annuals) ride along with its own refresh —
    // an id-anchored lane per attachment, run AFTER the parent volume so a newly-scanned annual
    // file is already a row by the time the claim looks for it. Never fatal to the series.
    crate::attached_volumes::sync_series_attachments(db, client, series_id).await;

    // #275: a re-run is already queued (say, a Fix Match landed while this pass was fetching the old
    // volume), and it rewrites the files from the fresh data - so this pass leaves them alone rather
    // than write the old volume's data into every archive first.
    if claim.rerun_pending() {
        log::info!("[Metadata] {} has a newer sync queued — leaving its files for that one.", series_name);
    } else {
        // Write the (now-refreshed) DB values into the series' files: the full-tag ComicInfo.xml
        // embed (unified on metadata_writer::process_embed_job — no more duplicate 4-tag writer),
        // or series.json alone while ComicInfo writing is off (#251).
        match crate::metadata_writer::refresh_files_after_sync(db, series_id, write_comicinfo).await {
            // FIX (comicinfo-embed-logging): this call's (success, fail, json_count) result used to be
            // discarded entirely on the Ok path -- only the outer Err (a hard query/DB failure) ever
            // got logged, so a batch that ran fine but embedded 0 of N files (e.g. every file's path
            // was stale) looked identical in the log to one that embedded all of them.
            Ok((success, fail, _json_count)) if fail > 0 => {
                log::warn!("[Metadata] Embed for {} completed with failures: {} succeeded, {} failed.", series_name, success, fail);
            }
            Ok(_) => {}
            Err(e) => {
                log::error!("[Metadata] Embed failed for {}: {:?}", series_name, e);
            }
        }
    }

    if let Err(e) = sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"UPDATE "Series" SET "updatedAt" = {now}, "lastMetadataSync" = {now_utc} WHERE id = $1"#,
        now = db.now_expr(),
        now_utc = db.now_utc_ts_expr()
    )))
        .bind(series_id)
        .execute(&db.pool)
        .await
    {
        log::error!("[Metadata] Failed to bump updatedAt for {}: {:?}", series_name, e);
    }
    PassOutcome::Synced
}

/// The ComicVine series UPDATE. `locked` (curated, or file priority): the cover plus blank-fills only;
/// otherwise the volume's fields land. The one-shot guess only fills a blank (book_type.rs).
/// Locked binds: cover, remote cover, guess, its source, genres, description, status, id.
/// Open binds: name, publisher, year, description, cover, status, remote cover, guess, its source, genres, id.
fn cv_series_update_sql(locked: bool) -> String {
    use crate::book_type::{set_clauses, BLANK};
    if locked {
        format!(
            r#"UPDATE "Series" SET "coverUrl"=$1,
               "remoteCoverUrl"=COALESCE($2, "remoteCoverUrl"),
               {book_type},
               genres=COALESCE(genres, $5),
               description=COALESCE(description, $6),
               status=COALESCE(status, $7)
               WHERE id=$8"#,
            book_type = set_clauses(BLANK, 3, 4)
        )
    } else {
        format!(
            r#"UPDATE "Series" SET name=$1, publisher=$2, year=$3, description=$4, "coverUrl"=$5, status=$6,
               "remoteCoverUrl"=COALESCE($7, "remoteCoverUrl"),
               {book_type},
               genres=COALESCE($10, genres)
               WHERE id=$11"#,
            book_type = set_clauses(BLANK, 8, 9)
        )
    }
}

/// The Metron series UPDATE, shaped like cv_series_update_sql, with universe. series_type is evidence:
/// it also replaces a Print nobody chose (book_type.rs).
/// Locked binds: cover, universe, remote cover, book type, its source, genres, description, status, id.
/// Open binds: name, publisher, year, description, cover, status, universe, remote cover, book type,
/// its source, genres, id.
fn metron_series_update_sql(locked: bool) -> String {
    use crate::book_type::{set_clauses, EVIDENCE_MAY_REPLACE};
    if locked {
        format!(
            r#"UPDATE "Series" SET "coverUrl"=$1, universe=COALESCE($2, universe),
               "remoteCoverUrl"=COALESCE($3, "remoteCoverUrl"),
               {book_type},
               genres=COALESCE(genres, $6),
               description=COALESCE(description, $7),
               status=COALESCE(status, $8)
               WHERE id=$9"#,
            book_type = set_clauses(EVIDENCE_MAY_REPLACE, 4, 5)
        )
    } else {
        format!(
            r#"UPDATE "Series" SET name=$1, publisher=$2, year=$3, description=$4, "coverUrl"=$5, status=$6, universe=COALESCE($7, universe),
               "remoteCoverUrl"=COALESCE($8, "remoteCoverUrl"),
               {book_type},
               genres=COALESCE($11, genres)
               WHERE id=$12"#,
            book_type = set_clauses(EVIDENCE_MAY_REPLACE, 9, 10)
        )
    }
}

/// True when a series was manually curated in the metadata editor — auto-sync must then leave its
/// narrative fields (name/publisher/year/description/status/universe) alone and only refresh the
/// cover + fill blank bookType/remoteCoverUrl.
async fn series_is_locked(db: &Db, series_id: &str) -> bool {
    // CAST for the Any driver — SQLite's BOOLEAN decltype has no mapping.
    sqlx::query_scalar::<_, i64>(r#"SELECT CAST("hasCustomMetadata" AS INTEGER) FROM "Series" WHERE id=$1"#)
        .bind(series_id)
        .fetch_optional(&db.pool)
        .await
        .ok()
        .flatten()
        .map(|v| v != 0)
        .unwrap_or(false)
}

/// Fetches the ComicVine volume + issues and upserts them into the database.
/// Parity with metadata-fetcher.ts (ComicVine branch).
#[allow(clippy::too_many_arguments)]
async fn fetch_comicvine(
    db: &Db,
    client: &Client,
    api_key: &str,
    series_id: &str,
    series_name: &str,
    metadata_id: &str,
    folder_path: &str,
    current_year: i32,
    current_cover: Option<String>,
    full_fetch: bool,
    has_custom_cover: bool,
    cover_source: &str,
    file_priority: bool,
) -> anyhow::Result<i32> {
    // ---- 1. Volume details ----
    // Shared response cache (metadata_cache_enabled) inside fetch_cv_volume: a hit is not an
    // upstream call, so usage logging and 429 handling only run on the real-fetch path.
    // `people,characters` are the volume resource's credit fields (parity with metadata-fetcher.ts).
    let field_list = format!("image,description,deck,publisher,start_year,name,{CV_VOLUME_CREDIT_FIELDS},concepts,end_year,count_of_issues");
    let vol_json = fetch_cv_volume(db, client, api_key, metadata_id, &field_list).await?;
    let vol_data = &vol_json["results"];
    if vol_data.is_null() {
        anyhow::bail!("Volume data not found on ComicVine for {}", metadata_id);
    }

    let name = vol_data["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(series_name).to_string();
    let publisher = vol_data["publisher"]["name"].as_str().filter(|s| !s.is_empty()).unwrap_or("Other").to_string();
    let year = vol_data["start_year"].as_str().and_then(|s| s.trim().parse::<i32>().ok()).filter(|y| *y != 0).unwrap_or(current_year);
    let description = vol_data["description"].as_str().or_else(|| vol_data["deck"].as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());
    let image_url = vol_data["image"]["medium_url"].as_str().or_else(|| vol_data["image"]["super_url"].as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());
    let status = if cv_is_ended(&vol_data["end_year"]) { "Ended" } else { "Ongoing" };

    // Genres from the volume's concepts (parity with parseComicVineCredits).
    let mut vol_genres: Vec<String> = Vec::new();
    if let Some(arr) = vol_data["concepts"].as_array() {
        for c in arr {
            if let Some(n) = c["name"].as_str() {
                if !n.is_empty() && !is_genre_noise(n) && !vol_genres.contains(&n.to_string()) {
                    vol_genres.push(n.to_string());
                }
            }
        }
    }
    let vol_genres_json = if vol_genres.is_empty() { None } else { serde_json::to_string(&vol_genres).ok() };

    // ComicVine has no format field, so book type is a conservative guess (beta.032): explicit
    // format hints in the volume name, or a single-issue volume at least two calendar years old.
    // NOTE: this function's own `current_year` parameter is actually the series' prior/fallback
    // year (see its use above), not today's date -- the age gate needs the real wall-clock year.
    let today_year: i32 = chrono::Utc::now().format("%Y").to_string().parse().unwrap_or(0);
    let guessed_book_type: Option<&'static str> = guess_book_type_from_cv_volume(vol_data, today_year);

    let final_cover = resolve_cover(client, image_url.as_deref(), folder_path, current_cover, has_custom_cover, cover_source).await;

    // Genre noise an earlier sync stored stays forever otherwise: the writes below only fill a blank
    // (or skip an empty list). Removing noise only ever takes junk out, so it applies in every mode
    // and to a locked series too. Done first, so a list that was all noise refills from the
    // filtered volume list in this same sync.
    let stored_genres: Option<String> = sqlx::query_scalar(r#"SELECT genres FROM "Series" WHERE id = $1"#)
        .bind(series_id)
        .fetch_optional(&db.pool)
        .await
        .ok()
        .flatten()
        .flatten();
    let cleaned_genres = strip_genre_noise_json(stored_genres.clone());
    if cleaned_genres != stored_genres {
        if let Err(e) = sqlx::query(r#"UPDATE "Series" SET genres = $1 WHERE id = $2"#)
            .bind(&cleaned_genres)
            .bind(series_id)
            .execute(&db.pool)
            .await
        {
            log::warn!("[Metadata] Failed to strip genre noise from series {}: {:?}", series_name, e);
        }
    }

    // remoteCoverUrl keeps the original provider URL for external consumers (series.json) —
    // coverUrl becomes a local path. The bookType heuristic only fills a blank (never clobbers
    // a manual categorization). Parity with metadata-fetcher.ts (beta.032-034).
    // A manually curated series keeps its narrative fields; only the cover + blank-fills update.
    // The guess only fills a blank and records that it is one (book_type.rs), so a file's <Format> or
    // Metron may still replace it.
    let guess_source = crate::book_type::source_for(guessed_book_type, "GUESS");
    let update_res = if series_is_locked(db, series_id).await || file_priority {
        // Locked OR file-priority: narrative fields stay as the files/admin set them; the cover and
        // blank-fills (incl. description/status, which the files may not have carried) still apply.
        sqlx::query(sqlx::AssertSqlSafe(cv_series_update_sql(true)))
        .bind(&final_cover)
        .bind(&image_url)
        .bind(guessed_book_type)
        .bind(guess_source)
        .bind(&vol_genres_json)
        .bind(&description)
        .bind(status)
        .bind(series_id)
        .execute(&db.pool)
        .await
    } else {
        sqlx::query(sqlx::AssertSqlSafe(cv_series_update_sql(false)))
        .bind(&name)
        .bind(&publisher)
        .bind(year)
        .bind(&description)
        .bind(&final_cover)
        .bind(status)
        .bind(&image_url)
        .bind(guessed_book_type)
        .bind(guess_source)
        .bind(&vol_genres_json)
        .bind(series_id)
        .execute(&db.pool)
        .await
    };
    if let Err(e) = update_res {
        log::error!("[Metadata] Failed to update series {}: {:?}", series_name, e);
    }

    // Library-aware recommendations (Beta A): the volume's people/characters go to SeriesCredit —
    // provider facts, written regardless of the locks above, and only REPLACED when the payload
    // carried the arrays (an older cached payload leaves the rows alone). Before the issue
    // pagination, so the Ended-complete early return below still leaves them written.
    // Parity with metadata-fetcher.ts.
    if let Some(credits) = parse_volume_credits(vol_data) {
        persist_series_credits(db, series_id, "COMICVINE", &credits).await;
    }

    tokio::time::sleep(Duration::from_secs(3)).await;

    // API-call reduction: an Ended series we already hold in full has no new issues to page, so skip
    // the entire /issues/ pagination (the bulk of the calls). The cheap volume call above still ran,
    // so series-level fields are refreshed. count_of_issues comes from the volume; status from end_year.
    // Local-first caveat (2026-07-26, worklist item 10 follow-up): scanner-born rows make the count
    // look complete without ever having been provider-paired — a match-time sync halted by a 429
    // leaves exactly that state. The shortcut is only safe once every row is enriched; until then
    // THIS fetch is what finishes the pairing (per-issue covers included), so it must run.
    let cv_total = vol_data["count_of_issues"].as_i64().unwrap_or(0);
    if !full_fetch && status == "Ended" && cv_total > 0 {
        let local_count: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "Issue" WHERE "seriesId" = $1"#)
            .bind(series_id).fetch_one(&db.pool).await.unwrap_or(0);
        if local_count >= cv_total {
            let unenriched: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                r#"SELECT COUNT(*) FROM "Issue" WHERE "seriesId" = $1 AND {}"#,
                unenriched_issue_predicate()
            )))
            .bind(series_id)
            .fetch_one(&db.pool)
            .await
            .unwrap_or(1); // on a read error, err toward fetching — never re-strand the series
            if unenriched == 0 {
                log::info!("[Metadata] {} is Ended and complete ({}/{}) — skipping ComicVine issue fetch.", series_name, local_count, cv_total);
                return Ok(0);
            }
            log::info!("[Metadata] {} is Ended and complete by count ({}/{}) but {} rows were never provider-paired — running the issue fetch.", series_name, local_count, cv_total, unenriched);
        }
    }

    // ---- 2. Paginated issues ----
    let mut offset: i32 = 0;
    let mut total_results: i32 = 1;
    let mut loop_count = 0;
    let mut synced_count = 0;
    let mut latest_date_ms: i64 = 0;
    // One write per row per SYNC (not per page): a duplicate provider number on a later page must
    // not overwrite a pairing made on an earlier one (issue #194 (c1) claim set). inserted_nums
    // guards the same-page dup case, where the fresh row isn't in the snapshot yet.
    let mut claimed: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut inserted_nums: Vec<String> = Vec::new();
    // #275: every issue id the volume lists, across the pages, for the unlink after the walk.
    let mut listed_ids: std::collections::HashSet<String> = std::collections::HashSet::new();

    while offset < total_results && loop_count < 20 {
        log::debug!("[Metadata Fetcher Debug] Fetching issues for volume {} (Offset: {}, Limit: 100)", metadata_id, offset);

        let filter_val = format!("volume:{}", metadata_id);
        let offset_str = offset.to_string();
        let issue_req = client
            .get("https://comicvine.gamespot.com/api/issues/")
            .query(&[
                ("api_key", api_key),
                ("format", "json"),
                ("filter", filter_val.as_str()),
                ("sort", "issue_number:asc"),
                ("limit", "100"),
                ("offset", offset_str.as_str()),
                // person/character/team/location credits ride along in the SAME list call (no extra
                // API budget) so per-issue credits populate without per-issue detail fetches (issue #179).
                ("field_list", "id,name,issue_number,store_date,cover_date,image,deck,description,person_credits,character_credits,team_credits,location_credits"),
            ])
            .header("User-Agent", "Omnibus/1.0")
            .timeout(Duration::from_secs(15))
            .build()?;
        let issue_full_url = issue_req.url().to_string();

        let issue_json: serde_json::Value = match crate::metadata_cache::get(db, "comicvine", &issue_full_url).await {
            Some(hit) => hit,
            None => {
                let issue_resp = client.execute(issue_req).await.map_err(crate::comicvine_refusal::without_api_key)?;
                crate::api_usage::log(&db.pool, "comicvine", "https://comicvine.gamespot.com/api/issues/").await;
                crate::comicvine_refusal::stop_on_rate_limit(&db.pool, issue_resp.status(), "issues fetch").await?;
                if crate::comicvine_refusal::is_cv_refusal(issue_resp.status()) {
                    return Err(crate::comicvine_refusal::cv_refusal_error(issue_resp, "issues fetch").await);
                }
                let j: serde_json::Value = issue_resp.json().await?;
                crate::metadata_cache::put(db, "comicvine", &issue_full_url, &j).await;
                j
            }
        };
        if offset == 0 {
            total_results = issue_json["number_of_total_results"].as_i64().unwrap_or(0) as i32;
        }
        if issue_json.get("results").and_then(|v| v.as_array()).is_none() {
            log::warn!("[Metadata] ComicVine issues response for {} (offset {}) carried no results array -- page treated as empty.", series_name, offset);
        }
        let cv_issues = issue_json["results"].as_array().cloned().unwrap_or_default();

        // Diagnostic (issue #179): ComicVine's docs list the credit fields as detail-only, but in
        // practice the list endpoint has returned person_credits (Discover depends on it). Log which
        // reality this instance sees, once per sync, so operators can tell where credits come from.
        if offset == 0 && !cv_issues.is_empty() {
            let has_credit_fields = cv_issues.iter().any(|i| i.get("person_credits").map(|v| !v.is_null()).unwrap_or(false));
            if !has_credit_fields {
                log::info!("[Metadata] ComicVine issues list carried no credit fields for {} — per-issue credits will populate via view-time enrichment instead.", series_name);
            }
        }

        // Re-fetch the series' issues each page so issues created on earlier pages are visible to
        // isSameIssue. Bool columns are CAST for the Any driver (no SQLite BOOLEAN mapping).
        // metadataId rides along for the number-anchored pairing (issue #194 (c1)).
        // #203: annual rows are EXCLUDED outright — number is the pairing identity anchor, and an
        // annual's numbers belong to a DIFFERENT provider volume; without this, the parent volume's
        // "#1" data lands on "Annual #1" via the number-only heal.
        let existing_issues = run_rows(
            db,
            series_id,
            CV_TARGET_COLUMNS,
        )
        .await?;

        // Pairing snapshot for resolve_pair_target: (row id, number, stored metadataId).
        let pair_snapshot: Vec<(String, String, Option<String>)> = existing_issues.iter().map(|r| (
            r.get::<String, _>("id"),
            r.get::<String, _>("number"),
            r.try_get::<Option<String>, _>("metadataId").unwrap_or(None),
        )).collect();

        // Cross-series id matches only (rows in THIS series pair via the number-anchored snapshot).
        // Kept for the legit adoption case — a request-created skeleton that predates this series —
        // and only honored by the resolver when the row's number ALSO agrees (issue #194: a global
        // id match with a disagreeing number is a mispair, never a steal target).
        let page_cv_ids: Vec<String> = cv_issues.iter()
            .filter_map(|i| i["id"].as_i64().map(|n| n.to_string()))
            .collect();
        listed_ids.extend(page_cv_ids.iter().cloned());
        let mut by_cv: std::collections::HashMap<String, sqlx::any::AnyRow> = std::collections::HashMap::new();
        let rows = cross_series_candidates(
            db, series_id, "COMICVINE",
            CV_TARGET_COLUMNS,
            &page_cv_ids,
        ).await?;
        for row in rows {
            if let Ok(Some(mid)) = row.try_get::<Option<String>, _>("metadataId") {
                by_cv.insert(mid, row);
            }
        }

        for cv_issue in &cv_issues {
            let issue_num = json_num_string(&cv_issue["issue_number"]).unwrap_or_else(|| "0".to_string());
            let cv_id_str = match cv_issue["id"].as_i64() {
                Some(id) => id.to_string(),
                None => continue, // can't dedupe without an id
            };

            let issue_date = cv_issue["store_date"].as_str().filter(|s| !s.is_empty())
                .or_else(|| cv_issue["cover_date"].as_str().filter(|s| !s.is_empty()))
                .map(|s| s.to_string());
            if let Some(d) = &issue_date {
                if let Some(ms) = parse_date_ms(d) {
                    if ms > latest_date_ms { latest_date_ms = ms; }
                }
            }

            let cv_name = cv_issue["name"].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string());
            let cv_desc = cv_issue["description"].as_str().or_else(|| cv_issue["deck"].as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());
            let cv_cover = cv_issue["image"]["medium_url"].as_str().or_else(|| cv_issue["image"]["small_url"].as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());

            // Number-anchored pairing (issue #194 (c1)): the resolver honors a stored id only when
            // the row's number agrees; otherwise the number wins and the id gets healed below.
            let cross = by_cv.get(&cv_id_str).map(|r| (r.get::<String, _>("id"), r.get::<String, _>("number")));
            let target = resolve_pair_target(
                &cv_id_str, &issue_num, &pair_snapshot,
                cross.as_ref().map(|(a, b)| (a.as_str(), b.as_str())),
                &claimed,
            );

            let (target_row, heal_id) = match &target {
                PairTarget::Update { row_id, heal_id, cross_series } => {
                    if *cross_series {
                        (by_cv.get(&cv_id_str), *heal_id)
                    } else {
                        (existing_issues.iter().find(|r| &r.get::<String, _>("id") == row_id), *heal_id)
                    }
                }
                PairTarget::Skip => {
                    log::info!("[Metadata] Duplicate provider number #{} ({}) for {} — first listing wins, skipping.", issue_num, cv_id_str, series_name);
                    continue;
                }
                PairTarget::Insert => (None, false),
            };

            // Lock + existing fields from the resolved target. On a heal (id changed) the row's
            // enrichment-era fields belonged to the WRONG issue — treat them as absent so the
            // provider payload replaces them instead of merging with wrong-issue leftovers.
            // EXCEPTION: a locked (hasCustomMetadata) row heals its id but keeps its curated
            // content — the lock outranks the reset.
            let is_locked = target_row
                .map(|r| r.try_get::<i64, _>("hasCustomMetadata").map(|v| v != 0).unwrap_or(false))
                .unwrap_or(false);
            // Review of #232: the release-date fill-only guard only makes sense for a row that HAS
            // a file -- a WANTED placeholder with no file yet has no cover date to protect, and
            // needs the provider's store date to keep moving as the real release date becomes
            // known (a delayed issue shifting on the release calendar).
            let has_file = target_row
                .and_then(|r| r.try_get::<Option<String>, _>("filePath").unwrap_or(None))
                .is_some_and(|p| !p.trim().is_empty());
            let reset_stale = heal_id && !is_locked;
            let (existing_name, existing_release, existing_genres, existing_desc, has_custom_cover, existing_cover) = if let Some(r) = target_row {
                (
                    if reset_stale { None } else { r.try_get::<Option<String>, _>("name").unwrap_or(None) },
                    if reset_stale { None } else { r.try_get::<Option<String>, _>("releaseDate").unwrap_or(None) },
                    if reset_stale { None } else { r.try_get::<Option<String>, _>("genres").unwrap_or(None) },
                    if reset_stale { None } else { r.try_get::<Option<String>, _>("description").unwrap_or(None) },
                    r.try_get::<i64, _>("hasCustomCover").map(|v| v != 0).unwrap_or(false),
                    r.try_get::<Option<String>, _>("coverUrl").unwrap_or(None),
                )
            } else {
                (None, None, None, None, false, None)
            };

            // #199 round 3: shared resolver — a null/generic provider name can no longer wipe a
            // real story title; lock + file-priority semantics unchanged (Node parity).
            let name_val = resolve_synced_name(existing_name, cv_name, &issue_num, is_locked, file_priority);
            // file_metadata_priority: a release date already on the row (read from ComicInfo.xml at scan)
            // is kept; the provider only fills a blank. ComicVine's store date otherwise silently
            // replaces the file's cover date, shifting Month/Day (and Year across a year boundary).
            let release_val = synced_release_date(existing_release, issue_date.clone(), is_locked, file_priority, has_file);
            // A locked (manually edited) issue keeps its description; file-priority keeps a non-empty
            // ComicInfo-derived one; otherwise take the provider's.
            let desc_val = prefer_existing(existing_desc, cv_desc.clone(), is_locked, file_priority);
            // A custom issue cover (set in the Smart Matcher) survives every sync; else the provider's wins.
            let cover_val = if has_custom_cover { existing_cover } else { cv_cover.clone() };
            // When locked keep existing genres; otherwise strip stored noise, then only (re)write when
            // the volume has them and the issue doesn't (a list that was all noise counts as blank).
            let existing_genres = if is_locked { existing_genres } else { strip_genre_noise_json(existing_genres) };
            let genres_val = if is_locked {
                existing_genres
            } else if vol_genres_json.is_some() && existing_genres.is_none() {
                vol_genres_json.clone()
            } else {
                existing_genres
            };

            // Per-issue credits/appearances from the list item (issue #179). merge_credit_json keeps
            // the existing column whenever the provider supplied nothing — a re-sync can never wipe
            // ComicInfo.xml-derived or manually added credits with '[]'. On a heal the existing
            // credits belonged to the wrong issue, so they read as absent (reset_stale) and the
            // guarded view-time enrichment refills them for the CORRECT id.
            let credits = cv_issue_credits(cv_issue);
            let existing_col = |col: &str| -> Option<String> {
                if reset_stale { return None; }
                target_row.and_then(|r| r.try_get::<Option<String>, _>(col).unwrap_or(None))
            };
            // A healed row drops DEEP_SYNCED — its deep data belonged to the old id.
            let match_state_val = if heal_id { "MATCHED" } else { next_match_state(existing_col("matchState")) };
            let writers_val = merge_credit_json(existing_col("writers"), &credits.writers, is_locked, file_priority);
            let artists_val = merge_credit_json(existing_col("artists"), &credits.artists, is_locked, file_priority);
            let cover_artists_val = merge_credit_json(existing_col("coverArtists"), &credits.cover_artists, is_locked, file_priority);
            let colorists_val = merge_credit_json(existing_col("colorists"), &credits.colorists, is_locked, file_priority);
            let letterers_val = merge_credit_json(existing_col("letterers"), &credits.letterers, is_locked, file_priority);
            let characters_val = merge_credit_json(existing_col("characters"), &credits.characters, is_locked, file_priority);
            let teams_val = merge_credit_json(existing_col("teams"), &credits.teams, is_locked, file_priority);
            let locations_val = merge_credit_json(existing_col("locations"), &credits.locations, is_locked, file_priority);
            let inker_val = merge_credit_json(existing_col("inker"), &credits.inkers, is_locked, file_priority);
            let editor_val = merge_credit_json(existing_col("editor"), &credits.editors, is_locked, file_priority);
            let translator_val = merge_credit_json(existing_col("translator"), &credits.translators, is_locked, file_priority);

            let res = if let PairTarget::Update { row_id, cross_series, .. } = &target {
                if heal_id {
                    log::info!("[Metadata] Healing issue #{} of {} — stored id disagreed with its number, re-linking to {} (issue #194).", issue_num, series_name, cv_id_str);
                }
                // ONE update shape for in-series and adoption: seriesId+metadataId always written
                // (agreeing values are no-ops), the row's NUMBER is never touched — number is the
                // identity anchor and only ever set at insert (issue #194: the old id-match branch
                // rewrote number and could turn row "1" into a second "4").
                let q = sqlx::query(
                    r#"UPDATE "Issue" SET "seriesId"=$1, "metadataId"=$2, "metadataSource"='COMICVINE', name=$3, "releaseDate"=$4, description=$5, "coverUrl"=$6, "matchState"=$16, genres=$7,
                       writers=$8, artists=$9, "coverArtists"=$10, colorists=$11, letterers=$12, characters=$13, teams=$14, locations=$15, inker=$18, editor=$19, translator=$20 WHERE id=$17"#,
                )
                .bind(series_id).bind(&cv_id_str).bind(&name_val).bind(&release_val)
                .bind(&desc_val).bind(&cover_val).bind(&genres_val)
                .bind(&writers_val).bind(&artists_val).bind(&cover_artists_val).bind(&colorists_val)
                .bind(&letterers_val).bind(&characters_val).bind(&teams_val).bind(&locations_val)
                .bind(match_state_val).bind(row_id)
                .bind(&inker_val).bind(&editor_val).bind(&translator_val)
                .execute(&db.pool).await;
                if q.is_ok() {
                    claimed.insert(row_id.clone());
                    if *cross_series {
                        log::info!("[Metadata] Adopted issue #{} ({}) into {} from another series (id+number agree).", issue_num, cv_id_str, series_name);
                    }
                }
                q
            } else {
                // Insert — also guarded against a same-page duplicate provider number (the fresh
                // row isn't in the snapshot yet, so the resolver can't see it).
                if inserted_nums.iter().any(|n| is_same_issue(n, &issue_num)) {
                    log::info!("[Metadata] Duplicate provider number #{} ({}) for {} — first listing wins, skipping.", issue_num, cv_id_str, series_name);
                    continue;
                }
                let new_id = uuid::Uuid::new_v4().to_string();
                let q = sqlx::query(sqlx::AssertSqlSafe(format!(
                    r#"INSERT INTO "Issue"
                       (id, "seriesId", "metadataId", "metadataSource", number, status, name, "releaseDate", description, "coverUrl", "matchState", genres,
                        writers, artists, "coverArtists", colorists, letterers, characters, teams, locations, inker, editor, translator, "createdAt", "updatedAt")
                       VALUES ($1,$2,$3,'COMICVINE',$4,'WANTED',$5,$6,$7,$8,'MATCHED',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20, {now}, {now})"#,
                    now = db.now_expr()
                )))
                .bind(&new_id).bind(series_id).bind(&cv_id_str).bind(&issue_num)
                .bind(&name_val).bind(&release_val).bind(&cv_desc).bind(&cv_cover).bind(&genres_val)
                .bind(&writers_val).bind(&artists_val).bind(&cover_artists_val).bind(&colorists_val)
                .bind(&letterers_val).bind(&characters_val).bind(&teams_val).bind(&locations_val)
                .bind(&inker_val).bind(&editor_val).bind(&translator_val)
                .execute(&db.pool).await;
                if q.is_ok() { inserted_nums.push(issue_num.clone()); }
                q
            };

            if let Err(e) = res {
                log::error!("[Metadata] Failed to upsert issue #{} for {}: {:?}", issue_num, series_name, e);
            } else {
                synced_count += 1;
            }
        }

        offset += 100;
        loop_count += 1;
        tokio::time::sleep(Duration::from_secs(3)).await;
    }

    // #275: with the whole volume listed, a file-backed row an earlier match left holding another
    // volume's issue goes back to unmatched. A failed unlink never fails the sync.
    if listing_is_complete(listed_ids.len(), total_results as i64, offset >= total_results) {
        if let Err(e) = unlink_unlisted_run_rows(db, series_id, series_name, "COMICVINE", &listed_ids).await {
            log::warn!("[Metadata] Couldn't unlink {}'s rows left from an earlier match: {:?}", series_name, e);
        }
    }

    // "Ended" after the admin-configured inactivity window (only if not already flagged by end_year).
    if status != "Ended" && latest_date_ms > 0 {
        if let Some((cutoff_ms, months)) = get_series_ended_cutoff(db).await {
            if latest_date_ms < cutoff_ms {
                if let Err(e) = sqlx::query(r#"UPDATE "Series" SET status='Ended' WHERE id=$1"#).bind(series_id).execute(&db.pool).await {
                    log::error!("[Metadata] Failed to mark {} as Ended: {:?}", series_name, e);
                }
                log::info!("[Metadata] Series \"{}\" marked as Ended after {}+ months without a new issue.", series_name, months);
            }
        }
    }

    log::info!("[Metadata] Successfully synced {} ComicVine issues for {}.", synced_count, series_name);
    Ok(synced_count)
}

/// Providers rarely report when a series ends, so Omnibus guesses: no new issue within the
/// admin-configured window (months) = Ended. Returns None when the guess is disabled (window
/// of 0 / "Never"). Parity with metadata-fetcher.ts getSeriesEndedCutoff (beta.034).
async fn get_series_ended_cutoff(db: &Db) -> Option<(i64, i32)> {
    let raw = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'series_ended_months'"#)
        .fetch_optional(&db.pool)
        .await
        .ok()
        .flatten();
    let months = raw.as_deref().and_then(|v| v.trim().parse::<i32>().ok()).unwrap_or(18);
    if months <= 0 {
        return None;
    }
    let window_ms = (months as f64 * 30.44 * 24.0 * 60.0 * 60.0 * 1000.0).round() as i64;
    Some((chrono::Utc::now().timestamp_millis() - window_ms, months))
}

/// The configured Metron credentials (API token preferred, else username + password).
pub(crate) async fn metron_auth(db: &sqlx::AnyPool) -> Option<MetronAuth> {
    crate::metron_client::load_auth(db).await
}

/// ISO timestamp ("2026-07-10T12:34:56", space-separated, or fractional/Z variants) -> RFC 7231
/// IMF-fixdate for the If-Modified-Since header. None when unparseable (send no header over a bogus one).
fn iso_to_http_date(iso: &str) -> Option<String> {
    let cleaned = iso.trim().replace(' ', "T");
    let cleaned = cleaned.trim_end_matches('Z');
    let base = cleaned.split('.').next().unwrap_or("");
    let dt = chrono::NaiveDateTime::parse_from_str(base, "%Y-%m-%dT%H:%M:%S").ok()?;
    Some(dt.format("%a, %d %b %Y %H:%M:%S GMT").to_string())
}

/// A background Metron GET through the shared client (metron_client.rs): token or Basic auth, pacing
/// from Metron's rate-limit headers, retries only on 429/5xx, the shared response cache.
/// `if_modified_since`: RFC 7231 date for conditional detail requests (metron.cloud best-practices) --
/// the server answers 304 with no body when the resource is unchanged; callers must branch on status.
pub(crate) async fn metron_fetch(db: &Db, client: &Client, auth: &MetronAuth, url: &str, timeout_secs: u64, max_retries: u32, if_modified_since: Option<&str>) -> anyhow::Result<(u16, serde_json::Value)> {
    crate::metron_client::metron_get(db, client, auth, crate::metron_client::MetronRequest {
        url,
        timeout_secs,
        max_attempts: max_retries,
        if_modified_since,
        use_cache: true,
    }).await
}

/// Builds the issue display name (parity with metron.ts getSeriesIssues name logic).
pub(crate) fn metron_issue_name(issue: &serde_json::Value, number: &str) -> String {
    let series_name = issue["series"].as_str().map(|s| s.to_string())
        .or_else(|| issue["series"]["name"].as_str().map(|s| s.to_string()))
        .unwrap_or_default();
    let issue_name = issue["title"].as_str()
        .or_else(|| issue["issue_name"].as_str())
        .or_else(|| issue["issue"].as_str())
        .unwrap_or("")
        .to_string();

    let mut full_name = if !series_name.is_empty() {
        format!("{} #{}", series_name, number)
    } else {
        format!("Issue #{}", number)
    };

    static RE_GENERIC: OnceLock<Regex> = OnceLock::new();
    let re_generic = RE_GENERIC.get_or_init(|| Regex::new(r"(?i)^Issue\s*#?\s*\d+$").unwrap());
    let is_generic = re_generic.is_match(&issue_name);
    let hash_num = format!("#{}", number);

    if !issue_name.is_empty() && issue_name != series_name && !issue_name.contains(&hash_num) && !is_generic {
        full_name = format!("{}: {}", full_name, issue_name);
    } else if !issue_name.is_empty() && issue_name.contains(&hash_num) && !is_generic {
        full_name = issue_name;
    }
    full_name
}

/// Fetches the Metron series + issues and upserts them. Parity with metadata-fetcher.ts (METRON branch).
/// Note: Metron's issue_list returns no per-issue credits, so writers/artists/characters are stored as "[]"
/// (matching the Node behavior — richer credits would require per-issue getIssueDetails calls).
#[allow(clippy::too_many_arguments)]
async fn fetch_metron(
    db: &Db,
    client: &Client,
    series_id: &str,
    series_name: &str,
    metadata_id: &str,
    folder_path: &str,
    current_year: i32,
    current_cover: Option<String>,
    last_sync: Option<&str>,
    full_fetch: bool,
    has_custom_cover: bool,
    cover_source: &str,
    file_priority: bool,
    // The per-issue detail pass runs this sync (runs_detail_pass: the setting, or a person's ask).
    run_detail_pass: bool,
) -> anyhow::Result<i32> {
    let auth = match metron_auth(&db.pool).await {
        Some(a) => a,
        None => {
            log::warn!("[Metadata] Metron credentials missing; skipping {}", series_name);
            return Ok(0);
        }
    };

    // ---- 1. Series details (numeric id → /series/{id}/, slug → /series/?name=) ----
    let is_numeric = metadata_id.trim().parse::<i64>().is_ok();
    let detail_url = if is_numeric {
        format!("https://metron.cloud/api/series/{}/", metadata_id)
    } else {
        format!("https://metron.cloud/api/series/?name={}", urlencoding::encode(metadata_id))
    };

    // Conditional fetch on scheduled sweeps (never on a manual refresh): Metron honors
    // If-Modified-Since on detail endpoints with a bodyless 304 (their API best-practices).
    let ims_header = if !full_fetch { last_sync.and_then(iso_to_http_date) } else { None };
    let (status, mut series_data) = metron_fetch(db, client, &auth, &detail_url, 10, 3, ims_header.as_deref()).await?;
    if status == 404 {
        anyhow::bail!("Series {} not found on Metron", metadata_id);
    }
    // 304 = series-level fields unchanged since our last sync. Skip the series update AND the cover
    // re-resolution (the bodyless response has nothing to apply -- writing it would fabricate
    // "Unknown" fields), but still run the incremental issue top-up below for new/changed issues.
    let series_unchanged = status == 304 && is_numeric;
    if series_unchanged {
        log::debug!("[Metron Debug] Series {} unchanged since last sync (304) -- skipping series-level update.", series_name);
    }
    if !is_numeric {
        let results = series_data["results"].as_array().cloned().unwrap_or_default();
        if results.is_empty() {
            anyhow::bail!("Series slug {} returned 0 results on Metron", metadata_id);
        }
        series_data = results[0].clone();
    }

    let real_series_id = series_data["id"].as_i64().map(|i| i.to_string()).unwrap_or_else(|| metadata_id.to_string());

    let issue_list_url = format!("https://metron.cloud/api/series/{}/issue_list/", real_series_id);

    // One first-page fetch serves BOTH the cover (first issue's image) and, on a full walk, the
    // first page of the issue pagination below. The old shape made a throwaway cover-only call
    // (errors silently swallowed, retries=1) and then re-fetched the same page in the walk --
    // a duplicated API call on every full sync. Skipped entirely on a 304 (nothing changed).
    let mut cover_remote: Option<String> = None;
    let mut first_page: Option<serde_json::Value> = None;
    if !series_unchanged {
        let (_, il) = metron_fetch(db, client, &auth, &issue_list_url, 15, 3, None).await?;
        cover_remote = il["results"][0]["image"].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string());
        first_page = Some(il);
    }

    let name = series_data["series"].as_str().or_else(|| series_data["name"].as_str()).filter(|s| !s.is_empty()).unwrap_or("Unknown").to_string();
    let year = series_data["year_began"].as_i64().map(|y| y as i32).filter(|y| *y != 0).unwrap_or(current_year);
    let publisher = series_data["publisher"]["name"].as_str().or_else(|| series_data["publisher"].as_str()).filter(|s| !s.is_empty()).unwrap_or("Unknown").to_string();
    let description = series_data["desc"].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string());
    let status_str = if series_data["status"]["name"].as_str() == Some("Ended") { "Ended" } else { "Ongoing" };
    // Universe (e.g. an imprint) — Metron maps series.universe?.name. Parity with metadata-fetcher.ts.
    let universe = series_data["universe"]["name"].as_str()
        .or_else(|| series_data["universe"].as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    // Series-level genres from Metron's detail payload (issue #180). On a 304 the bodyless payload
    // yields None, so the COALESCE writes below leave the existing column untouched.
    let series_genres_json = names_json(&series_data, "genres");

    // Metron's series_type is evidence for the Mylar booktype: it fills a blank and replaces a Print
    // nobody chose, never the admin's choice (book_type.rs).
    let book_type = map_series_type(&series_data["series_type"]);
    let book_type_source = crate::book_type::source_for(book_type, "METRON");

    if !series_unchanged {
    let final_cover = resolve_cover(client, cover_remote.as_deref(), folder_path, current_cover, has_custom_cover, cover_source).await;

    // A manually curated series keeps its narrative fields; only the cover + blank-fills update.
    let update_res = if series_is_locked(db, series_id).await || file_priority {
        sqlx::query(sqlx::AssertSqlSafe(metron_series_update_sql(true)))
        .bind(&final_cover).bind(&universe).bind(&cover_remote).bind(book_type).bind(book_type_source).bind(&series_genres_json)
        .bind(&description).bind(status_str).bind(series_id)
        .execute(&db.pool).await
    } else {
        sqlx::query(sqlx::AssertSqlSafe(metron_series_update_sql(false)))
        .bind(&name).bind(&publisher).bind(year).bind(&description).bind(&final_cover).bind(status_str).bind(&universe)
        .bind(&cover_remote).bind(book_type).bind(book_type_source).bind(&series_genres_json).bind(series_id)
        .execute(&db.pool).await
    };
    if let Err(e) = update_res {
        log::error!("[Metadata] Failed to update Metron series {}: {:?}", series_name, e);
    }
    }

    let local_count: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "Issue" WHERE "seriesId" = $1"#)
        .bind(series_id).fetch_one(&db.pool).await.unwrap_or(0);

    // API-call reduction: an Ended series we already hold in full has no new issues to page — skip the
    // issue_list pagination (issue_count from the series detail above; status from status_str). The
    // cheap series-detail + cover calls already ran, so series-level fields are still refreshed.
    let metron_total = series_data["issue_count"].as_i64().unwrap_or(0);
    if !full_fetch && status_str == "Ended" && metron_total > 0 && local_count >= metron_total {
        log::info!("[Metadata] {} is Ended and complete ({}/{}) — skipping Metron issue fetch.", series_name, local_count, metron_total);
        // Detail enrichment still runs on this shortcut path — otherwise an Ended-and-complete
        // series could never be backfilled after the admin enables metron_detail_credits.
        if run_detail_pass {
            metron_detail_credits_nonfatal(db, client, &auth, series_id, series_name, file_priority).await?;
        }
        return Ok(0);
    }

    // ---- 2. All issues (follow the `next` cursor) ----
    // Incremental top-up: once we already hold issues and have a prior sync time, ask Metron for only
    // those modified since (modified_gt — per the project's API best-practices). Full walk when never
    // synced or locally empty; if Metron ignores the param it just returns everything (still correct —
    // the recency-ended check below re-bases on local data, not just this run's results).
    let mut start_url = issue_list_url.clone();
    let mut incremental = false;
    if !full_fetch && local_count > 0 {
        if let Some(since) = last_sync {
            let sep = if start_url.contains('?') { '&' } else { '?' };
            start_url = format!("{}{}modified_gt={}", start_url, sep, urlencoding::encode(since));
            incremental = true;
            log::debug!("[Metron Debug] Incremental issue fetch since {} for {}", since, series_name);
        }
    }
    let mut all_issues: Vec<serde_json::Value> = Vec::new();
    // A full walk starts from the first page already fetched for the cover; incremental walks use
    // their own modified_gt URL (the plain first page would hand back unchanged issues).
    let mut next_url = match (incremental, first_page.take()) {
        (false, Some(fp)) => {
            if let Some(arr) = fp["results"].as_array() { all_issues.extend(arr.clone()); }
            fp["next"].as_str().map(|s| s.to_string())
        }
        _ => Some(start_url),
    };
    while let Some(url) = next_url {
        let (_, data) = metron_fetch(db, client, &auth, &url, 15, 3, None).await?;
        if let Some(arr) = data["results"].as_array() {
            all_issues.extend(arr.clone());
        }
        next_url = data["next"].as_str().map(|s| s.to_string());
    }
    log::debug!("[Metron Debug] Issue walk for {} returned {} issue(s){}.", series_name, all_issues.len(), if incremental { " (incremental)" } else { "" });

    // Bool columns are CAST for the Any driver (no SQLite BOOLEAN mapping). metadataId rides
    // along for the number-anchored pairing (issue #194 (c1)).
    // #203: annual rows are EXCLUDED outright — their numbers belong to a different provider
    // volume, and the number-only heal would otherwise stamp the parent volume's data onto them.
    let existing_issues = run_rows(
        db,
        series_id,
        METRON_TARGET_COLUMNS,
    )
    .await?;

    // Pairing snapshot for resolve_pair_target: (row id, number, stored metadataId).
    let pair_snapshot: Vec<(String, String, Option<String>)> = existing_issues.iter().map(|r| (
        r.get::<String, _>("id"),
        r.get::<String, _>("number"),
        r.try_get::<Option<String>, _>("metadataId").unwrap_or(None),
    )).collect();

    // Cross-series id matches only — the resolver honors them solely when the number also agrees
    // (issue #194: a global id match with a disagreeing number is a mispair, never a steal target).
    let all_meta_ids: Vec<String> = all_issues.iter()
        .filter_map(|i| i["id"].as_i64().map(|n| n.to_string()))
        .collect();
    let mut by_meta: std::collections::HashMap<String, sqlx::any::AnyRow> = std::collections::HashMap::new();
    let rows = cross_series_candidates(
        db, series_id, "METRON",
        METRON_TARGET_COLUMNS,
        &all_meta_ids,
    ).await?;
    for row in rows {
        if let Ok(Some(mid)) = row.try_get::<Option<String>, _>("metadataId") {
            by_meta.insert(mid, row);
        }
    }

    let mut synced_count = 0;
    let mut latest_date_ms: i64 = 0;
    // Claim set + same-batch insert-number guard (issue #194 (c1)) — one write per row per sync.
    let mut claimed: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut inserted_nums: Vec<String> = Vec::new();

    for issue in &all_issues {
        let source_id = match issue["id"].as_i64() {
            Some(id) => id.to_string(),
            None => continue,
        };
        let issue_num = json_num_string(&issue["number"]).unwrap_or_else(|| "0".to_string());
        let issue_date = issue["store_date"].as_str().filter(|s| !s.is_empty())
            .or_else(|| issue["cover_date"].as_str().filter(|s| !s.is_empty()))
            .map(|s| s.to_string());
        if let Some(d) = &issue_date {
            if let Some(ms) = parse_date_ms(d) {
                if ms > latest_date_ms { latest_date_ms = ms; }
            }
        }

        let issue_name = metron_issue_name(issue, &issue_num);
        let issue_desc = issue["desc"].as_str().or_else(|| issue["description"].as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());
        let issue_cover = issue["image"].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string());

        // Number-anchored pairing (issue #194 (c1)) — same contract as the CV branch.
        let cross = by_meta.get(&source_id).map(|r| (r.get::<String, _>("id"), r.get::<String, _>("number")));
        let target = resolve_pair_target(
            &source_id, &issue_num, &pair_snapshot,
            cross.as_ref().map(|(a, b)| (a.as_str(), b.as_str())),
            &claimed,
        );

        let (target_row, heal_id) = match &target {
            PairTarget::Update { row_id, heal_id, cross_series } => {
                if *cross_series {
                    (by_meta.get(&source_id), *heal_id)
                } else {
                    (existing_issues.iter().find(|r| &r.get::<String, _>("id") == row_id), *heal_id)
                }
            }
            PairTarget::Skip => {
                log::info!("[Metadata] Duplicate provider number #{} ({}) for {} — first listing wins, skipping.", issue_num, source_id, series_name);
                continue;
            }
            PairTarget::Insert => (None, false),
        };

        let is_locked = target_row
            .map(|r| r.try_get::<i64, _>("hasCustomMetadata").map(|v| v != 0).unwrap_or(false))
            .unwrap_or(false);
        // Healed rows treat wrong-issue fields as absent; a locked row keeps curated content.
        let reset_stale = heal_id && !is_locked;
        let (existing_name, existing_release, has_custom_cover, existing_cover) = if let Some(r) = target_row {
            (
                if reset_stale { None } else { r.try_get::<Option<String>, _>("name").unwrap_or(None) },
                if reset_stale { None } else { r.try_get::<Option<String>, _>("releaseDate").unwrap_or(None) },
                r.try_get::<i64, _>("hasCustomCover").map(|v| v != 0).unwrap_or(false),
                r.try_get::<Option<String>, _>("coverUrl").unwrap_or(None),
            )
        } else {
            (None, None, false, None)
        };

        let has_file = target_row
            .and_then(|r| r.try_get::<Option<String>, _>("filePath").unwrap_or(None))
            .is_some_and(|p| !p.trim().is_empty());
        let metron_existing_state: Option<String> = if reset_stale { None } else {
            target_row.and_then(|r| r.try_get::<Option<String>, _>("matchState").unwrap_or(None))
        };
        let match_state_val = if heal_id { "MATCHED" } else { next_match_state(metron_existing_state) };

        // Issue genres from the series-level Metron genres, fill-blank only (parity with the CV
        // volume-concepts -> issue-genres flow): locked keeps its value; an issue that already has
        // genres keeps them; only a blank column takes the series value.
        let existing_genres: Option<String> = if reset_stale { None } else {
            target_row.and_then(|r| r.try_get::<Option<String>, _>("genres").unwrap_or(None))
        };
        let genres_val: Option<String> = if is_locked {
            existing_genres
        } else if series_genres_json.is_some() && existing_genres.is_none() {
            series_genres_json.clone()
        } else {
            existing_genres
        };

        // #199 round 3: Metron list names are composites ("X-Men (1991) #154") — the shared
        // resolver lets them fill blanks but never clobber a real story title that the detail
        // pass (or a ComicInfo read) already landed. Lock + file priority unchanged.
        let name_val: Option<String> = resolve_synced_name(existing_name, Some(issue_name), &issue_num, is_locked, file_priority);
        let release_val: Option<String> = synced_release_date(existing_release, issue_date.clone(), is_locked, file_priority, has_file);
        // A custom issue cover (set in the Smart Matcher) survives every sync; else the provider's wins.
        let cover_val: Option<String> = if has_custom_cover { existing_cover } else { issue_cover.clone() };

        let res = if let PairTarget::Update { row_id, cross_series, .. } = &target {
            if heal_id {
                log::info!("[Metadata] Healing issue #{} of {} — stored id disagreed with its number, re-linking to {} (issue #194).", issue_num, series_name, source_id);
            }
            let q = if is_locked {
                // Manually edited (hasCustomMetadata): heal the linkage but keep name/releaseDate/
                // description and the creator credits — only re-affirm cover + match state.
                sqlx::query(
                    r#"UPDATE "Issue" SET "seriesId"=$1, "metadataId"=$2, "metadataSource"='METRON', "coverUrl"=$3, "matchState"=$4 WHERE id=$5"#,
                )
                .bind(series_id).bind(&source_id).bind(&cover_val).bind(match_state_val).bind(row_id)
                .execute(&db.pool).await
            } else {
                // Credit columns left untouched — Metron's issue_list has no per-issue credits and a
                // literal-'[]' write would wipe ComicInfo-derived data (issue #179). The row's NUMBER
                // is never touched — it's the identity anchor, set only at insert (issue #194).
                sqlx::query(
                    r#"UPDATE "Issue" SET "seriesId"=$1, "metadataId"=$2, "metadataSource"='METRON', name=$3, "releaseDate"=$4, description=$5, "coverUrl"=$6, "matchState"=$7, genres=$8 WHERE id=$9"#,
                )
                .bind(series_id).bind(&source_id).bind(&name_val).bind(&release_val).bind(&issue_desc).bind(&cover_val).bind(match_state_val).bind(&genres_val).bind(row_id)
                .execute(&db.pool).await
            };
            if q.is_ok() {
                claimed.insert(row_id.clone());
                if *cross_series {
                    log::info!("[Metadata] Adopted issue #{} ({}) into {} from another series (id+number agree).", issue_num, source_id, series_name);
                }
            }
            q
        } else {
            if inserted_nums.iter().any(|n| is_same_issue(n, &issue_num)) {
                log::info!("[Metadata] Duplicate provider number #{} ({}) for {} — first listing wins, skipping.", issue_num, source_id, series_name);
                continue;
            }
            let new_id = uuid::Uuid::new_v4().to_string();
            let q = sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "Issue"
                   (id, "seriesId", "metadataId", "metadataSource", number, status, name, "releaseDate", description, "coverUrl", genres, writers, artists, characters, "matchState", "createdAt", "updatedAt")
                   VALUES ($1,$2,$3,'METRON',$4,'WANTED',$5,$6,$7,$8,$9,'[]','[]','[]','MATCHED', {now}, {now})"#,
                now = db.now_expr()
            )))
            .bind(&new_id).bind(series_id).bind(&source_id).bind(&issue_num).bind(&name_val).bind(&release_val).bind(&issue_desc).bind(&issue_cover).bind(&genres_val)
            .execute(&db.pool).await;
            if q.is_ok() { inserted_nums.push(issue_num.clone()); }
            q
        };

        if let Err(e) = res {
            log::error!("[Metadata] Failed to upsert Metron issue #{} for {}: {:?}", issue_num, series_name, e);
        } else {
            synced_count += 1;
        }
    }

    // #275: a full walk (not a modified_gt top-up) lists the whole series; with it, a file-backed row
    // an earlier match left holding another series' issue goes back to unmatched. A 304 on the series
    // detail carries no issue_count, so the walk's own count stands in. Never fails the sync.
    let listed_meta_ids: std::collections::HashSet<String> = all_meta_ids.iter().cloned().collect();
    let reported_total = if metron_total > 0 { metron_total } else { listed_meta_ids.len() as i64 };
    if listing_is_complete(listed_meta_ids.len(), reported_total, !incremental) {
        if let Err(e) = unlink_unlisted_run_rows(db, series_id, series_name, "METRON", &listed_meta_ids).await {
            log::warn!("[Metadata] Couldn't unlink {}'s rows left from an earlier match: {:?}", series_name, e);
        }
    }

    // Recency-ended re-bases on the latest release date we hold LOCALLY (not just this run's results),
    // so an incremental (modified_gt) fetch that returned nothing new can't falsely keep a long-stale
    // series "Ongoing". Falls back to a DB MAX only when this run surfaced no dated issue.
    let mut effective_latest = latest_date_ms;
    if effective_latest == 0 {
        if let Ok(Some(d)) = sqlx::query_scalar::<_, Option<String>>(
            r#"SELECT MAX("releaseDate") FROM "Issue" WHERE "seriesId" = $1 AND "releaseDate" IS NOT NULL AND "releaseDate" <> ''"#,
        ).bind(series_id).fetch_one(&db.pool).await {
            if let Some(ms) = parse_date_ms(&d) { effective_latest = ms; }
        }
    }
    if status_str != "Ended" && effective_latest > 0 {
        if let Some((cutoff_ms, months)) = get_series_ended_cutoff(db).await {
            if effective_latest < cutoff_ms {
                if let Err(e) = sqlx::query(r#"UPDATE "Series" SET status='Ended' WHERE id=$1"#).bind(series_id).execute(&db.pool).await {
                    log::error!("[Metadata] Failed to mark {} as Ended: {:?}", series_name, e);
                }
                log::info!("[Metadata] Series \"{}\" marked as Ended after {}+ months without a new issue.", series_name, months);
            }
        }
    }

    // The per-issue detail pass: the metron_detail_credits setting, or a person's ask on the Refresh
    // button (runs_detail_pass). Since Metron beta 4 a targeted sync alone - a match, Accept All, an
    // import - no longer forces it (#199 round 3 had it always run at match time); those issues get
    // their details when the setting is on, when someone refreshes and says yes, or when one is
    // opened. The daily budget guard inside the pass applies either way.
    if run_detail_pass {
        metron_detail_credits_nonfatal(db, client, &auth, series_id, series_name, file_priority).await?;
    }

    log::info!("[Metadata] Successfully synced {} Metron issues for {}.", synced_count, series_name);
    Ok(synced_count)
}

/// Non-fatal wrapper around metron_detail_credit_pass: only a FATAL_RATE_LIMIT (Metron has cut us
/// off — the batch must halt to protect our IP) propagates; any other error just logs, because the
/// series sync itself already succeeded and leftover issues simply retry on the next sync.
async fn metron_detail_credits_nonfatal(
    db: &Db,
    client: &Client,
    auth: &MetronAuth,
    series_id: &str,
    series_name: &str,
    file_priority: bool,
) -> anyhow::Result<()> {
    match metron_detail_credit_pass(db, client, auth, series_id, series_name, file_priority).await {
        Ok((enriched, deferred)) => {
            if enriched > 0 {
                log::info!(
                    "[Metadata] Enriched {} Metron issue(s) of {} with detail-call credits{}.",
                    enriched, series_name,
                    if deferred > 0 { format!(" ({} deferred on budget)", deferred) } else { String::new() }
                );
            }
            Ok(())
        }
        Err(e) => {
            if e.to_string().contains("FATAL_RATE_LIMIT") {
                return Err(e);
            }
            log::warn!("[Metadata] Metron credit enrichment for {} stopped early: {} — remaining issues retry next sync.", series_name, e);
            Ok(())
        }
    }
}

/// Per-issue Metron detail enrichment — credits AND the story title (#199 round 3), since the
/// issue_list endpoint carries neither; each issue costs one /issue/{id}/ detail call. Runs when the
/// metron_detail_credits setting is on or a person asked on the Refresh button (runs_detail_pass), for
/// owned issues only (DETAIL_PASS_CANDIDATES). Budget-gated against the account's daily Metron window (the
/// limit Metron reports, which varies by donor tier) with a reserve so normal syncing never starves — issues left over stay
/// non-DEEP_SYNCED and are picked up on the next sync (same deferral model as the unmatched sweep,
/// discussion #177). Fetched credits merge through the never-wipe policy (issue #179) and the issue
/// is promoted to DEEP_SYNCED, which also stops the view-time lazy fetch from re-paying for it.
/// Returns (enriched, deferred_on_budget).
async fn metron_detail_credit_pass(
    db: &Db,
    client: &Client,
    auth: &MetronAuth,
    series_id: &str,
    series_name: &str,
    file_priority: bool,
) -> anyhow::Result<(usize, usize)> {
    // Owned, not-yet-detailed, unlocked Metron issues (see DETAIL_PASS_CANDIDATES).
    let rows = sqlx::query(DETAIL_PASS_CANDIDATES)
    .bind(series_id)
    .fetch_all(&db.pool)
    .await?;

    if rows.is_empty() {
        return Ok((0, 0));
    }

    let mut enriched = 0usize;
    for (i, row) in rows.iter().enumerate() {
        if crate::metron_client::optional_budget_exhausted(db).await {
            let deferred = rows.len() - i;
            log::info!("[Metadata] Metron daily budget nearly used — deferring credit enrichment for {} issue(s) of {} to the next sync.", deferred, series_name);
            return Ok((enriched, deferred));
        }

        let issue_id: String = row.get("id");
        let meta_id: String = row.get("metadataId");
        let issue_num: String = row.try_get("number").unwrap_or_default();

        let url = format!("https://metron.cloud/api/issue/{}/", meta_id);
        let (status, data) = metron_fetch(db, client, auth, &url, 10, 2, None).await?;
        if status == 404 {
            // Gone from Metron — promote anyway so we never re-pay for a lookup that can't succeed.
            let _ = sqlx::query(r#"UPDATE "Issue" SET "matchState"='DEEP_SYNCED' WHERE id=$1"#)
                .bind(&issue_id).execute(&db.pool).await;
            log::debug!("[Metron Debug] Issue {} (#{}) returned 404 during credit enrichment — marked DEEP_SYNCED.", meta_id, issue_num);
            continue;
        }

        let credits = metron_issue_credits(&data);
        let col = |name: &str| -> Option<String> { row.try_get::<Option<String>, _>(name).unwrap_or(None) };
        // #199 round 3: the story title finally lands with the credits. None → COALESCE keeps
        // the current name (a detail without a real title changes nothing).
        let name_write = detail_name_write(
            col("name").as_deref(),
            metron_detail_story_title(&data),
            &issue_num,
            file_priority,
        );
        let writers_val = merge_credit_json(col("writers"), &credits.writers, false, file_priority);
        let artists_val = merge_credit_json(col("artists"), &credits.artists, false, file_priority);
        let cover_artists_val = merge_credit_json(col("coverArtists"), &credits.cover_artists, false, file_priority);
        let colorists_val = merge_credit_json(col("colorists"), &credits.colorists, false, file_priority);
        let letterers_val = merge_credit_json(col("letterers"), &credits.letterers, false, file_priority);
        let characters_val = merge_credit_json(col("characters"), &credits.characters, false, file_priority);
        let teams_val = merge_credit_json(col("teams"), &credits.teams, false, file_priority);
        let story_arcs_val = merge_credit_json(col("storyArcs"), &credits.story_arcs, false, file_priority);
        let inker_val = merge_credit_json(col("inker"), &credits.inkers, false, file_priority);
        let editor_val = merge_credit_json(col("editor"), &credits.editors, false, file_priority);
        let translator_val = merge_credit_json(col("translator"), &credits.translators, false, file_priority);

        let res = sqlx::query(
            r#"UPDATE "Issue" SET writers=$1, artists=$2, "coverArtists"=$3, colorists=$4, letterers=$5,
               characters=$6, teams=$7, "storyArcs"=$8, inker=$10, editor=$11, translator=$12,
               name=COALESCE($13, name), "matchState"='DEEP_SYNCED' WHERE id=$9"#,
        )
        .bind(&writers_val).bind(&artists_val).bind(&cover_artists_val).bind(&colorists_val)
        .bind(&letterers_val).bind(&characters_val).bind(&teams_val).bind(&story_arcs_val)
        .bind(&issue_id)
        .bind(&inker_val).bind(&editor_val).bind(&translator_val)
        .bind(&name_write)
        .execute(&db.pool).await;

        if let Err(e) = res {
            log::error!("[Metadata] Failed to write Metron detail credits for issue #{} of {}: {:?}", issue_num, series_name, e);
        } else {
            enriched += 1;
        }
    }

    Ok((enriched, 0))
}

/// Maps Metron's series_type (e.g. "One-Shot", "Trade Paperback", "Ongoing Series") to the
/// Mylar booktype values used in series.json. Parity with providers/metron.ts mapSeriesType.
fn map_series_type(v: &serde_json::Value) -> Option<&'static str> {
    let name = v["name"].as_str().or_else(|| v.as_str()).unwrap_or("").to_lowercase();
    if name.is_empty() {
        return None;
    }
    if name.contains("one-shot") || name.contains("one shot") || name.contains("single issue") {
        return Some("OneShot");
    }
    if name.contains("trade paperback") || name.contains("omnibus") || name.contains("hard cover") || name.contains("hardcover") {
        return Some("TPB");
    }
    if name.contains("graphic novel") {
        return Some("GN");
    }
    // Ongoing, Limited, Annual, Digital Chapters, etc. are all standard print series
    Some("Print")
}

/// Downloads the cover to `<folder>/cover.<ext>` and returns the `/api/library/cover` URL,
/// falling back to an existing cover file or the prior cover. Parity with metadata-fetcher.ts.
async fn resolve_cover(client: &Client, image_url: Option<&str>, folder_path: &str, current_cover: Option<String>, has_custom_cover: bool, cover_source: &str) -> Option<String> {
    let mut fallback = image_url.map(|s| s.to_string()).or(current_cover);

    let mut local_cover_exists = false;
    if !folder_path.trim().is_empty() {
        let _ = std::fs::create_dir_all(folder_path);
        for pc in ["cover.jpg", "cover.jpeg", "cover.png", "cover.webp", "folder.jpg", "Cover.jpg", "Cover.png", "folder.png"] {
            let p = Path::new(folder_path).join(pc);
            if p.exists() {
                fallback = Some(format!("/api/library/cover?path={}", urlencoding::encode(&p.to_string_lossy())));
                local_cover_exists = true;
                break;
            }
        }
    }

    // A custom-uploaded cover is never overwritten. In 'archive' mode an existing local/extracted cover
    // also wins over the provider — keep it and skip the download.
    if has_custom_cover || (cover_source == "archive" && local_cover_exists) {
        return fallback;
    }

    if let Some(url) = image_url {
        if !folder_path.trim().is_empty() && Path::new(folder_path).exists() {
            match client.get(url).header("User-Agent", crate::metron_client::user_agent()).timeout(Duration::from_secs(15)).send().await {
                Ok(resp) => {
                    let content_type = resp.headers().get(reqwest::header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase();
                    match resp.bytes().await {
                        Ok(bytes) => {
                            if content_type.contains("text/html") || bytes.len() < 1000 {
                                log::warn!("[Metadata] Invalid cover payload (type: {}, size: {}); keeping fallback.", content_type, bytes.len());
                            } else {
                                let ext = if content_type.contains("image/png") { ".png" }
                                    else if content_type.contains("image/webp") { ".webp" }
                                    else { ".jpg" };
                                let cover_path = Path::new(folder_path).join(format!("cover{}", ext));
                                if std::fs::write(&cover_path, &bytes).is_ok() {
                                    return Some(format!("/api/library/cover?path={}", urlencoding::encode(&cover_path.to_string_lossy())));
                                }
                            }
                        }
                        Err(e) => log::warn!("[Metadata] Failed to read cover bytes: {}; keeping fallback.", e),
                    }
                }
                Err(e) => log::warn!("[Metadata] Failed to download cover: {}; keeping fallback.", e),
            }
        }
    }

    fallback
}

pub(crate) async fn mark_flag(db: &Db, key: &str) {
    mark_flag_on(&db.pool, key).await;
}

/// `mark_flag` for a caller that holds only the pool (Discover's fetch, the rate-limit helper).
pub(crate) async fn mark_flag_on(pool: &sqlx::AnyPool, key: &str) {
    let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis().to_string()).unwrap_or_default();
    let _ = sqlx::query(
        r#"INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#,
    )
    .bind(key)
    .bind(now_ms)
    .execute(pool)
    .await;
}

/// Per-issue credits and key appearances parsed from a provider issue payload (issue #179):
/// ComicVine's /issues/ list items (which return association fields when asked — zero extra API
/// calls) or Metron's /issue/{id}/ detail payload (opt-in, one call per issue).
#[derive(Default)]
pub(crate) struct CvIssueCredits {
    pub writers: Vec<String>,
    pub artists: Vec<String>,
    pub cover_artists: Vec<String>,
    pub colorists: Vec<String>,
    pub letterers: Vec<String>,
    pub characters: Vec<String>,
    pub teams: Vec<String>,
    pub locations: Vec<String>,
    /// Metron detail only — CV's list items don't carry story_arc_credits.
    pub story_arcs: Vec<String>,
    // #199 Call-3 Beta A: the last three credit roles gained per-issue columns.
    pub inkers: Vec<String>,
    pub editors: Vec<String>,
    pub translators: Vec<String>,
}

fn push_unique(vec: &mut Vec<String>, name: &str) {
    if !name.is_empty() && !vec.iter().any(|x| x == name) {
        vec.push(name.to_string());
    }
}

fn credit_names(item: &serde_json::Value, key: &str) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(arr) = item.get(key).and_then(|v| v.as_array()) {
        for e in arr {
            if let Some(n) = e.get("name").and_then(|v| v.as_str()) {
                push_unique(&mut out, n);
            }
        }
    }
    out
}

/// Provider name-array -> JSON array string for a genres-style column (issue #180):
/// [{"name": "Super-Hero"}, ...] -> Some("[\"Super-Hero\",...]"). Absent/empty/name-less entries
/// -> None, so a blank column stays NULL (never a literal '[]').
fn names_json(item: &serde_json::Value, key: &str) -> Option<String> {
    let names = credit_names(item, key);
    if names.is_empty() { None } else { serde_json::to_string(&names).ok() }
}

/// Role taxonomy is exact parity with Node's parseComicVineCredits (src/lib/utils.ts): one person
/// can land in several buckets ("penciler, inker" → artists; "writer" + "cover" → both), and names
/// dedup per bucket preserving first-seen order.
pub(crate) fn cv_issue_credits(item: &serde_json::Value) -> CvIssueCredits {
    let mut c = CvIssueCredits::default();
    if let Some(pc) = item.get("person_credits").and_then(|v| v.as_array()) {
        for p in pc {
            let role = p.get("role").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
            let name = p.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if role.contains("writer") || role.contains("script") || role.contains("plot") || role.contains("story") { push_unique(&mut c.writers, name); }
            // #199 Call-3 Beta A: inkers split out of the Penciller bucket (parity with Node's
            // parseComicVineCredits) — double-filing would double-credit them on the next embed.
            if role.contains("pencil") || role.contains("artist") || role.contains("illustrator") { push_unique(&mut c.artists, name); }
            if role.contains("ink") { push_unique(&mut c.inkers, name); }
            if role.contains("edit") { push_unique(&mut c.editors, name); }
            if role.contains("translat") { push_unique(&mut c.translators, name); }
            if role.contains("cover") { push_unique(&mut c.cover_artists, name); }
            if role.contains("color") { push_unique(&mut c.colorists, name); }
            if role.contains("letter") { push_unique(&mut c.letterers, name); }
        }
    }
    c.characters = credit_names(item, "character_credits");
    c.teams = credit_names(item, "team_credits");
    c.locations = credit_names(item, "location_credits");
    c
}

/// Per-issue credits parsed from a Metron ISSUE DETAIL payload (/issue/{id}/ — the issue_list
/// endpoint carries no credits at all). Role taxonomy is exact parity with Node's
/// MetronProvider.getIssueDetails: substring match on each role name, one creator can land in
/// several buckets, names dedup per bucket preserving first-seen order.
pub(crate) fn metron_issue_credits(item: &serde_json::Value) -> CvIssueCredits {
    let mut c = CvIssueCredits::default();
    if let Some(credits) = item.get("credits").and_then(|v| v.as_array()) {
        for cr in credits {
            let name = cr.get("creator")
                .map(|v| v.get("name").and_then(|n| n.as_str()).or_else(|| v.as_str()).unwrap_or(""))
                .unwrap_or("");
            let roles: Vec<String> = match cr.get("role") {
                Some(serde_json::Value::Array(arr)) => arr.iter()
                    .map(|r| r.get("name").and_then(|n| n.as_str()).or_else(|| r.as_str()).unwrap_or("").to_lowercase())
                    .collect(),
                Some(serde_json::Value::String(s)) => vec![s.to_lowercase()],
                _ => Vec::new(),
            };
            let has = |needle: &str| roles.iter().any(|r| r.contains(needle));
            if has("writer") { push_unique(&mut c.writers, name); }
            // #199 Call-3 Beta A: inker split (parity with Node's MetronProvider.getIssueDetails).
            if has("artist") || has("penciller") { push_unique(&mut c.artists, name); }
            if has("inker") { push_unique(&mut c.inkers, name); }
            if has("editor") { push_unique(&mut c.editors, name); }
            if has("translator") { push_unique(&mut c.translators, name); }
            if has("cover") { push_unique(&mut c.cover_artists, name); }
            if has("color") { push_unique(&mut c.colorists, name); }
            if has("letter") { push_unique(&mut c.letterers, name); }
        }
    }
    c.characters = credit_names(item, "characters");
    c.teams = credit_names(item, "teams");
    c.story_arcs = credit_names(item, "arcs");
    c
}

/// Which DB row a provider issue should land on (issue #194 (c1) pairing rewrite).
#[derive(Debug, PartialEq)]
pub(crate) enum PairTarget {
    /// Update this row. `heal_id` = the row's stored metadataId was absent or WRONG and must be
    /// (re)written — the caller then also drops DEEP_SYNCED (its deep data belonged to the old id)
    /// and resets provider-refreshable fields instead of merging with wrong-issue leftovers.
    Update { row_id: String, heal_id: bool, cross_series: bool },
    /// No consistent candidate — insert a fresh row.
    Insert,
    /// Every consistent candidate is already claimed by an earlier provider issue this pass
    /// (e.g. a duplicate issue number in the provider listing) — skip, first listing wins.
    Skip,
}

/// Number-anchored pairing (issue #194): within a series, the row's `number` is the identity
/// anchor and the stored provider id is a cache that must AGREE with it. Resolution order:
///   1. in-series row whose stored id matches AND whose number agrees  (already correct)
///   2. in-series row whose number agrees                              (heals a missing/wrong id)
///   3. cross-series row whose stored id matches AND number agrees     (legit adoption: e.g. a
///      request-created skeleton that predates this series)
///   4. Insert
///
/// An id-match with a DISAGREEING number is never honored — that row is mispaired and its own
/// number pairs it correctly later in the pass. This is what lets a crossed library (issue 1
/// wearing issue 4's id) self-heal on the next sync, order-independently. `claimed` guarantees
/// at most one write per row per pass.
pub(crate) fn resolve_pair_target(
    provider_id: &str,
    provider_num: &str,
    in_series: &[(String, String, Option<String>)], // (row id, number, stored metadataId)
    cross_series: Option<(&str, &str)>,             // (row id, number) for a global id match OUTSIDE the series
    claimed: &std::collections::HashSet<String>,
) -> PairTarget {
    // 1. Consistent in-series id match.
    if let Some((rid, _, _)) = in_series.iter().find(|(rid, num, mid)| {
        mid.as_deref() == Some(provider_id) && is_same_issue(num, provider_num) && !claimed.contains(rid)
    }) {
        return PairTarget::Update { row_id: rid.clone(), heal_id: false, cross_series: false };
    }
    // 2. Number match — the heal path. heal_id when the stored id differs (or is absent/unmatched).
    //    #275 (Ark-M): when rows share the number, an unlinked one (no id, or a scan's `unmatched_*`)
    //    goes first. A row holding another real id is a leftover of an earlier match; taking it
    //    gave the leftover's file this issue and left the run's own file unmatched.
    let by_number = || in_series.iter().filter(|(rid, num, _)| is_same_issue(num, provider_num) && !claimed.contains(rid));
    if let Some((rid, _, mid)) = by_number().find(|(_, _, mid)| !holds_provider_id(mid.as_deref())).or_else(|| by_number().next()) {
        let heal = mid.as_deref() != Some(provider_id);
        return PairTarget::Update { row_id: rid.clone(), heal_id: heal, cross_series: false };
    }
    // A number match existed but was claimed → duplicate provider number, first listing wins.
    if in_series.iter().any(|(_, num, _)| is_same_issue(num, provider_num)) {
        return PairTarget::Skip;
    }
    // 3. Cross-series adoption, only when id AND number agree.
    if let Some((rid, num)) = cross_series {
        if is_same_issue(num, provider_num) && !claimed.contains(rid) {
            return PairTarget::Update { row_id: rid.to_string(), heal_id: false, cross_series: true };
        }
    }
    PairTarget::Insert
}

/// A row's stored metadataId is a real provider issue id: not missing, not a scan's `unmatched_*`.
pub(crate) fn holds_provider_id(mid: Option<&str>) -> bool {
    mid.map(str::trim).is_some_and(|m| !m.is_empty() && !m.starts_with("unmatched_"))
}

/// #275: a provider listing is the whole volume only when the walk reached its end and holds at
/// least the issue count the provider reported. Anything less (the 20-page cap, a short page, an
/// empty answer) is no evidence that a row's id isn't in the volume.
pub(crate) fn listing_is_complete(listed: usize, reported_total: i64, walked_to_end: bool) -> bool {
    walked_to_end && reported_total > 0 && listed as i64 >= reported_total
}

/// #275 (Ark-M, CaptainEpix): after a COMPLETE listing of the series' own volume, a run row that
/// still holds a provider id the volume doesn't list is a leftover of an earlier match. Matched to
/// "Absolute Batman: Ark-M" first and fixed to "Absolute Batman (2024)", the Ark-M file kept Ark-M's
/// issue and title as a second #1 for good: the number-anchored pairing never reaches a row whose
/// number another row already took, and nothing else unlinks it. Its file stays; the row becomes an
/// unmatched placeholder again, as a scan leaves it (a fresh `unmatched_` id, the series' own source,
/// the provider's text, cover and credits cleared, its release date kept). Left alone: a locked row,
/// a row with no file (a WANTED placeholder), annuals and this series' attached lanes (run_rows
/// leaves those out). A row unlinked by mistake heals by number on the next sync, now that an
/// unlinked row is the first a number goes to. Twin: unlinkUnlistedRunRows (metadata-fetcher.ts).
pub(crate) async fn unlink_unlisted_run_rows(
    db: &Db,
    series_id: &str,
    series_name: &str,
    source: &str,
    listed: &std::collections::HashSet<String>,
) -> anyhow::Result<u64> {
    let rows = run_rows(
        db,
        series_id,
        r#"id, number, "metadataId", "metadataSource", "filePath", "coverUrl",
           CAST("hasCustomMetadata" AS INTEGER) AS "hasCustomMetadata", CAST("hasCustomCover" AS INTEGER) AS "hasCustomCover""#,
    )
    .await?;
    let mut unlinked = 0u64;
    for r in &rows {
        let mid: Option<String> = r.try_get("metadataId").unwrap_or(None);
        let row_source: Option<String> = r.try_get("metadataSource").unwrap_or(None);
        let has_file = r.try_get::<Option<String>, _>("filePath").unwrap_or(None).is_some_and(|p| !p.trim().is_empty());
        let locked = r.try_get::<i64, _>("hasCustomMetadata").map(|v| v != 0).unwrap_or(false);
        let Some(old_id) = mid.filter(|m| holds_provider_id(Some(m))) else { continue };
        if !has_file || locked || (row_source.as_deref() == Some(source) && listed.contains(old_id.trim())) {
            continue;
        }
        let custom_cover = r.try_get::<i64, _>("hasCustomCover").map(|v| v != 0).unwrap_or(false);
        let cover: Option<String> = if custom_cover { r.try_get("coverUrl").unwrap_or(None) } else { None };
        let row_id: String = r.get("id");
        let number: String = r.try_get("number").unwrap_or_default();
        sqlx::query(
            r#"UPDATE "Issue" SET "metadataId"=$1, "metadataSource"=$2, "matchState"='UNMATCHED', name=NULL, description=NULL,
                   "coverUrl"=$3, genres=NULL, writers=NULL, artists=NULL, "coverArtists"=NULL, colorists=NULL, letterers=NULL,
                   characters=NULL, teams=NULL, locations=NULL, "storyArcs"=NULL, inker=NULL, editor=NULL, translator=NULL
               WHERE id=$4"#,
        )
        .bind(format!("unmatched_{}", uuid::Uuid::new_v4()))
        .bind(source)
        .bind(cover)
        .bind(&row_id)
        .execute(&db.pool)
        .await?;
        unlinked += 1;
        log::warn!(
            "[Metadata] Unlinked issue #{} of {}: it still held {} issue {}, which this volume doesn't list (left from an earlier match). Its file stays, as an unmatched issue (#275).",
            number, series_name, row_source.as_deref().unwrap_or("?"), old_id
        );
    }
    Ok(unlinked)
}

/// ComicVine signals its velocity/burst block with HTTP 420 (not 429) -- a separate throttle from
/// the documented 200/hr quota that can trip even well under it. Treating only 429 as a rate limit
/// let a 420 fall through to a JSON-parse error at every one of these call sites, counted as a
/// plain per-request failure instead of the rate-limit halt it actually is, and kept hammering the
/// just-blocked API instead of backing off.
pub(crate) fn is_cv_rate_limited(status: reqwest::StatusCode) -> bool {
    status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.as_u16() == 420
}

/// ComicVine "concepts" mix real genres and useful non-genre concepts (Time Travel, Martial Arts)
/// with cover/variant tags ("Variant Cover: Action Figure", "Variant Theme: Civil War", "Homage
/// Covers", "Marvel 25th Anniversary Frame Covers") that have no business in <Genre>. Those
/// families are dropped; every other concept is kept. EXACT twin: src/lib/utils.ts isGenreNoise.
pub(crate) fn is_genre_noise(name: &str) -> bool {
    let n = name.trim().to_ascii_lowercase();
    n.starts_with("variant ") || n.ends_with(" cover") || n.ends_with(" covers")
}

/// A stored genres JSON array with the noise entries removed; None when nothing else is left. A
/// value that isn't a JSON string array, or holds no noise, comes back unchanged.
/// EXACT twin: src/lib/utils.ts stripGenreNoise.
pub(crate) fn strip_genre_noise_json(stored: Option<String>) -> Option<String> {
    let s = stored?;
    let Ok(list) = serde_json::from_str::<Vec<String>>(&s) else { return Some(s) };
    if !list.iter().any(|g| is_genre_noise(g)) {
        return Some(s);
    }
    let kept: Vec<String> = list.into_iter().filter(|g| !is_genre_noise(g)).collect();
    if kept.is_empty() { None } else { serde_json::to_string(&kept).ok() }
}

/// Match-state a sync upsert should write: an issue the view-time lazy enrichment already deep-
/// fetched keeps DEEP_SYNCED (so it is never redundantly re-fetched); everything else lands on
/// MATCHED as before (issue #179).
pub(crate) fn next_match_state(existing: Option<String>) -> &'static str {
    if existing.as_deref() == Some("DEEP_SYNCED") { "DEEP_SYNCED" } else { "MATCHED" }
}

/// ComicVine has no format field, so the Mylar-spec bookType (Print/OneShot/TPB/GN -- what the
/// admin UI's book-type filter queries) is a conservative guess from the volume itself: an
/// explicit format word in its title, or ComicVine's own count_of_issues == 1 claiming it's a
/// one-shot. NOT gated on end_year being set: checked every cached volume response from the
/// 2026-09 deep sync (4,764 of them) and end_year was null on all of them, so a prior version of
/// this guess that additionally required an "ended" signal from end_year could never produce
/// OneShot at all -- ComicVine simply doesn't populate that field for this library's volumes.
/// Review of #233: count_of_issues == 1 alone isn't enough either -- a series that just launched
/// has one issue because #2 hasn't been solicited yet, not because it's a one-shot, and since
/// bookType is fill-blank-only that guess is permanent. `current_year` gates it to a volume whose
/// start_year is at least two calendar years back: one year would pass a volume that launched in
/// December and syncs in January. Leaving it unset costs nothing, since every later sync re-checks
/// a blank.
pub(crate) fn guess_book_type_from_cv_volume(vol_data: &serde_json::Value, current_year: i32) -> Option<&'static str> {
    static RE_GN: OnceLock<Regex> = OnceLock::new();
    static RE_TPB: OnceLock<Regex> = OnceLock::new();
    let re_gn = RE_GN.get_or_init(|| Regex::new(r"(?i)graphic novel|\bOGN\b").unwrap());
    let re_tpb = RE_TPB.get_or_init(|| Regex::new(r"(?i)\bTPB\b|trade paperback|\bHC\b|hardcover").unwrap());
    let vol_name = vol_data["name"].as_str().unwrap_or("");
    if re_gn.is_match(vol_name) {
        Some("GN")
    } else if re_tpb.is_match(vol_name) {
        Some("TPB")
    } else if vol_data["count_of_issues"].as_i64() == Some(1) {
        let start_year = vol_data["start_year"].as_str().and_then(|s| s.trim().parse::<i32>().ok()).unwrap_or(0);
        if start_year > 0 && start_year <= current_year - 2 { Some("OneShot") } else { None }
    } else {
        None
    }
}
/// Column-write policy for provider credit syncs (issue #179): a locked (hasCustomMetadata) issue
/// keeps its value; an unlocked issue takes the provider's list only when the provider actually
/// supplied one. An empty fetch NEVER overwrites existing data — the literal-'[]' writes this
/// replaces destroyed ComicInfo.xml-derived credits on every re-sync.
pub(crate) fn merge_credit_json(existing: Option<String>, fetched: &[String], locked: bool, fill_only: bool) -> Option<String> {
    if locked || fetched.is_empty() {
        return existing;
    }
    // file_metadata_priority (discussion #177): provider data only FILLS blanks — a non-empty
    // existing value (ComicInfo/series.json-derived or manual) is never replaced.
    let existing_has_data = existing.as_deref().map(|e| !e.trim().is_empty() && e.trim() != "[]").unwrap_or(false);
    if fill_only && existing_has_data {
        return existing;
    }
    serde_json::to_string(fetched).ok().or(existing)
}

/// What a LIST sync writes into Issue.releaseDate (review of #232; both provider paths call it, so
/// the "has a file" half can't be dropped at one site alone). A locked row keeps its date; with
/// file_metadata_priority on, a row that HAS a file keeps its non-empty date (the cover date read
/// from its ComicInfo.xml) and the provider only fills a blank; a row with no file - a WANTED
/// placeholder - takes the provider's date, so a delayed issue keeps moving on the release
/// calendar. EXACT twin: src/lib/utils/synced-release-date.ts.
pub(crate) fn synced_release_date(existing: Option<String>, provider: Option<String>, locked: bool, file_priority: bool, has_file: bool) -> Option<String> {
    prefer_existing(existing, provider, locked, file_priority && has_file)
}

/// Narrative-field write policy: locked keeps existing; file_metadata_priority keeps a non-empty
/// existing value; otherwise the provider's value applies (exact legacy semantics when fill_only=false).
pub(crate) fn prefer_existing(existing: Option<String>, provider: Option<String>, locked: bool, fill_only: bool) -> Option<String> {
    if locked {
        return existing;
    }
    let has = existing.as_deref().map(|e| !e.trim().is_empty()).unwrap_or(false);
    if fill_only && has { existing } else { provider }
}

/// True for an "Issue 154" / "Issue #154" placeholder, any number — the matcher's insert
/// default and Metron's list fallback both produce these, and they carry no story information.
/// A "number-ish" char for generic-name detection: digits, dots, and the vulgar fractions the
/// number pipeline understands (issue #200 — "#½" is a real issue number).
fn numberish(c: char) -> bool {
    c.is_ascii_digit() || c == '.' || c == '½' || c == '¼' || c == '¾'
}

fn issue_placeholder(name: &str) -> bool {
    let rest = match name.get(..5) {
        Some(p) if p.eq_ignore_ascii_case("issue") => name[5..].trim_start(),
        _ => return false,
    };
    let digits = rest.strip_prefix('#').unwrap_or(rest).trim_start();
    !digits.is_empty() && digits.chars().all(numberish)
}

/// #199 round 3: true for names that carry no story information for this row — empty, an
/// "Issue N" placeholder, or a name that merely ENDS with this row's own "#154" (bare or the
/// list composite "X-Men (1991) #154"). A story suffix ("… #154: Lifedeath") is NOT generic.
/// EXACT twin: src/lib/utils/synced-name.ts syncedNameIsGeneric.
fn synced_name_is_generic(name: &str, number: &str) -> bool {
    let n = name.trim();
    if n.is_empty() {
        return true;
    }
    if issue_placeholder(n) {
        return true;
    }
    if let Some(idx) = n.rfind('#') {
        let tail = n[idx + 1..].trim();
        if !tail.is_empty() && tail.chars().all(numberish) && is_same_issue(tail, number) {
            return true;
        }
    }
    false
}

/// #199 round 3: what a LIST sync writes into Issue.name. The Issue.name column holds the raw
/// STORY TITLE (ComicVine's list supplies exactly that), but Metron's issue_list has no story
/// titles — its names are composites, which may fill blanks or replace another generic but
/// must never clobber a real title the detail pass (or a ComicInfo read) already landed.
/// An empty provider name never blanks an existing one (never-wipe, issue #179).
/// EXACT twin: src/lib/utils/synced-name.ts resolveSyncedName.
pub(crate) fn resolve_synced_name(
    existing: Option<String>,
    incoming: Option<String>,
    number: &str,
    locked: bool,
    fill_only: bool,
) -> Option<String> {
    if locked {
        return existing;
    }
    let ex_has = existing.as_deref().map(|e| !e.trim().is_empty()).unwrap_or(false);
    if fill_only && ex_has {
        return existing;
    }
    let inc = match incoming.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s.to_string(),
        None => return existing,
    };
    if ex_has
        && synced_name_is_generic(&inc, number)
        && !synced_name_is_generic(existing.as_deref().unwrap_or(""), number)
    {
        return existing;
    }
    Some(inc)
}

/// #199 round 3: what the Metron DETAIL pass writes into Issue.name — None means "leave the
/// column alone" (bound through COALESCE). The detail payload is the issue's own id-verified
/// record, so its story title beats a list composite or placeholder; only file priority
/// protecting a REAL existing title (not a placeholder it should be rescuing) stops the write.
/// Locked rows never reach the detail pass. EXACT twin: synced-name.ts detailNameWrite.
fn detail_name_write(
    existing: Option<&str>,
    story_title: Option<String>,
    number: &str,
    fill_only: bool,
) -> Option<String> {
    let story = story_title.as_deref().map(str::trim).filter(|s| !s.is_empty())?.to_string();
    let ex_has = existing.map(|e| !e.trim().is_empty()).unwrap_or(false);
    if fill_only && ex_has && !synced_name_is_generic(existing.unwrap_or(""), number) {
        return None;
    }
    Some(story)
}

/// Story title from a Metron /issue/{id}/ detail payload: `title`, else the first entry of the
/// `name` array (Metron's story-name list), else a plain-string `name`. Placeholders
/// ("Issue 154") and empties yield None. Parity: MetronProvider.getIssueDetails storyTitle.
fn metron_detail_story_title(data: &serde_json::Value) -> Option<String> {
    data["title"]
        .as_str()
        .or_else(|| data["name"].as_array().and_then(|a| a.first()).and_then(|v| v.as_str()))
        .or_else(|| data["name"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !issue_placeholder(s))
        .map(str::to_string)
}

fn cv_is_ended(v: &serde_json::Value) -> bool {
    match v {
        serde_json::Value::Null => false,
        serde_json::Value::String(s) => !s.is_empty(),
        serde_json::Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        _ => false,
    }
}

pub(crate) fn json_num_string(v: &serde_json::Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        return if s.is_empty() { None } else { Some(s.to_string()) };
    }
    if let Some(i) = v.as_i64() {
        return Some(i.to_string());
    }
    if let Some(f) = v.as_f64() {
        return Some(f.to_string());
    }
    None
}

/// Parses YYYY / YYYY-MM / YYYY-MM-DD into epoch milliseconds (UTC midnight).
pub(crate) fn parse_date_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let full = match s.len() {
        4 => format!("{}-01-01", s),
        7 => format!("{}-01", s),
        _ => s.to_string(),
    };
    chrono::NaiveDate::parse_from_str(&full, "%Y-%m-%d")
        .ok()
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .map(|dt| dt.and_utc().timestamp_millis())
}

/// Leading-zero / decimal / suffix-aware issue comparison (parity with isSameIssue in the Node code).
/// Captures an optional leading negative sign natively: "-1" and "1" are NOT the same issue.
/// Issue #200: ComicVine numbers half-issues with Unicode vulgar fractions ("½"), invisible to
/// every digit-based rule. Rewrite them as decimals — merged with a glued preceding integer, so
/// "1½" reads 1.5 — before any parse or comparison. Parity twin: issue-parser.ts
/// normalizeFractionNumbers. Conservative set: the three fractions comic numbering actually uses.
pub(crate) fn normalize_fraction_numbers(s: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(\d+)?([½¼¾])").unwrap());
    re.replace_all(s, |c: &regex::Captures| {
        let int = c.get(1).map(|m| m.as_str()).unwrap_or("0");
        let frac = match c.get(2).map(|m| m.as_str()) {
            Some("½") => ".5",
            Some("¼") => ".25",
            Some("¾") => ".75",
            _ => "",
        };
        format!("{int}{frac}")
    }).into_owned()
}

pub(crate) fn is_same_issue(a: &str, b: &str) -> bool {
    fn parse_issue(s: &str) -> (f64, String) {
        static RE: OnceLock<Regex> = OnceLock::new();
        let re = RE.get_or_init(|| Regex::new(r"^(-?)0*(\d*(?:\.\d+)?)(.*)$").unwrap());
        let t = s.trim();
        match re.captures(t) {
            Some(c) => {
                let sign = c.get(1).map(|m| m.as_str()).unwrap_or("");
                let num_str = c.get(2).map(|m| m.as_str()).unwrap_or("");
                let num = if num_str.is_empty() {
                    0.0
                } else {
                    format!("{sign}{num_str}").parse::<f64>().unwrap_or(0.0)
                };
                let suffix = c.get(3).map(|m| m.as_str()).unwrap_or("").to_uppercase().trim().to_string();
                (num, suffix)
            }
            None => (0.0, t.to_uppercase()),
        }
    }
    let (n1, s1) = parse_issue(&normalize_fraction_numbers(a));
    let (n2, s2) = parse_issue(&normalize_fraction_numbers(b));
    n1 == n2 && s1 == s2
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cv_velocity_block_420_counts_as_rate_limited() {
        assert!(is_cv_rate_limited(reqwest::StatusCode::from_u16(420).unwrap()));
        assert!(is_cv_rate_limited(reqwest::StatusCode::TOO_MANY_REQUESTS));
        assert!(!is_cv_rate_limited(reqwest::StatusCode::OK));
    }

    #[test]
    fn genre_noise_is_the_cover_and_variant_families_only() {
        assert!(is_genre_noise("Variant Cover: Action Figure"));
        assert!(is_genre_noise("Variant Theme: Civil War"));
        assert!(is_genre_noise("Variant Exclusive: Marvel Unlimited"));
        assert!(is_genre_noise(" variant artist: x "));
        assert!(is_genre_noise("Homage Cover"));
        assert!(is_genre_noise("Homage Covers"));
        assert!(is_genre_noise("Marvel 25th Anniversary Frame Covers"));
        // Real genres and useful non-genre concepts stay.
        for keep in ["Superhero", "Science Fiction", "Time Travel", "Alternate Reality", "Martial Arts", "Variants", "Undercover", ""] {
            assert!(!is_genre_noise(keep), "{keep}");
        }
    }

    #[test]
    fn strip_genre_noise_json_cleans_stored_lists() {
        assert_eq!(
            strip_genre_noise_json(Some(r#"["Superhero","Variant Cover: Photo","Time Travel","Homage Covers"]"#.to_string())),
            Some(r#"["Superhero","Time Travel"]"#.to_string())
        );
        // All noise: nothing real left, so it reads as blank and the fill takes the filtered list.
        assert_eq!(strip_genre_noise_json(Some(r#"["Variant Theme: Civil War"]"#.to_string())), None);
        // No noise, or not a JSON list: untouched, byte for byte.
        assert_eq!(strip_genre_noise_json(Some(r#"["Horror", "Crime"]"#.to_string())), Some(r#"["Horror", "Crime"]"#.to_string()));
        assert_eq!(strip_genre_noise_json(Some("Horror, Crime".to_string())), Some("Horror, Crime".to_string()));
        assert_eq!(strip_genre_noise_json(None), None);
    }

    // ==== Issue #194: two concurrent syncs of the same series interleave non-idempotent issue
    // upserts and can cross-pair rows — the in-flight claim makes the later trigger skip. ====

    #[test]
    fn sync_claim_blocks_second_acquire_until_dropped() {
        let claim = SyncClaim::acquire_or_queue("claim-test-194", None);
        assert!(claim.is_some());
        // A second trigger while the first is in flight is refused…
        assert!(SyncClaim::acquire_or_queue("claim-test-194", None).is_none());
        // …an unrelated series is unaffected…
        assert!(SyncClaim::acquire_or_queue("claim-test-other", None).is_some());
        // …and dropping the claim frees the series for the next legitimate sync.
        drop(claim);
        assert!(SyncClaim::acquire_or_queue("claim-test-194", None).is_some());
    }

    // ==== Issue #275: a refused trigger isn't always redundant - after a re-match it carries the
    // new volume. A targeted trigger queues one re-run for the claim holder instead of being dropped. ====

    const TARGETED: SyncOptions = SyncOptions { full_fetch: true, fetch_credits: false, write_comicinfo: None };

    #[test]
    fn a_trigger_during_a_sync_gives_exactly_one_rerun() {
        let mut claim = SyncClaim::acquire_or_queue("claim-test-275-one", None).expect("first trigger claims");
        assert!(!claim.rerun_pending());
        let fix_match = SyncOptions { write_comicinfo: Some(false), ..TARGETED };
        assert!(SyncClaim::acquire_or_queue("claim-test-275-one", Some(fix_match)).is_none(), "still never two at once (#194)");
        assert!(claim.rerun_pending());
        assert_eq!(claim.next_rerun(), Some(fix_match), "the queued re-run, with that trigger's options");
        // The re-run runs under the same claim: a trigger now still queues rather than starting a second sync.
        assert!(SyncClaim::acquire_or_queue("claim-test-275-one", None).is_none());
        assert_eq!(claim.next_rerun(), None, "nothing more was queued: the pass ends and the claim is released");
        assert_eq!(claim.next_rerun(), None, "and stays released");
        let next = SyncClaim::acquire_or_queue("claim-test-275-one", Some(TARGETED));
        assert!(next.is_some(), "a trigger after the last pass claims the series itself");
        drop(claim);
        assert!(SyncClaim::acquire_or_queue("claim-test-275-one", None).is_none(), "the old claim's drop leaves the new one alone");
    }

    #[test]
    fn several_triggers_during_a_sync_still_give_one_rerun() {
        let mut claim = SyncClaim::acquire_or_queue("claim-test-275-many", None).expect("claims");
        for _ in 0..3 {
            assert!(SyncClaim::acquire_or_queue("claim-test-275-many", Some(TARGETED)).is_none());
        }
        assert_eq!(claim.next_rerun(), Some(TARGETED));
        assert_eq!(claim.next_rerun(), None);
    }

    #[test]
    fn a_sweep_trigger_skips_without_queueing_a_rerun() {
        let mut claim = SyncClaim::acquire_or_queue("claim-test-275-sweep", None).expect("claims");
        assert!(SyncClaim::acquire_or_queue("claim-test-275-sweep", None).is_none());
        assert!(!claim.rerun_pending());
        assert_eq!(claim.next_rerun(), None);
    }

    #[test]
    fn queued_reruns_merge_their_options() {
        let credits = SyncOptions { fetch_credits: true, write_comicinfo: Some(true), ..TARGETED };
        let write_off = SyncOptions { write_comicinfo: Some(false), ..TARGETED };
        let no_choice = SyncOptions { full_fetch: false, write_comicinfo: None, ..TARGETED };
        // Credits or a full fetch if any trigger asked; the newest write-to-file choice wins...
        let merged = merge_rerun(Some(credits), write_off);
        assert_eq!(merged, SyncOptions { full_fetch: true, fetch_credits: true, write_comicinfo: Some(false) });
        // ...and a later trigger with no choice of its own doesn't erase it.
        assert_eq!(merge_rerun(Some(merged), no_choice), merged);
        assert_eq!(merge_rerun(None, no_choice), no_choice, "the first queued trigger is taken as is");

        // The same through the claim.
        let mut claim = SyncClaim::acquire_or_queue("claim-test-275-merge", None).expect("claims");
        for trigger in [credits, write_off, no_choice] {
            assert!(SyncClaim::acquire_or_queue("claim-test-275-merge", Some(trigger)).is_none());
        }
        assert_eq!(claim.next_rerun(), Some(merged));
    }

    #[test]
    fn a_rate_limit_halt_hands_back_the_queued_rerun_and_releases() {
        let claim = SyncClaim::acquire_or_queue("claim-test-275-halt", None).expect("claims");
        assert!(SyncClaim::acquire_or_queue("claim-test-275-halt", Some(TARGETED)).is_none());
        assert_eq!(claim.release_with_queued(), Some(TARGETED));
        assert!(SyncClaim::acquire_or_queue("claim-test-275-halt", None).is_some(), "released");
    }

    #[test]
    fn a_halt_during_a_rerun_keeps_that_reruns_options() {
        let write_off = SyncOptions { write_comicinfo: Some(false), ..TARGETED };
        let credits = SyncOptions { fetch_credits: true, ..TARGETED };
        // The halted pass was the batch's own: only a queued re-run is rescheduled on its own.
        assert_eq!(rerun_after_halt(TARGETED, false, None), None);
        assert_eq!(rerun_after_halt(TARGETED, false, Some(write_off)), Some(write_off));
        // The halted pass was a re-run: its options survive, merged with anything queued since.
        assert_eq!(rerun_after_halt(write_off, true, None), Some(write_off));
        assert_eq!(rerun_after_halt(write_off, true, Some(credits)), Some(SyncOptions { fetch_credits: true, write_comicinfo: Some(false), ..TARGETED }));
    }

    // ==== Library-aware recommendations (Beta A): volume-level credits. The parser rules are the
    // EXACT twin of __tests__/lib/utils/volume-credits.test.ts — keep the two in step. ====

    #[test]
    fn parse_volume_credits_reads_people_and_characters_with_string_counts() {
        let vol = serde_json::json!({
            "name": "X-Men",
            "people": [{"id": 41609, "name": "Tom Brevoort", "count": "36"}, {"id": 1, "name": "Jed MacKay", "count": 36}],
            "characters": [{"id": 1462, "name": "Beast", "count": "32"}]
        });
        let rows = parse_volume_credits(&vol).expect("both keys present");
        assert_eq!(rows, vec![
            VolumeCredit { kind: "PERSON", provider_id: "41609".into(), name: "Tom Brevoort".into(), count: 36 },
            VolumeCredit { kind: "PERSON", provider_id: "1".into(), name: "Jed MacKay".into(), count: 36 },
            VolumeCredit { kind: "CHARACTER", provider_id: "1462".into(), name: "Beast".into(), count: 32 },
        ]);
    }

    #[test]
    fn parse_volume_credits_is_none_without_either_key_and_empty_for_null_lists() {
        // Neither key: an older cached payload — the caller must leave existing rows alone.
        assert!(parse_volume_credits(&serde_json::json!({"name": "Batman", "concepts": []})).is_none());
        assert!(parse_volume_credits(&serde_json::Value::Null).is_none());
        assert!(parse_volume_credits(&serde_json::json!([])).is_none());
        // Present-but-null is empty for that kind (ComicVine sends null for an empty list).
        let rows = parse_volume_credits(&serde_json::json!({"people": null, "characters": [{"id": 7, "name": "Robin", "count": "2"}]})).unwrap();
        assert_eq!(rows, vec![VolumeCredit { kind: "CHARACTER", provider_id: "7".into(), name: "Robin".into(), count: 2 }]);
        assert_eq!(parse_volume_credits(&serde_json::json!({"people": null, "characters": null})).unwrap(), Vec::<VolumeCredit>::new());
    }

    #[test]
    fn parse_volume_credits_skips_bad_entries_and_keeps_the_first_duplicate() {
        let vol = serde_json::json!({
            "people": [
                {"id": "abc", "name": "No Id"},
                {"id": 5, "name": "   "},
                {"id": 5, "name": "Twice", "count": "lots"},
                {"id": "5", "name": "Twice Again", "count": 9},
                {"id": 6, "name": "Negative", "count": -3}
            ]
        });
        let rows = parse_volume_credits(&vol).unwrap();
        assert_eq!(rows, vec![
            VolumeCredit { kind: "PERSON", provider_id: "5".into(), name: "Twice".into(), count: 0 },
            VolumeCredit { kind: "PERSON", provider_id: "6".into(), name: "Negative".into(), count: 0 },
        ]);
    }

    #[tokio::test]
    async fn persist_series_credits_replaces_the_set_and_stamps_the_series() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(sqlx::any::install_default_drivers);
        let pool = sqlx::any::AnyPoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:").await.unwrap();
        let db = Db { pool, dialect: crate::db::Dialect::Sqlite };
        sqlx::query(r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, "creditsSyncedAt" INTEGER)"#).execute(&db.pool).await.unwrap();
        sqlx::query(
            r#"CREATE TABLE "SeriesCredit" (id TEXT PRIMARY KEY, "seriesId" TEXT, source TEXT, kind TEXT, "providerId" TEXT, name TEXT, count INTEGER, "updatedAt" INTEGER)"#,
        ).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Series" (id) VALUES ('s1')"#).execute(&db.pool).await.unwrap();
        // A row from another provider must survive a ComicVine rewrite.
        sqlx::query(r#"INSERT INTO "SeriesCredit" (id, "seriesId", source, kind, "providerId", name, count, "updatedAt") VALUES ('m1', 's1', 'METRON', 'PERSON', '9', 'Someone', 1, 0)"#)
            .execute(&db.pool).await.unwrap();

        persist_series_credits(&db, "s1", "COMICVINE", &[
            VolumeCredit { kind: "PERSON", provider_id: "41609".into(), name: "Tom Brevoort".into(), count: 36 },
            VolumeCredit { kind: "CHARACTER", provider_id: "1462".into(), name: "Beast".into(), count: 32 },
        ]).await;
        let first: Vec<(String, String, i64)> = sqlx::query_as(r#"SELECT kind, name, count FROM "SeriesCredit" WHERE "seriesId"='s1' AND source='COMICVINE' ORDER BY kind"#)
            .fetch_all(&db.pool).await.unwrap();
        assert_eq!(first, vec![("CHARACTER".into(), "Beast".into(), 32), ("PERSON".into(), "Tom Brevoort".into(), 36)]);
        let stamped: Option<i64> = sqlx::query_scalar(r#"SELECT "creditsSyncedAt" FROM "Series" WHERE id='s1'"#).fetch_one(&db.pool).await.unwrap();
        assert!(stamped.is_some_and(|ms| ms > 0), "creditsSyncedAt must be stamped: {stamped:?}");

        // A second sync REPLACES the set (Beast is gone, a new person appears) — no accumulation.
        persist_series_credits(&db, "s1", "COMICVINE", &[
            VolumeCredit { kind: "PERSON", provider_id: "1".into(), name: "Jed MacKay".into(), count: 12 },
        ]).await;
        let second: Vec<(String, String)> = sqlx::query_as(r#"SELECT source, name FROM "SeriesCredit" WHERE "seriesId"='s1' ORDER BY source"#)
            .fetch_all(&db.pool).await.unwrap();
        assert_eq!(second, vec![("COMICVINE".into(), "Jed MacKay".into()), ("METRON".into(), "Someone".into())]);
    }

    #[tokio::test]
    async fn credits_backfill_picks_unstamped_comicvine_series_oldest_first_within_the_cap() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(sqlx::any::install_default_drivers);
        let pool = sqlx::any::AnyPoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, name TEXT, "metadataId" TEXT, "metadataSource" TEXT, "creditsSyncedAt" INTEGER, "updatedAt" INTEGER)"#)
            .execute(&pool).await.unwrap();
        for (id, mid, src, stamped, updated) in [
            ("old", Some("100"), "COMICVINE", None::<i64>, 10),      // never asked, oldest → first
            ("new", Some("101"), "COMICVINE", None, 30),             // never asked → second
            ("done", Some("102"), "COMICVINE", Some(5), 5),          // already stamped → out
            ("metron", Some("7"), "METRON", None, 1),                // other provider → out
            ("scan", Some("unmatched_abc"), "COMICVINE", None, 2),   // scanner placeholder → out
            ("none", None, "COMICVINE", None, 3),                    // no id at all → out
            ("third", Some("103"), "COMICVINE", None, 40),           // beyond the cap of 2
        ] {
            sqlx::query(r#"INSERT INTO "Series" (id, name, "metadataId", "metadataSource", "creditsSyncedAt", "updatedAt") VALUES ($1, $1, $2, $3, $4, $5)"#)
                .bind(id).bind(mid).bind(src).bind(stamped).bind(updated).execute(&pool).await.unwrap();
        }
        let picked: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(credits_backfill_candidates_sql(2))).fetch_all(&pool).await.unwrap();
        assert_eq!(picked, vec!["old".to_string(), "new".to_string()]);
        let all: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(credits_backfill_candidates_sql(50))).fetch_all(&pool).await.unwrap();
        assert_eq!(all, vec!["old".to_string(), "new".to_string(), "third".to_string()]);
    }

    // ==== Discussion #182: the scheduled sync must skip series whose FILES already supplied
    // everything (description + every owned issue DEEP_SYNCED) — zero recurring API cost for a
    // fully-tagged library. Exercised against a real in-memory pool because the predicate is
    // correlated-subquery SQL, not Rust logic.

    #[tokio::test]
    async fn file_complete_predicate_excludes_only_fully_tagged_series() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(sqlx::any::install_default_drivers);
        let pool = sqlx::any::AnyPoolOptions::new()
            .max_connections(1) // each :memory: connection is its own DB — keep exactly one
            .connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, description TEXT, "metadataId" TEXT)"#)
            .execute(&pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "filePath" TEXT, "matchState" TEXT)"#)
            .execute(&pool).await.unwrap();

        // s1: file-complete (description + every OWNED issue DEEP_SYNCED)     → skipped.
        // s2: an owned issue still only MATCHED                               → keeps syncing.
        // s3: description but zero owned issues (WANTED skeletons only)       → keeps syncing.
        // s4: issues complete but NO description                              → keeps syncing.
        for (id, desc) in [("s1", Some("d")), ("s2", Some("d")), ("s3", Some("d")), ("s4", None::<&str>)] {
            sqlx::query(r#"INSERT INTO "Series" (id, description, "metadataId") VALUES ($1, $2, '123')"#)
                .bind(id).bind(desc).execute(&pool).await.unwrap();
        }
        for (id, sid, fp, ms) in [
            ("i1", "s1", Some("/a.cbz"), "DEEP_SYNCED"),
            ("i2", "s1", Some("/b.cbz"), "DEEP_SYNCED"),
            ("i3", "s2", Some("/c.cbz"), "MATCHED"),
            ("i4", "s3", None::<&str>, "MATCHED"),
            ("i5", "s4", Some("/d.cbz"), "DEEP_SYNCED"),
        ] {
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "filePath", "matchState") VALUES ($1, $2, $3, $4)"#)
                .bind(id).bind(sid).bind(fp).bind(ms).execute(&pool).await.unwrap();
        }

        let sql = format!(
            r#"SELECT id FROM "Series" WHERE "metadataId" IS NOT NULL AND NOT {} ORDER BY id"#,
            file_complete_predicate()
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql.as_str())).fetch_all(&pool).await.unwrap();
        let ids: Vec<String> = rows.iter().map(|r| r.get::<String, _>("id")).collect();
        assert_eq!(ids, vec!["s2", "s3", "s4"], "only s1 is file-complete");
    }

    // ==== 2026-07-26 (worklist item 10 follow-up): the Ended-complete skip must not hide series
    // whose rows were born from files and never provider-paired — this predicate is the gate.
    // SQL-level test (same rationale as the file_complete test above): LIKE-escape correctness
    // is dialect behavior, not Rust logic.

    #[tokio::test]
    async fn unenriched_predicate_counts_only_unpaired_rows() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(sqlx::any::install_default_drivers);
        let pool = sqlx::any::AnyPoolOptions::new()
            .max_connections(1) // each :memory: connection is its own DB — keep exactly one
            .connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataId" TEXT)"#)
            .execute(&pool).await.unwrap();

        for (id, sid, mid) in [
            ("i1", "s1", Some("4000-123")),        // provider-paired → not counted
            ("i2", "s1", Some("unmatched_abc")),   // scanner-born → counted
            ("i3", "s1", None::<&str>),            // never linked at all → counted
            ("i4", "s1", Some("unmatchedZ99")),    // no literal underscore → must NOT match the escaped pattern
            ("i5", "s2", Some("unmatched_other")), // other series → excluded by the caller's seriesId filter
        ] {
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "metadataId") VALUES ($1, $2, $3)"#)
                .bind(id).bind(sid).bind(mid).execute(&pool).await.unwrap();
        }

        let sql = format!(
            r#"SELECT COUNT(*) FROM "Issue" WHERE "seriesId" = $1 AND {}"#,
            unenriched_issue_predicate()
        );
        let n: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str())).bind("s1").fetch_one(&pool).await.unwrap();
        assert_eq!(n, 2, "exactly the scanner-born and NULL rows count as unenriched");
    }

    // ==== Rate-limit halt retry plan: the series that hit the limit plus everything after it in
    // the batch re-queue, capped at MAX_RATE_LIMIT_RETRIES attempts.

    #[test]
    fn plan_rate_limit_retry_returns_tail_from_halted_series() {
        let ids: Vec<String> = ["a", "b", "c", "d"].iter().map(|s| s.to_string()).collect();
        assert_eq!(plan_rate_limit_retry(&ids, 2, 0), Some(vec!["c".to_string(), "d".to_string()]));
        assert_eq!(plan_rate_limit_retry(&ids, 0, 1), Some(ids.clone()));
        assert_eq!(plan_rate_limit_retry(&ids, 3, 0), Some(vec!["d".to_string()]));
    }

    #[test]
    fn plan_rate_limit_retry_gives_up_at_cap_and_out_of_range() {
        let ids: Vec<String> = ["a", "b"].iter().map(|s| s.to_string()).collect();
        assert_eq!(plan_rate_limit_retry(&ids, 0, MAX_RATE_LIMIT_RETRIES), None);
        assert_eq!(plan_rate_limit_retry(&ids, 5, 0), None);
        assert_eq!(plan_rate_limit_retry(&[], 0, 0), None);
    }

    #[test]
    fn is_same_issue_handles_zeros_decimals_suffixes() {
        assert!(is_same_issue("001", "1"));
        assert!(is_same_issue("1", "1"));
        assert!(is_same_issue("1.5", "01.5"));
        assert!(is_same_issue("1A", "1a"));
        assert!(!is_same_issue("1", "2"));
        assert!(!is_same_issue("1", "1A"));
        assert!(!is_same_issue("1.5", "1"));
    }

    #[test]
    fn is_same_issue_handles_negatives() {
        // Mirrors Node __tests__/lib/utils/issue-parser.test.ts
        assert!(is_same_issue("-1", "-001"));
        assert!(is_same_issue("-2.5", "-2.50"));
        assert!(!is_same_issue("-1", "1"));
        assert!(is_same_issue("-1A", "-001a"));
    }

    #[test]
    fn is_same_issue_handles_vulgar_fractions() {
        // Issue #200: CV numbers half-issues "½" (X-Men (1991) "Thrall"); files say "0.5".
        // Mirrors the Node #200 block in issue-parser.test.ts.
        assert!(is_same_issue("½", "0.5"));
        assert!(is_same_issue("½", ".5"));
        assert!(is_same_issue("½", "½"));
        assert!(is_same_issue("1½", "1.5"));
        assert!(is_same_issue("¼", "0.25"));
        assert!(!is_same_issue("½", "1"));
        assert!(!is_same_issue("½", "0.25"));
    }

    #[test]
    fn normalize_fraction_numbers_rewrites_decimals() {
        assert_eq!(normalize_fraction_numbers("½"), "0.5");
        assert_eq!(normalize_fraction_numbers("1½"), "1.5"); // Wizard #1½ is a real comic
        assert_eq!(normalize_fraction_numbers("¾"), "0.75");
        assert_eq!(normalize_fraction_numbers("X-Men #½ (1998)"), "X-Men #0.5 (1998)");
        assert_eq!(normalize_fraction_numbers("no fractions 12.5"), "no fractions 12.5");
    }

    // ==== Issue #194 (c1): number-anchored pairing resolver ====

    fn snap(rows: &[(&str, &str, Option<&str>)]) -> Vec<(String, String, Option<String>)> {
        rows.iter().map(|(a, b, c)| (a.to_string(), b.to_string(), c.map(|s| s.to_string()))).collect()
    }

    #[test]
    fn pairing_heals_crossed_ids_in_both_orders() {
        // The field case: row "1" wears issue 4's id (821401); row "4" has none.
        let rows = snap(&[("r1", "1", Some("821401")), ("r4", "4", None)]);
        let none: std::collections::HashSet<String> = Default::default();

        // cv#1 (819000) pairs to r1 by NUMBER, healing the wrong id…
        assert_eq!(
            resolve_pair_target("819000", "1", &rows, None, &none),
            PairTarget::Update { row_id: "r1".into(), heal_id: true, cross_series: false }
        );
        // …and cv#4 (821401) must NOT honor r1's wrong id — r4 wins by number.
        assert_eq!(
            resolve_pair_target("821401", "4", &rows, None, &none),
            PairTarget::Update { row_id: "r4".into(), heal_id: true, cross_series: false }
        );
        // Order independence: with r1 already claimed by cv#1, cv#4 still lands on r4.
        let mut claimed = std::collections::HashSet::new();
        claimed.insert("r1".to_string());
        assert_eq!(
            resolve_pair_target("821401", "4", &rows, None, &claimed),
            PairTarget::Update { row_id: "r4".into(), heal_id: true, cross_series: false }
        );
    }

    #[test]
    fn pairing_prefers_consistent_id_and_pads_are_equal() {
        let rows = snap(&[("r1", "1", Some("819000"))]);
        assert_eq!(
            resolve_pair_target("819000", "001", &rows, None, &Default::default()),
            PairTarget::Update { row_id: "r1".into(), heal_id: false, cross_series: false }
        );
    }

    #[test]
    fn pairing_unlinked_row_heals_by_number() {
        let rows = snap(&[("r2", "2", None)]);
        assert_eq!(
            resolve_pair_target("555", "2", &rows, None, &Default::default()),
            PairTarget::Update { row_id: "r2".into(), heal_id: true, cross_series: false }
        );
    }

    #[test]
    fn pairing_duplicate_provider_number_skips_after_claim() {
        let rows = snap(&[("r1", "1", None)]);
        let mut claimed = std::collections::HashSet::new();
        claimed.insert("r1".to_string());
        assert_eq!(resolve_pair_target("900", "1", &rows, None, &claimed), PairTarget::Skip);
    }

    #[test]
    fn pairing_cross_series_requires_number_agreement() {
        let rows = snap(&[]);
        // id AND number agree → legit adoption (request skeleton predating the series).
        assert_eq!(
            resolve_pair_target("819000", "1", &rows, Some(("other", "1")), &Default::default()),
            PairTarget::Update { row_id: "other".into(), heal_id: false, cross_series: true }
        );
        // Disagreeing number → that row is mispaired garbage, never stolen: insert fresh.
        assert_eq!(
            resolve_pair_target("819000", "1", &rows, Some(("other", "4")), &Default::default()),
            PairTarget::Insert
        );
    }

    // #275 (Ark-M, CaptainEpix): a folder first matched to "Absolute Batman: Ark-M", then fixed to
    // "Absolute Batman (2024)". Two rows are #1: the Ark-M file, still holding Ark-M's issue, and the
    // run's own 001, still a scan placeholder. The run's #1 goes to the placeholder, in either order.
    #[test]
    fn pairing_gives_a_shared_number_to_the_unlinked_row_first() {
        let none: std::collections::HashSet<String> = Default::default();
        for rows in [
            snap(&[("arkm", "1", Some("1151955")), ("run1", "001", Some("unmatched_ab12"))]),
            snap(&[("run1", "001", Some("unmatched_ab12")), ("arkm", "1", Some("1151955"))]),
        ] {
            assert_eq!(
                resolve_pair_target("900001", "1", &rows, None, &none),
                PairTarget::Update { row_id: "run1".into(), heal_id: true, cross_series: false },
                "{rows:?}"
            );
        }
        // A row with no id at all counts as unlinked too.
        let rows = snap(&[("arkm", "1", Some("1151955")), ("bare", "1", None)]);
        assert_eq!(
            resolve_pair_target("900001", "1", &rows, None, &none),
            PairTarget::Update { row_id: "bare".into(), heal_id: true, cross_series: false }
        );
        // With the placeholder already claimed, the leftover is still the number's row (one write per
        // row; the unlink after the listing decides about it).
        let mut claimed = std::collections::HashSet::new();
        claimed.insert("run1".to_string());
        let rows = snap(&[("arkm", "1", Some("1151955")), ("run1", "1", Some("unmatched_ab12"))]);
        assert_eq!(
            resolve_pair_target("900002", "1", &rows, None, &claimed),
            PairTarget::Update { row_id: "arkm".into(), heal_id: true, cross_series: false }
        );
        // The row already holding THIS id still wins outright (step 1).
        let rows = snap(&[("bare", "1", None), ("run1", "1", Some("900001"))]);
        assert_eq!(
            resolve_pair_target("900001", "1", &rows, None, &none),
            PairTarget::Update { row_id: "run1".into(), heal_id: false, cross_series: false }
        );
    }

    #[test]
    fn holds_provider_id_is_a_real_id_only() {
        assert!(holds_provider_id(Some("1151955")));
        assert!(!holds_provider_id(Some("unmatched_ab12")));
        assert!(!holds_provider_id(Some("  ")));
        assert!(!holds_provider_id(None));
    }

    // #275: rows are unlinked only after a listing that walked the whole volume and holds what the
    // provider says it has. A capped walk (20 pages), a short page or an empty answer unlinks nothing.
    #[test]
    fn only_a_complete_listing_can_unlink() {
        assert!(listing_is_complete(25, 25, true));
        assert!(listing_is_complete(26, 25, true), "more than the count (a new issue) is still complete");
        assert!(!listing_is_complete(25, 25, false), "stopped before the end (the page cap)");
        assert!(!listing_is_complete(24, 25, true), "a page came back short");
        assert!(!listing_is_complete(0, 0, true), "nothing listed is never a reason to unlink");
        assert!(!listing_is_complete(3, 0, true), "no count to check against");
    }

    #[tokio::test]
    async fn a_complete_listing_unlinks_the_old_volumes_file_backed_rows() {
        let base = std::env::temp_dir().join(format!("omnibus_md275u_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let db_file = base.join("md.db");
        std::fs::File::create(&db_file).unwrap();
        let db = Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        sqlx::query(
            r#"CREATE TABLE "Issue" ("id" TEXT NOT NULL PRIMARY KEY, "seriesId" TEXT NOT NULL, "number" TEXT NOT NULL,
                "isAnnual" BOOLEAN NOT NULL DEFAULT false, "attachedVolumeId" TEXT, "metadataId" TEXT,
                "metadataSource" TEXT NOT NULL DEFAULT 'COMICVINE', "matchState" TEXT DEFAULT 'UNMATCHED', "status" TEXT NOT NULL DEFAULT 'WANTED',
                "filePath" TEXT, "hasCustomMetadata" BOOLEAN NOT NULL DEFAULT false, "hasCustomCover" BOOLEAN NOT NULL DEFAULT false,
                "name" TEXT, "description" TEXT, "releaseDate" TEXT, "coverUrl" TEXT, "genres" TEXT, "writers" TEXT, "artists" TEXT,
                "coverArtists" TEXT, "colorists" TEXT, "letterers" TEXT, "characters" TEXT, "teams" TEXT, "locations" TEXT,
                "storyArcs" TEXT, "inker" TEXT, "editor" TEXT, "translator" TEXT)"#,
        )
        .execute(&db.pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "AttachedVolume" ("id" TEXT NOT NULL PRIMARY KEY, "seriesId" TEXT NOT NULL)"#)
            .execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "AttachedVolume" (id, "seriesId") VALUES ('att_sp', 'ab')"#)
            .execute(&db.pool).await.unwrap();
        let dir = "/lib/DC Comics/Absolute Batman (2024)";
        // (id, series, number, metadataId, source, file, locked, custom cover, annual, lane)
        type Seed = (&'static str, &'static str, &'static str, &'static str, &'static str, Option<&'static str>, bool, bool, bool, Option<&'static str>);
        let rows: [Seed; 10] = [
            ("arkm", "ab", "1", "1151955", "COMICVINE", Some("Absolute Batman - Ark M 001 (2026).cbz"), false, false, false, None),
            ("run1", "ab", "1", "900001", "COMICVINE", Some("Absolute Batman 001 (2024).cbz"), false, false, false, None),
            ("metron", "ab", "3", "900003", "METRON", Some("Absolute Batman 003 (2024).cbz"), false, false, false, None),
            ("covered", "ab", "0", "800000", "COMICVINE", Some("Absolute Batman 000 (2024).cbz"), false, true, false, None),
            ("locked", "ab", "2", "800002", "COMICVINE", Some("Absolute Batman 002 (2024).cbz"), true, false, false, None),
            ("skel30", "ab", "30", "800030", "COMICVINE", None, false, false, false, None),
            ("placeholder", "ab", "4", "unmatched_zz", "COMICVINE", Some("Absolute Batman 004 (2024).cbz"), false, false, false, None),
            ("annual", "ab", "1", "700001", "COMICVINE", Some("Absolute Batman Annual 001.cbz"), false, false, true, None),
            ("lane", "ab", "1", "1151955", "COMICVINE", Some("Absolute Batman Ark-M #001 (2026).cbz"), false, false, false, Some("att_sp")),
            ("elsewhere", "other", "1", "1151955", "COMICVINE", Some("Ark-M 001.cbz"), false, false, false, None),
        ];
        for (id, series, number, mid, source, file, locked, covered, annual, lane) in rows {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "Issue" (id, "seriesId", number, "metadataId", "metadataSource", "matchState", status, "filePath",
                       "hasCustomMetadata", "hasCustomCover", "isAnnual", "attachedVolumeId",
                       name, description, "releaseDate", "coverUrl", genres, writers, artists, characters, "storyArcs")
                   VALUES ($1, $2, $3, $4, $5, 'MATCHED', $6, $7, {}, {}, {}, $8,
                       'Old Title', 'Old text.', '2026-01-07', $9, '["Super-Hero"]', '["Old Writer"]', '["Old Artist"]', '["Old Hero"]', '["Old Arc"]')"#,
                if locked { "true" } else { "false" }, if covered { "true" } else { "false" }, if annual { "true" } else { "false" },
            )))
            .bind(id).bind(series).bind(number).bind(mid).bind(source)
            .bind(if file.is_some() { "DOWNLOADED" } else { "WANTED" })
            .bind(file.map(|f| format!("{dir}/{f}")))
            .bind(lane)
            .bind(if covered { "/api/uploads/issue-covers/covered.jpg" } else { "https://cv.example/old.jpg" })
            .execute(&db.pool).await.unwrap();
        }

        let listed: std::collections::HashSet<String> = ["900001", "900003"].iter().map(|s| s.to_string()).collect();
        let unlinked = unlink_unlisted_run_rows(&db, "ab", "Absolute Batman", "COMICVINE", &listed).await.unwrap();
        assert_eq!(unlinked, 3, "the Ark-M file, the row with its own cover, and the other provider's row");

        let row = |id: &'static str| {
            let db = db.clone();
            async move {
                sqlx::query(r#"SELECT "metadataId", "metadataSource", "matchState", status, "filePath", name, description, "releaseDate",
                                      "coverUrl", genres, writers, artists, characters, "storyArcs" FROM "Issue" WHERE id = $1"#)
                    .bind(id).fetch_one(&db.pool).await.unwrap()
            }
        };
        let col = |r: &sqlx::any::AnyRow, c: &str| r.try_get::<Option<String>, _>(c).unwrap();

        // The Ark-M file is an unmatched #1 again: its file and date stay, Ark-M's fields are gone.
        let arkm = row("arkm").await;
        assert!(col(&arkm, "metadataId").unwrap().starts_with("unmatched_"), "{:?}", col(&arkm, "metadataId"));
        assert_eq!(col(&arkm, "matchState").as_deref(), Some("UNMATCHED"));
        assert_eq!(col(&arkm, "metadataSource").as_deref(), Some("COMICVINE"));
        assert_eq!(col(&arkm, "status").as_deref(), Some("DOWNLOADED"));
        assert_eq!(col(&arkm, "filePath"), Some(format!("{dir}/Absolute Batman - Ark M 001 (2026).cbz")));
        assert_eq!(col(&arkm, "releaseDate").as_deref(), Some("2026-01-07"));
        for c in ["name", "description", "coverUrl", "genres", "writers", "artists", "characters", "storyArcs"] {
            assert_eq!(col(&arkm, c), None, "{c} cleared");
        }
        // Each unlinked row gets its own placeholder id.
        let metron = row("metron").await;
        assert!(col(&metron, "metadataId").unwrap().starts_with("unmatched_"));
        assert_ne!(col(&metron, "metadataId"), col(&arkm, "metadataId"));
        assert_eq!(col(&metron, "metadataSource").as_deref(), Some("COMICVINE"), "the series' own source, like a scan's placeholder");
        // A custom cover survives, as it survives every sync.
        let covered = row("covered").await;
        assert!(col(&covered, "metadataId").unwrap().starts_with("unmatched_"));
        assert_eq!(col(&covered, "coverUrl").as_deref(), Some("/api/uploads/issue-covers/covered.jpg"));

        // Untouched: the listed row, a locked row, a row with no file, a placeholder, an annual, the
        // Special's lane book, and another series' row.
        for (id, mid) in [("run1", "900001"), ("locked", "800002"), ("skel30", "800030"), ("placeholder", "unmatched_zz"),
                          ("annual", "700001"), ("lane", "1151955"), ("elsewhere", "1151955")] {
            let r = row(id).await;
            assert_eq!(col(&r, "metadataId").as_deref(), Some(mid), "{id}");
            assert_eq!(col(&r, "name").as_deref(), Some("Old Title"), "{id}");
            assert_eq!(col(&r, "matchState").as_deref(), Some("MATCHED"), "{id}");
        }

        // A second pass has nothing left to do.
        assert_eq!(unlink_unlisted_run_rows(&db, "ab", "Absolute Batman", "COMICVINE", &listed).await.unwrap(), 0);
        let _ = std::fs::remove_dir_all(&base);
    }

    // ==== Issue #179: per-issue credits/appearances from the ComicVine ISSUE LIST response. ====

    #[test]
    fn cv_issue_credits_parses_roles_and_appearances() {
        let issue = serde_json::json!({
            "person_credits": [
                {"name": "Chip Zdarsky", "role": "writer"},
                {"name": "Marco Checchetto", "role": "penciler, inker"},
                {"name": "Frank Martin", "role": "colorist"},
                {"name": "Clayton Cowles", "role": "letterer"},
                {"name": "John Romita Jr.", "role": "cover"},
                {"name": "Devin Lewis", "role": "editor"},
                {"name": "Chip Zdarsky", "role": "script"}
            ],
            "character_credits": [ {"name": "Daredevil"}, {"name": "Kingpin"} ],
            "team_credits": [ {"name": "The Hand"} ],
            "location_credits": [ {"name": "Hell's Kitchen"} ]
        });

        let c = cv_issue_credits(&issue);
        // Role taxonomy is exact parity with Node parseComicVineCredits (utils.ts); a duplicated
        // name across matching roles ("writer" + "script") dedups within the bucket.
        assert_eq!(c.writers, vec!["Chip Zdarsky"]);
        // Call-3 Beta A: "penciler, inker" lands the person in BOTH buckets — penciller work stays
        // in artists, ink work now files under the issue's own inker column.
        assert_eq!(c.artists, vec!["Marco Checchetto"]);
        assert_eq!(c.inkers, vec!["Marco Checchetto"]);
        assert_eq!(c.editors, vec!["Devin Lewis"]);
        assert!(c.translators.is_empty());
        assert_eq!(c.cover_artists, vec!["John Romita Jr."]);
        assert_eq!(c.colorists, vec!["Frank Martin"]);
        assert_eq!(c.letterers, vec!["Clayton Cowles"]);
        assert_eq!(c.characters, vec!["Daredevil", "Kingpin"]);
        assert_eq!(c.teams, vec!["The Hand"]);
        assert_eq!(c.locations, vec!["Hell's Kitchen"]);

        // A list item without credit fields (endpoint didn't return them) parses to all-empty —
        // which the merge policy below treats as "don't touch the existing columns".
        let empty = cv_issue_credits(&serde_json::json!({"id": 1, "issue_number": "3"}));
        assert!(empty.writers.is_empty() && empty.artists.is_empty() && empty.characters.is_empty());
        assert!(empty.teams.is_empty() && empty.locations.is_empty());
    }

    #[test]
    fn metron_issue_credits_parses_detail_payload() {
        // Shape of Metron's /issue/{id}/ detail response: credits carry a creator object and a
        // role ARRAY of {id, name}; appearances are name-object arrays.
        let issue = serde_json::json!({
            "credits": [
                {"creator": {"name": "Chip Zdarsky"}, "role": [{"id": 1, "name": "Writer"}]},
                {"creator": {"name": "Marco Checchetto"}, "role": [{"id": 2, "name": "Penciller"}, {"id": 3, "name": "Inker"}]},
                {"creator": {"name": "Frank Martin"}, "role": [{"id": 4, "name": "Colorist"}]},
                {"creator": {"name": "Clayton Cowles"}, "role": [{"id": 5, "name": "Letterer"}]},
                {"creator": {"name": "John Romita Jr."}, "role": [{"id": 6, "name": "Cover"}]},
                {"creator": {"name": "Devin Lewis"}, "role": [{"id": 7, "name": "Editor"}]}
            ],
            "characters": [ {"name": "Daredevil"}, {"name": "Kingpin"} ],
            "teams": [ {"name": "The Hand"} ],
            "arcs": [ {"name": "Devil's Reign"} ]
        });

        let c = metron_issue_credits(&issue);
        assert_eq!(c.writers, vec!["Chip Zdarsky"]);
        // Call-3 Beta A: Penciller stays in artists, Inker files under the issue's own column.
        assert_eq!(c.artists, vec!["Marco Checchetto"]);
        assert_eq!(c.inkers, vec!["Marco Checchetto"]);
        assert_eq!(c.editors, vec!["Devin Lewis"]);
        assert!(c.translators.is_empty());
        assert_eq!(c.cover_artists, vec!["John Romita Jr."]);
        assert_eq!(c.colorists, vec!["Frank Martin"]);
        assert_eq!(c.letterers, vec!["Clayton Cowles"]);
        assert_eq!(c.characters, vec!["Daredevil", "Kingpin"]);
        assert_eq!(c.teams, vec!["The Hand"]);
        assert_eq!(c.story_arcs, vec!["Devil's Reign"]);
        assert!(!c.writers.contains(&"Devin Lewis".to_string()));

        // Bodyless/creditless payload (e.g. after a 404-guard slip) parses to all-empty, which
        // merge_credit_json treats as "leave the existing columns alone".
        let empty = metron_issue_credits(&serde_json::json!({"id": 9, "number": "3"}));
        assert!(empty.writers.is_empty() && empty.artists.is_empty() && empty.story_arcs.is_empty());
    }

    #[test]
    fn names_json_maps_provider_name_arrays() {
        // Metron series genres: [{"name": "Super-Hero"}, ...] → JSON array string (issue #180).
        let metron = serde_json::json!({"genres": [{"name": "Super-Hero"}, {"name": "Action"}, {"name": "Super-Hero"}]});
        assert_eq!(names_json(&metron, "genres"), Some(r#"["Super-Hero","Action"]"#.to_string()));

        // Absent field / empty array / names-less entries → None (never a literal "[]").
        assert_eq!(names_json(&serde_json::json!({"id": 1}), "genres"), None);
        assert_eq!(names_json(&serde_json::json!({"genres": []}), "genres"), None);
        assert_eq!(names_json(&serde_json::json!({"genres": [{"id": 5}]}), "genres"), None);
    }

    #[test]
    fn iso_to_http_date_formats_for_if_modified_since() {
        // lastMetadataSync arrives as ISO (with either 'T' or space, optionally fractional/Z);
        // the If-Modified-Since header requires an RFC 7231 IMF-fixdate in GMT.
        assert_eq!(iso_to_http_date("2026-07-10T12:34:56"), Some("Fri, 10 Jul 2026 12:34:56 GMT".to_string()));
        assert_eq!(iso_to_http_date("2026-07-10 12:34:56"), Some("Fri, 10 Jul 2026 12:34:56 GMT".to_string()));
        assert_eq!(iso_to_http_date("2026-07-10T12:34:56.789Z"), Some("Fri, 10 Jul 2026 12:34:56 GMT".to_string()));
        // Unparseable input → no header rather than a bogus one.
        assert_eq!(iso_to_http_date("not a date"), None);
        assert_eq!(iso_to_http_date(""), None);
    }

    #[test]
    fn next_match_state_preserves_deep_synced() {
        // The view-time lazy enrichment (library/issue route) marks an issue DEEP_SYNCED after its
        // per-issue detail fetch. A scheduled sync must NOT downgrade that back to MATCHED — doing so
        // re-triggers the deep fetch on every subsequent view, burning ComicVine's 200/hr budget on
        // issues that were already fully enriched (issue #179).
        assert_eq!(next_match_state(Some("DEEP_SYNCED".to_string())), "DEEP_SYNCED");
        assert_eq!(next_match_state(Some("MATCHED".to_string())), "MATCHED");
        assert_eq!(next_match_state(Some("UNMATCHED".to_string())), "MATCHED");
        assert_eq!(next_match_state(None), "MATCHED");
    }

    #[test]
    fn guesses_one_shot_from_count_of_issues_and_an_age_gate() {
        // This is the real cached-response shape in this library (see the doc comment on
        // guess_book_type_from_cv_volume) -- end_year null, count_of_issues 1. start_year 2017,
        // evaluated as of 2026, clears the age gate.
        let vol = serde_json::json!({"name": "Winter Soldier: Winter Kills", "count_of_issues": 1, "start_year": "2017", "end_year": null});
        assert_eq!(guess_book_type_from_cv_volume(&vol, 2026), Some("OneShot"));
    }

    #[test]
    fn a_recently_launched_single_issue_volume_is_not_yet_a_one_shot() {
        // Review of #233: a series that launched THIS year has one issue because #2 hasn't been
        // solicited yet, not because it's a one-shot -- and since bookType only ever fills a
        // blank, a wrong guess here is permanent.
        let vol = serde_json::json!({"name": "Brand New Series", "count_of_issues": 1, "start_year": "2026"});
        assert_eq!(guess_book_type_from_cv_volume(&vol, 2026), None);
        // Last calendar year is still too recent: a December launch synced in January.
        let vol2 = serde_json::json!({"name": "Brand New Series", "count_of_issues": 1, "start_year": "2025"});
        assert_eq!(guess_book_type_from_cv_volume(&vol2, 2026), None);
        // Two calendar years back clears the gate.
        let vol3 = serde_json::json!({"name": "Brand New Series", "count_of_issues": 1, "start_year": "2024"});
        assert_eq!(guess_book_type_from_cv_volume(&vol3, 2026), Some("OneShot"));
    }

    #[test]
    fn guesses_title_hints_before_falling_back_to_issue_count() {
        assert_eq!(guess_book_type_from_cv_volume(&serde_json::json!({"name": "Batman: Graphic Novel", "count_of_issues": 1}), 2026), Some("GN"));
        assert_eq!(guess_book_type_from_cv_volume(&serde_json::json!({"name": "Batman TPB", "count_of_issues": 12}), 2026), Some("TPB"));
        assert_eq!(guess_book_type_from_cv_volume(&serde_json::json!({"name": "Batman", "count_of_issues": 700}), 2026), None);
        assert_eq!(guess_book_type_from_cv_volume(&serde_json::json!({"name": "Batman"}), 2026), None, "missing count_of_issues must not be mistaken for 1");
    }

    #[test]
    fn release_date_is_fill_only_under_file_priority() {
        let file = Some("2017-06-30".to_string());
        let provider = Some("2017-04-19".to_string());
        assert_eq!(prefer_existing(file.clone(), provider.clone(), false, true), file);
        assert_eq!(prefer_existing(None, provider.clone(), false, true), provider);
        assert_eq!(prefer_existing(file.clone(), provider.clone(), false, false), provider);
    }

    #[test]
    fn merge_credit_json_never_clobbers_existing_with_empty() {
        let existing = Some(r#"["From ComicInfo.xml"]"#.to_string());

        // Unlocked + provider supplied data → provider wins (normal sync semantics).
        assert_eq!(
            merge_credit_json(existing.clone(), &["A".to_string(), "B".to_string()], false, false),
            Some(r#"["A","B"]"#.to_string())
        );
        // Unlocked + provider has NOTHING → keep what we have. This is the '[]' wipe from
        // issue #179: a re-sync must never destroy ComicInfo-derived or manually added credits.
        assert_eq!(merge_credit_json(existing.clone(), &[], false, false), existing);
        // Locked (hasCustomMetadata) → existing always wins, even against provider data.
        assert_eq!(merge_credit_json(existing.clone(), &["A".to_string()], true, false), existing);
        // Nothing anywhere → stays NULL (never write a literal '[]').
        assert_eq!(merge_credit_json(None, &[], false, false), None);
    }

    #[test]
    fn merge_credit_json_fill_only_prefers_file_metadata() {
        // Discussion #177: with file_metadata_priority ON, provider syncs only FILL blanks —
        // ComicInfo-derived values are never replaced unless the admin refreshes deliberately.
        let existing = Some(r#"["From ComicInfo.xml"]"#.to_string());

        // fill_only + existing non-empty → existing wins even against provider data.
        assert_eq!(merge_credit_json(existing.clone(), &["Provider".to_string()], false, true), existing);
        // fill_only + genuinely blank (NULL or the legacy literal '[]') → provider fills.
        assert_eq!(
            merge_credit_json(None, &["Provider".to_string()], false, true),
            Some(r#"["Provider"]"#.to_string())
        );
        assert_eq!(
            merge_credit_json(Some("[]".to_string()), &["Provider".to_string()], false, true),
            Some(r#"["Provider"]"#.to_string())
        );
        // fill_only + provider empty → keep existing (both protections compose).
        assert_eq!(merge_credit_json(existing.clone(), &[], false, true), existing);
    }

    #[test]
    fn series_type_maps_to_mylar_booktypes() {
        assert_eq!(map_series_type(&serde_json::json!({"name": "One-Shot"})), Some("OneShot"));
        assert_eq!(map_series_type(&serde_json::json!({"name": "Trade Paperback"})), Some("TPB"));
        assert_eq!(map_series_type(&serde_json::json!({"name": "Omnibus"})), Some("TPB"));
        assert_eq!(map_series_type(&serde_json::json!({"name": "Hard Cover"})), Some("TPB"));
        assert_eq!(map_series_type(&serde_json::json!({"name": "Graphic Novel"})), Some("GN"));
        assert_eq!(map_series_type(&serde_json::json!({"name": "Ongoing Series"})), Some("Print"));
        assert_eq!(map_series_type(&serde_json::json!({"name": "Limited Series"})), Some("Print"));
        assert_eq!(map_series_type(&serde_json::json!("Single Issue")), Some("OneShot"));
        assert_eq!(map_series_type(&serde_json::Value::Null), None);
        assert_eq!(map_series_type(&serde_json::json!({"name": ""})), None);
    }

    #[test]
    fn cv_is_ended_truthiness() {
        assert!(cv_is_ended(&serde_json::json!("2015")));
        assert!(!cv_is_ended(&serde_json::json!("")));
        assert!(!cv_is_ended(&serde_json::Value::Null));
        assert!(cv_is_ended(&serde_json::json!(2015)));
    }

    #[test]
    fn parse_date_ms_handles_partials() {
        assert!(parse_date_ms("2020-05-01").is_some());
        assert!(parse_date_ms("2020-05").is_some());
        assert!(parse_date_ms("2020").is_some());
        assert!(parse_date_ms("not-a-date").is_none());
        // Ordering sanity: later date is greater.
        assert!(parse_date_ms("2021-01-01").unwrap() > parse_date_ms("2020-01-01").unwrap());
    }

    #[test]
    fn json_num_string_handles_string_and_number() {
        assert_eq!(json_num_string(&serde_json::json!("5")), Some("5".to_string()));
        assert_eq!(json_num_string(&serde_json::json!(5)), Some("5".to_string()));
        assert_eq!(json_num_string(&serde_json::json!("")), None);
        assert_eq!(json_num_string(&serde_json::Value::Null), None);
    }

    #[test]
    fn metron_issue_name_formats() {
        let with_title = serde_json::json!({"series": "Batman", "title": "The Long Halloween"});
        assert_eq!(metron_issue_name(&with_title, "1"), "Batman #1: The Long Halloween");
        // A generic "Issue #N" title is ignored.
        let generic = serde_json::json!({"series": "Batman", "issue": "Issue #5"});
        assert_eq!(metron_issue_name(&generic, "5"), "Batman #5");
        // No title -> just "Series #N".
        let bare = serde_json::json!({"series": "Saga"});
        assert_eq!(metron_issue_name(&bare, "12"), "Saga #12");
        // series as an object with a name.
        let obj_series = serde_json::json!({"series": {"name": "X-Men"}});
        assert_eq!(metron_issue_name(&obj_series, "7"), "X-Men #7");
    }

    // ==== #199 round 3: story titles must survive list syncs (Metron's issue_list only has
    // composites), and the detail pass must land them in the first place. Twin tests:
    // __tests__/lib/utils/synced-name.test.ts. ====

    #[test]
    fn synced_name_generic_detection() {
        // Placeholders and composites carry no story information for the row…
        assert!(synced_name_is_generic("", "154"));
        assert!(synced_name_is_generic("Issue 154", "154"));
        assert!(synced_name_is_generic("Issue #7", "154")); // any number — a stale placeholder is junk
        assert!(synced_name_is_generic("#154", "154"));
        assert!(synced_name_is_generic("X-Men (1991) #154", "154"));
        assert!(synced_name_is_generic("X-Men (1991) #0154", "154")); // padding-insensitive pairing
        assert!(synced_name_is_generic("Wizard #½", "0.5")); // fraction numbers count too (#200)
        // …a real title, or a composite WITH a story suffix, does.
        assert!(!synced_name_is_generic("Lifedeath", "154"));
        assert!(!synced_name_is_generic("X-Men (1991) #154: Lifedeath", "154"));
        // A different trailing number is not THIS row's composite.
        assert!(!synced_name_is_generic("Uncanny X-Men #500", "154"));
    }

    #[test]
    fn resolve_synced_name_protects_real_titles() {
        let ex = Some("Lifedeath".to_string());
        // A Metron list composite may not clobber a detail-fetched story title…
        assert_eq!(resolve_synced_name(ex.clone(), Some("X-Men (1991) #154".into()), "154", false, false), ex);
        // …but it fills a blank, replaces a placeholder, and a REAL provider title still wins.
        assert_eq!(
            resolve_synced_name(None, Some("X-Men (1991) #154".into()), "154", false, false),
            Some("X-Men (1991) #154".into())
        );
        assert_eq!(
            resolve_synced_name(Some("Issue 154".into()), Some("X-Men (1991) #154".into()), "154", false, false),
            Some("X-Men (1991) #154".into())
        );
        assert_eq!(
            resolve_synced_name(ex.clone(), Some("Lifedeath (Part I)".into()), "154", false, false),
            Some("Lifedeath (Part I)".into())
        );
        // Provider nothing never blanks a name (never-wipe, issue #179).
        assert_eq!(resolve_synced_name(ex.clone(), None, "154", false, false), ex);
        assert_eq!(resolve_synced_name(ex.clone(), Some("  ".into()), "154", false, false), ex);
        // Lock and file-priority outrank everything.
        assert_eq!(resolve_synced_name(ex.clone(), Some("Provider".into()), "154", true, false), ex);
        assert_eq!(resolve_synced_name(ex.clone(), Some("Provider".into()), "154", false, true), ex);
    }

    #[test]
    fn detail_name_write_lands_and_respects_file_priority() {
        // The detail story title lands over a blank, a placeholder, or a list composite…
        assert_eq!(detail_name_write(None, Some("Lifedeath".into()), "154", false), Some("Lifedeath".into()));
        assert_eq!(detail_name_write(Some("Issue 154"), Some("Lifedeath".into()), "154", false), Some("Lifedeath".into()));
        assert_eq!(detail_name_write(Some("X-Men (1991) #154"), Some("Lifedeath".into()), "154", false), Some("Lifedeath".into()));
        // …file priority protects only a REAL existing title, not a placeholder it should rescue.
        assert_eq!(detail_name_write(Some("From ComicInfo"), Some("Lifedeath".into()), "154", true), None);
        assert_eq!(detail_name_write(Some("Issue 154"), Some("Lifedeath".into()), "154", true), Some("Lifedeath".into()));
        // No real title in the detail → leave the column alone (COALESCE keeps the name).
        assert_eq!(detail_name_write(Some("Lifedeath"), None, "154", false), None);
    }

    // ==== Metron beta 4 (#216 follow-up): the per-issue detail pass (one /issue/{id}/ request per
    // issue) ran on every targeted sync - Accept All, imports, the rate-limit re-queue - whatever the
    // "per-issue credits" setting said, and fetched missing issues with no file too. It now fetches
    // only issues on disk, and only when the setting is on or a person asked on the Refresh button.

    #[test]
    fn the_detail_pass_runs_on_the_setting_or_an_explicit_ask_never_just_because_a_sync_was_targeted() {
        let targeted = SyncOptions::for_request(&Some(vec!["s1".into()]), false);
        let asked = SyncOptions::for_request(&Some(vec!["s1".into()]), true);
        let scheduled = SyncOptions::for_request(&None, false);
        assert!(targeted.full_fetch && !scheduled.full_fetch);
        assert!(!runs_detail_pass(false, targeted), "Accept All, an import, a bulk refresh: the setting decides");
        assert!(!runs_detail_pass(false, scheduled));
        assert!(runs_detail_pass(false, asked), "the Refresh button's ask");
        assert!(runs_detail_pass(true, targeted) && runs_detail_pass(true, scheduled));
    }

    #[test]
    fn a_rate_limit_retry_runs_like_the_batch_it_continues() {
        // Before: the retried tail carried series ids, so a halted scheduled sweep came back as a
        // full targeted sync (no If-Modified-Since, no modified_gt, and the forced detail pass).
        let sweep = SyncOptions::for_request(&None, false);
        assert_eq!(retry_options(sweep), sweep);
        let refresh = SyncOptions::for_request(&Some(vec!["s1".into()]), true);
        assert_eq!(retry_options(refresh), refresh);
        // #251: a halted match's tail keeps the Smart Matcher's write-to-file choice.
        let kept_in_omnibus = SyncOptions { write_comicinfo: Some(false), ..refresh };
        assert_eq!(retry_options(kept_in_omnibus).write_comicinfo, Some(false));
    }

    // Review of #232 (#251 beta): the release-date guard's "has a file" half had no test on either
    // side - dropping it still passed both suites. It is one policy now, shared by the ComicVine and
    // Metron paths (Node twin: src/lib/utils/synced-release-date.ts).
    #[test]
    fn a_synced_release_date_keeps_a_filed_issues_own_date_but_moves_a_placeholders() {
        let file_date = || Some("2017-06-30".to_string());
        let store_date = || Some("2017-04-19".to_string());
        assert_eq!(synced_release_date(file_date(), store_date(), false, true, true), file_date(),
            "file priority: the cover date read from the file survives the sync");
        assert_eq!(synced_release_date(file_date(), store_date(), false, true, false), store_date(),
            "a placeholder has no file to protect: a delayed issue keeps moving on the calendar");
        assert_eq!(synced_release_date(None, store_date(), false, true, true), store_date(),
            "the provider still fills a blank");
        assert_eq!(synced_release_date(Some("  ".to_string()), store_date(), false, true, true), store_date());
        assert_eq!(synced_release_date(file_date(), store_date(), false, false, true), store_date(),
            "file priority off: the provider's date wins, as before");
        assert_eq!(synced_release_date(file_date(), store_date(), true, false, false), file_date(),
            "a hand-edited issue keeps its date whatever else holds");
    }

    /// A LOCAL series `s{tag}` (one archive, `i{tag}`, with no ComicInfo.xml) in a file-backed SQLite
    /// with the columns a sync reads. A LOCAL series skips the provider fetch, so tests drive the real
    /// sync with no network (#251, #275). The tag keeps parallel tests off each other's sync claims.
    struct LocalSyncFixture {
        db: Db,
        base: std::path::PathBuf,
        folder: std::path::PathBuf,
        cbz: std::path::PathBuf,
    }

    async fn local_sync_fixture(tag: &str) -> LocalSyncFixture {
        use std::io::Write as _;
        let base = std::env::temp_dir().join(format!("omnibus_sync_{}_{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let folder = base.join("Saga (2012)");
        std::fs::create_dir_all(&folder).unwrap();
        let cbz = folder.join("Saga 001.cbz");
        {
            let mut zw = zip::ZipWriter::new(std::fs::File::create(&cbz).unwrap());
            zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.finish().unwrap();
        }

        let db_file = base.join("sync.db");
        std::fs::File::create(&db_file).unwrap();
        let db = Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2)
            .await.expect("connect file-backed sqlite");
        // Prisma's own column types where the sync reads them raw-sensitive: DATETIME for the two
        // timestamps it writes, BOOLEAN flags read through CAST.
        for ddl in [
            r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#,
            r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, name TEXT, publisher TEXT, year INTEGER,
                "folderPath" TEXT, universe TEXT, "seriesGroup" TEXT, "isManga" BOOLEAN DEFAULT false, "mangaType" TEXT,
                "metadataId" TEXT, "metadataSource" TEXT, genres TEXT, description TEXT, status TEXT,
                "bookType" TEXT, "cvId" INTEGER, "remoteCoverUrl" TEXT, "coverUrl" TEXT, imprint TEXT,
                "ageRating" TEXT, "seriesJsonWritten" BOOLEAN DEFAULT false,
                "hasCustomCover" BOOLEAN DEFAULT false, "hasCustomMetadata" BOOLEAN DEFAULT false,
                "lastMetadataSync" DATETIME, "updatedAt" DATETIME,
                writers TEXT, artists TEXT, "coverArtists" TEXT, colorists TEXT, letterers TEXT,
                characters TEXT, teams TEXT, locations TEXT, "storyArcs" TEXT,
                inker TEXT, editor TEXT, translator TEXT, tags TEXT, format TEXT,
                "languageISO" TEXT, "communityRating" REAL, "blackAndWhite" BOOLEAN,
                gtin TEXT, notes TEXT, "scanInformation" TEXT, review TEXT, "mainCharacterOrTeam" TEXT,
                "alternateSeries" TEXT, "alternateNumber" TEXT, "alternateCount" INTEGER, "storyArcNumber" TEXT)"#,
            r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "filePath" TEXT, number TEXT,
                "isAnnual" BOOLEAN DEFAULT false, "hasCustomMetadata" BOOLEAN DEFAULT false, "attachedVolumeId" TEXT,
                "coversIssues" TEXT, name TEXT, description TEXT,
                "releaseDate" TEXT, universe TEXT, genres TEXT, "storyArcs" TEXT,
                writers TEXT, artists TEXT, characters TEXT, "coverArtists" TEXT, colorists TEXT,
                letterers TEXT, teams TEXT, locations TEXT, inker TEXT, editor TEXT, translator TEXT,
                tags TEXT, "mainCharacterOrTeam" TEXT, "alternateSeries" TEXT, "alternateNumber" TEXT,
                "alternateCount" INTEGER, "storyArcNumber" TEXT, gtin TEXT, notes TEXT,
                "scanInformation" TEXT, review TEXT, "communityRating" REAL, "blackAndWhite" BOOLEAN,
                "metadataId" TEXT, "metadataSource" TEXT)"#,
            r#"CREATE TABLE "AttachedVolume" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataSource" TEXT,
                "volumeId" TEXT, kind TEXT, name TEXT, "startYear" INTEGER, "issueCount" INTEGER DEFAULT 0,
                "lastSyncedAt" DATETIME, "createdAt" DATETIME, "updatedAt" DATETIME)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.expect("create schema");
        }
        sqlx::query(
            r#"INSERT INTO "Series" (id, name, publisher, year, "folderPath", "metadataId", "metadataSource", status)
               VALUES ($2, 'Saga', 'Image', 2012, $1, 'local-1', 'LOCAL', 'Ongoing')"#,
        ).bind(folder.to_string_lossy().replace('\\', "/")).bind(format!("s{tag}")).execute(&db.pool).await.unwrap();
        sqlx::query(
            r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number, name, "metadataSource")
               VALUES ($2, $3, $1, '1', 'Chapter One', 'LOCAL')"#,
        ).bind(cbz.to_string_lossy().replace('\\', "/")).bind(format!("i{tag}")).bind(format!("s{tag}")).execute(&db.pool).await.unwrap();
        LocalSyncFixture { db, base, folder, cbz }
    }

    /// The archive's ComicInfo.xml, if it has one.
    fn comicinfo_of(p: &std::path::Path) -> Option<String> {
        use std::io::Read as _;
        let mut za = zip::ZipArchive::new(std::fs::File::open(p).unwrap()).unwrap();
        let mut entry = za.by_name("ComicInfo.xml").ok()?;
        let mut xml = String::new();
        entry.read_to_string(&mut xml).unwrap();
        Some(xml)
    }

    // #251: with "Write metadata to ComicInfo.xml" off, only the Edit Metadata dialog held back -
    // every series sync still rewrote the archives. A LOCAL series skips the provider fetch, so this
    // drives the real sync end to end with no network: the setting, an edit's own choice, the file
    // step and the lastMetadataSync bump.
    #[tokio::test]
    async fn a_sync_leaves_the_archives_alone_while_comicinfo_writing_is_off() {
        let LocalSyncFixture { db, base, folder, cbz } = local_sync_fixture("251").await;
        let comicinfo = comicinfo_of;
        sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('metadata_write_comicinfo', 'false')"#)
            .execute(&db.pool).await.unwrap();

        let untouched = std::fs::read(&cbz).unwrap();
        sync_metadata(db.clone(), Some(vec!["s251".into()]), false, None).await.expect("sync, writing off");
        assert_eq!(std::fs::read(&cbz).unwrap(), untouched, "writing off: the archive is left byte for byte");
        assert!(folder.join("series.json").exists(), "series.json is its own setting and still follows the sync");
        let synced: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            r#"SELECT {} FROM "Series" WHERE id = 's251'"#, db.iso_utc_expr(r#""lastMetadataSync""#)
        ))).fetch_one(&db.pool).await.unwrap();
        assert!(synced.is_some(), "the sync itself still ran");

        // The Smart Matcher's "Write to file" outranks the setting...
        sync_metadata(db.clone(), Some(vec!["s251".into()]), false, Some(true)).await.expect("sync, write asked for");
        let xml = comicinfo(&cbz).expect("an edit's own choice writes the file");
        assert!(xml.contains("<Title>Chapter One</Title>"), "{xml}");

        // ...and so does "keep it in Omnibus" when the setting is on.
        sqlx::query(r#"UPDATE "SystemSetting" SET value = 'true' WHERE key = 'metadata_write_comicinfo'"#)
            .execute(&db.pool).await.unwrap();
        sqlx::query(r#"UPDATE "Issue" SET name = 'Renamed In Omnibus' WHERE id = 'i251'"#)
            .execute(&db.pool).await.unwrap();
        sync_metadata(db.clone(), Some(vec!["s251".into()]), false, Some(false)).await.expect("sync, file left alone");
        assert!(comicinfo(&cbz).unwrap().contains("<Title>Chapter One</Title>"), "the file keeps what it had");

        // With the setting on and no choice made, a sync embeds as it always has.
        sync_metadata(db.clone(), Some(vec!["s251".into()]), false, None).await.expect("sync, setting on");
        assert!(comicinfo(&cbz).unwrap().contains("<Title>Renamed In Omnibus</Title>"));

        let _ = std::fs::remove_dir_all(&base);
    }

    /// ComicInfo writing on (the setting's default), no ComicVine key: what a LOCAL test series needs.
    fn local_batch() -> BatchSettings<'static> {
        BatchSettings { cv_api_key: None, cover_source: "metadata", file_priority: false, comicinfo_setting: None, metron_detail_credits: false }
    }

    // #275: a pass that finds a newer sync queued leaves the files to it - otherwise the running sync
    // writes the old volume's data into every archive before the re-run writes the new one.
    #[tokio::test]
    async fn a_pass_with_a_rerun_queued_leaves_the_files_for_it() {
        let LocalSyncFixture { db, base, cbz, .. } = local_sync_fixture("275a").await;
        let client = Client::new();
        let target = load_series_target(&db, "s275a").await.unwrap().expect("the matched series");
        let mut claim = SyncClaim::acquire_or_queue("s275a", None).expect("claims");
        assert!(SyncClaim::acquire_or_queue("s275a", Some(TARGETED)).is_none(), "a Fix Match lands mid-pass");

        let untouched = std::fs::read(&cbz).unwrap();
        assert!(matches!(sync_series_pass(&db, &client, &local_batch(), &target, TARGETED, &claim).await, PassOutcome::Synced));
        assert_eq!(std::fs::read(&cbz).unwrap(), untouched, "the files wait for the queued re-run");

        let rerun = claim.next_rerun().expect("the queued re-run");
        assert!(matches!(sync_series_pass(&db, &client, &local_batch(), &target, rerun, &claim).await, PassOutcome::Synced));
        assert!(comicinfo_of(&cbz).is_some(), "the last pass writes the files as usual");
        assert_eq!(claim.next_rerun(), None);
        let _ = std::fs::remove_dir_all(&base);
    }

    // #275: the series' passes run the queued re-run with that trigger's own options - a Fix Match with
    // "Write to file" off (#251) leaves the archives alone even though the setting is on.
    #[tokio::test]
    async fn the_rerun_runs_once_with_the_newest_triggers_options() {
        let LocalSyncFixture { db, base, cbz, .. } = local_sync_fixture("275b").await;
        let client = Client::new();
        let target = load_series_target(&db, "s275b").await.unwrap().expect("the matched series");
        let claim = SyncClaim::acquire_or_queue("s275b", None).expect("claims");
        let fix_match = SyncOptions { write_comicinfo: Some(false), ..TARGETED };
        assert!(SyncClaim::acquire_or_queue("s275b", Some(fix_match)).is_none());

        let untouched = std::fs::read(&cbz).unwrap();
        let run = run_series_passes(&db, &client, &local_batch(), target, TARGETED, claim).await;
        assert_eq!((run.last_pass_synced, run.reruns), (Some(true), 1), "its own pass and exactly one re-run");
        assert!(run.halted.is_none());
        assert_eq!(std::fs::read(&cbz).unwrap(), untouched, "neither pass wrote the archive");
        assert!(SyncClaim::acquire_or_queue("s275b", None).is_some(), "the claim is released afterwards");
        let _ = std::fs::remove_dir_all(&base);
    }

    // #275: the re-run reads the series fresh by id; one whose match was cleared meanwhile is skipped.
    #[tokio::test]
    async fn the_rerun_skips_a_series_whose_match_was_cleared() {
        let LocalSyncFixture { db, base, cbz, .. } = local_sync_fixture("275c").await;
        let client = Client::new();
        let target = load_series_target(&db, "s275c").await.unwrap().expect("the matched series");
        let claim = SyncClaim::acquire_or_queue("s275c", None).expect("claims");
        assert!(SyncClaim::acquire_or_queue("s275c", Some(TARGETED)).is_none());
        sqlx::query(r#"UPDATE "Series" SET "metadataId" = NULL WHERE id = 's275c'"#).execute(&db.pool).await.unwrap();
        assert!(load_series_target(&db, "s275c").await.unwrap().is_none(), "the select's own filter");

        let run = run_series_passes(&db, &client, &local_batch(), target, TARGETED, claim).await;
        assert_eq!((run.last_pass_synced, run.reruns), (Some(true), 0), "the running pass finishes; the re-run is skipped");
        assert!(comicinfo_of(&cbz).is_none(), "and the pass left the files for a re-run that never came");
        assert!(SyncClaim::acquire_or_queue("s275c", None).is_some(), "the claim is released");
        let _ = std::fs::remove_dir_all(&base);
    }

    // #275: the batch itself - a sweep (or a sweep's rate-limit tail) that finds the series busy skips,
    // a targeted trigger queues a re-run with its own options.
    #[tokio::test]
    async fn the_batch_queues_a_targeted_trigger_and_skips_a_sweep() {
        let LocalSyncFixture { db, base, .. } = local_sync_fixture("275d").await;
        let mut claim = SyncClaim::acquire_or_queue("s275d", None).expect("a sync is in flight");
        let sweep_tail = SyncOptions { full_fetch: false, fetch_credits: false, write_comicinfo: None };
        sync_metadata_attempt(db.clone(), Some(vec!["s275d".into()]), sweep_tail, 1).await.expect("sweep tail");
        assert!(!claim.rerun_pending(), "a sweep has nothing newer to say");
        sync_metadata(db.clone(), Some(vec!["s275d".into()]), false, Some(false)).await.expect("Fix Match");
        assert_eq!(claim.next_rerun(), Some(SyncOptions { write_comicinfo: Some(false), ..TARGETED }), "the Fix Match's own options");
        assert_eq!(claim.next_rerun(), None);
        let _ = std::fs::remove_dir_all(&base);
    }

    // #281 follow-up: a series counts once in the batch's tally, by its last finished pass, and its
    // re-runs are counted beside it - "1 series synced, 0 failed (+1 re-run)", not "2 series synced".
    #[test]
    fn the_batch_tally_counts_a_series_once_and_its_reruns_beside_it() {
        let run = |last_pass_synced, reruns| SeriesRun { last_pass_synced, reruns, halted: None };
        let mut tally = BatchTally::default();
        assert_eq!(tally.summary(), "0 series synced, 0 failed.");
        tally.add(&run(Some(true), 0));
        assert_eq!(tally.summary(), "1 series synced, 0 failed.", "no re-run, no note: the usual line is unchanged");
        tally.add(&run(Some(true), 1));
        assert_eq!(tally.summary(), "2 series synced, 0 failed (+1 re-run).");
        tally.add(&run(Some(false), 2));
        assert_eq!(tally.summary(), "2 series synced, 1 failed (+3 re-runs).", "the last pass decides: a failed re-run is a failed series");
        tally.add(&run(None, 0));
        assert_eq!(tally, BatchTally { synced: 2, failed: 1, reruns: 3 }, "a series halted on its first pass counts as neither");
    }

    // #281 follow-up: the batch adds each series to its tally - a plain targeted sync of the LOCAL
    // fixture comes back as one series synced, no re-run.
    #[tokio::test]
    async fn the_batch_returns_its_tally() {
        let LocalSyncFixture { db, base, .. } = local_sync_fixture("281a").await;
        let tally = sync_metadata_attempt(db.clone(), Some(vec!["s281a".into()]), TARGETED, 0).await.expect("sync");
        assert_eq!(tally, BatchTally { synced: 1, failed: 0, reruns: 0 });
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn detail_pass_candidates_are_metron_issues_on_disk_still_missing_details() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(sqlx::any::install_default_drivers);
        let pool = sqlx::any::AnyPoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataSource" TEXT, "metadataId" TEXT,
            number TEXT, name TEXT, "filePath" TEXT, "matchState" TEXT, "hasCustomMetadata" INTEGER DEFAULT 0,
            writers TEXT, artists TEXT, "coverArtists" TEXT, colorists TEXT, letterers TEXT, characters TEXT, teams TEXT,
            "storyArcs" TEXT, inker TEXT, editor TEXT, translator TEXT)"#).execute(&pool).await.unwrap();
        for (id, series, source, meta, path, state, locked) in [
            ("owned", "s1", "METRON", Some("9001"), Some("/lib/Saga 001.cbz"), "MATCHED", 0),  // the one to fetch
            ("wanted", "s1", "METRON", Some("9002"), None, "MATCHED", 0),                      // missing - no file
            ("blank", "s1", "METRON", Some("9003"), Some(""), "MATCHED", 0),                   // an empty path is no file
            ("deep", "s1", "METRON", Some("9004"), Some("/lib/4.cbz"), "DEEP_SYNCED", 0),     // already has its details
            ("locked", "s1", "METRON", Some("9005"), Some("/lib/5.cbz"), "MATCHED", 1),       // hand-edited
            ("cv", "s1", "COMICVINE", Some("4000-6"), Some("/lib/6.cbz"), "MATCHED", 0),      // not Metron's
            ("noid", "s1", "METRON", None, Some("/lib/8.cbz"), "MATCHED", 0),                 // nothing to ask for
            ("other", "s2", "METRON", Some("9007"), Some("/lib/7.cbz"), "MATCHED", 0),        // another series
        ] {
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "metadataSource", "metadataId", number, "filePath", "matchState", "hasCustomMetadata", inker)
                           VALUES ($1, $2, $3, $4, '1', $5, $6, $7, 'An Inker')"#)
                .bind(id).bind(series).bind(source).bind(meta).bind(path).bind(state).bind(locked)
                .execute(&pool).await.unwrap();
        }

        let rows = sqlx::query(DETAIL_PASS_CANDIDATES).bind("s1").fetch_all(&pool).await.unwrap();

        let ids: Vec<String> = rows.iter().map(|r| r.get("id")).collect();
        assert_eq!(ids, vec!["owned".to_string()]);
        // The fill-blanks rule reads inker/editor/translator from this row too - the query left them
        // out, so file_metadata_priority never protected those three columns.
        assert_eq!(rows[0].try_get::<Option<String>, _>("inker").ok().flatten().as_deref(), Some("An Inker"));
    }

    #[test]
    fn metron_detail_story_title_extraction() {
        // `title` wins; Metron's story-name array is the fallback; placeholders never land.
        assert_eq!(metron_detail_story_title(&serde_json::json!({"title": "Lifedeath"})), Some("Lifedeath".into()));
        assert_eq!(metron_detail_story_title(&serde_json::json!({"name": ["Lifedeath", "Backup Story"]})), Some("Lifedeath".into()));
        assert_eq!(metron_detail_story_title(&serde_json::json!({"name": "Lifedeath"})), Some("Lifedeath".into()));
        assert_eq!(metron_detail_story_title(&serde_json::json!({"title": "Issue 154"})), None);
        assert_eq!(metron_detail_story_title(&serde_json::json!({"name": []})), None);
        assert_eq!(metron_detail_story_title(&serde_json::json!({})), None);
    }

    // #239: the cross-series adoption candidates never include an attached lane's skeleton. Before
    // this, the child series' own sync took the parent's COLLECTED skeleton for a book it lacked, and
    // the row moved into the child still carrying the parent's attachment id.
    #[tokio::test]
    async fn cross_series_adoption_never_takes_an_attached_lanes_row() {
        let base = std::env::temp_dir().join(format!("omnibus_md239_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let db_file = base.join("md.db");
        std::fs::File::create(&db_file).unwrap();
        let db = Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        // Issue with the column types Prisma creates (only the columns this query reads).
        sqlx::query(
            r#"CREATE TABLE "Issue" ("id" TEXT NOT NULL PRIMARY KEY, "seriesId" TEXT NOT NULL, "metadataId" TEXT,
                "metadataSource" TEXT NOT NULL DEFAULT 'COMICVINE', "number" TEXT NOT NULL,
                "isAnnual" BOOLEAN NOT NULL DEFAULT false, "attachedVolumeId" TEXT)"#,
        )
        .execute(&db.pool).await.unwrap();
        for (id, series, meta, source, annual, attached) in [
            ("lane_skeleton", "parent", "9200002", "COMICVINE", false, Some("att")), // the parent's lane
            ("request_skel", "elsewhere", "9200003", "COMICVINE", false, None),     // the legit case
            ("annual", "elsewhere", "9200004", "COMICVINE", true, None),            // another domain
            ("metron", "elsewhere", "9200003", "METRON", false, None),              // another provider
            ("own", "child", "9200005", "COMICVINE", false, None),                  // already this series'
        ] {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "Issue" (id, "seriesId", "metadataId", "metadataSource", number, "isAnnual", "attachedVolumeId") VALUES ($1, $2, $3, $4, '1', {}, $5)"#,
                if annual { "true" } else { "false" }
            )))
            .bind(id).bind(series).bind(meta).bind(source).bind(attached)
            .execute(&db.pool).await.unwrap();
        }
        let ids: Vec<String> = ["9200002", "9200003", "9200004", "9200005"].iter().map(|s| s.to_string()).collect();
        let found: Vec<String> = cross_series_candidates(&db, "child", "COMICVINE", "id", &ids).await.unwrap()
            .iter().map(|r| r.get::<String, _>("id")).collect();
        assert_eq!(found, vec!["request_skel".to_string()]);
        assert!(cross_series_candidates(&db, "child", "COMICVINE", "id", &[]).await.unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }

    // #255: the rows a provider sync pairs its volume's issues against are the series' run alone. A
    // Special's "#1" (or a trade's "Vol. 1") sitting in the parent must never be the parent's #1:
    // the number-only fallback would otherwise take it when the parent has no #1 row of its own,
    // and overwrite the lane's provider id with the parent's. A #239 stray — a row moved in from
    // another series, still carrying that series' lane id — is not this series' lane book: it pairs.
    #[tokio::test]
    async fn the_pairing_rows_are_the_run_alone() {
        let base = std::env::temp_dir().join(format!("omnibus_md255_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let db_file = base.join("md.db");
        std::fs::File::create(&db_file).unwrap();
        let db = Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        sqlx::query(
            r#"CREATE TABLE "Issue" ("id" TEXT NOT NULL PRIMARY KEY, "seriesId" TEXT NOT NULL, "metadataId" TEXT,
                "number" TEXT NOT NULL, "isAnnual" BOOLEAN NOT NULL DEFAULT false, "attachedVolumeId" TEXT)"#,
        )
        .execute(&db.pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "AttachedVolume" ("id" TEXT NOT NULL PRIMARY KEY, "seriesId" TEXT NOT NULL)"#)
            .execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "AttachedVolume" (id, "seriesId") VALUES ('att_special', 'parent'), ('att_trade', 'parent'), ('att_annual', 'parent'), ('att_old', 'elsewhere')"#)
            .execute(&db.pool).await.unwrap();
        for (id, series, annual, attached) in [
            ("run_2", "parent", false, None),
            ("special_1", "parent", false, Some("att_special")),
            ("trade_1", "parent", false, Some("att_trade")),
            ("annual_1", "parent", true, Some("att_annual")),
            ("stray", "parent", false, Some("att_old")),
            ("other", "elsewhere", false, None),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "Issue" (id, "seriesId", "metadataId", number, "isAnnual", "attachedVolumeId") VALUES ($1, $2, NULL, '1', {}, $3)"#,
                if annual { "true" } else { "false" }
            )))
            .bind(id).bind(series).bind(attached)
            .execute(&db.pool).await.unwrap();
        }
        let mut rows: Vec<String> = run_rows(&db, "parent", "id").await.unwrap().iter().map(|r| r.get::<String, _>("id")).collect();
        rows.sort();
        assert_eq!(rows, vec!["run_2".to_string(), "stray".to_string()]);

        // So the resolver, given the parent's #1 from the provider, creates it rather than taking a lane's row.
        let snapshot: Vec<(String, String, Option<String>)> = vec![("run_2".into(), "2".into(), None)];
        assert!(matches!(resolve_pair_target("9100001", "1", &snapshot, None, &std::collections::HashSet::new()), PairTarget::Insert));

        // #275: the rows come in a fixed order (by id), not the database's, so two rows tied for a
        // number pair the same way on SQLite and Postgres and on every run. Inserted out of order here.
        for id in ["zz_last", "aa_first"] {
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "metadataId", number, "isAnnual", "attachedVolumeId") VALUES ($1, 'ordered', NULL, '1', false, NULL)"#)
                .bind(id).execute(&db.pool).await.unwrap();
        }
        let ordered: Vec<String> = run_rows(&db, "ordered", "id").await.unwrap().iter().map(|r| r.get::<String, _>("id")).collect();
        assert_eq!(ordered, vec!["aa_first".to_string(), "zz_last".to_string()]);
        let _ = std::fs::remove_dir_all(&base);
    }

    // #257: the step before the fetch claims a LOCAL edition's unbound book by name, so the pairing
    // rows no longer hold it. Without the claim its "Vol. 1" is one of the run's rows, and the
    // number-only pairing would hand it the run's #1.
    #[tokio::test]
    async fn a_local_editions_unbound_book_leaves_the_pairing_rows_before_the_fetch() {
        let base = std::env::temp_dir().join(format!("omnibus_md257_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let db_file = base.join("md.db");
        std::fs::File::create(&db_file).unwrap();
        let db = Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        for ddl in [
            r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, name TEXT, "folderPath" TEXT)"#,
            r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT NOT NULL, number TEXT NOT NULL,
                "isAnnual" BOOLEAN NOT NULL DEFAULT false, "attachedVolumeId" TEXT, "metadataId" TEXT, "metadataSource" TEXT,
                "filePath" TEXT, name TEXT, "matchState" TEXT, "coversIssues" TEXT)"#,
            r#"CREATE TABLE "AttachedVolume" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataSource" TEXT, "volumeId" TEXT,
                kind TEXT, name TEXT, "issueCount" INTEGER DEFAULT 0, retained BOOLEAN NOT NULL DEFAULT false,
                "lastSyncedAt" TEXT, "createdAt" TEXT, "updatedAt" TEXT)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.unwrap();
        }
        sqlx::query(r#"INSERT INTO "Series" (id, name, "folderPath") VALUES ('saga', 'Saga', '')"#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name)
                       VALUES ('att_tpb', 'saga', 'LOCAL', 'local_x', 'COLLECTED', 'Saga TPB')"#)
            .execute(&db.pool).await.unwrap();
        for (id, file) in [("run_1", "/c/Saga/Saga 001 (2012).cbz"), ("tpb_1", "/c/Saga/Saga TPB Vol. 001 (2013).cbz")] {
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, "filePath", "metadataSource") VALUES ($1, 'saga', '1', $2, 'COMICVINE')"#)
                .bind(id).bind(file).execute(&db.pool).await.unwrap();
        }
        let pairing = |db: Db| async move {
            let mut ids: Vec<String> = run_rows(&db, "saga", "id").await.unwrap().iter().map(|r| r.get::<String, _>("id")).collect();
            ids.sort();
            ids
        };
        assert_eq!(pairing(db.clone()).await, vec!["run_1".to_string(), "tpb_1".to_string()], "unclaimed, the trade looks like the run's #1");

        claim_before_pairing(&db, &Client::new(), "saga").await;

        assert_eq!(pairing(db.clone()).await, vec!["run_1".to_string()]);
        let book = sqlx::query(r#"SELECT "attachedVolumeId", "metadataId", name FROM "Issue" WHERE id = 'tpb_1'"#).fetch_one(&db.pool).await.unwrap();
        assert_eq!(book.get::<Option<String>, _>("attachedVolumeId").as_deref(), Some("att_tpb"));
        assert_eq!(book.get::<String, _>("metadataId"), "local_att_tpb_1");
        assert_eq!(book.get::<Option<String>, _>("name").as_deref(), Some("Vol. 1"));
        let _ = std::fs::remove_dir_all(&base);
    }

    // The series UPDATEs carry two book-type placeholders in the middle of their lists (book_type.rs).
    // Each column gets its own value here, so a misnumbered placeholder lands in the wrong column.
    async fn series_update_table() -> sqlx::AnyPool {
        sqlx::any::install_default_drivers();
        let pool = sqlx::any::AnyPoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, name TEXT, publisher TEXT, year INTEGER, description TEXT,
            "coverUrl" TEXT, status TEXT, universe TEXT, "remoteCoverUrl" TEXT, genres TEXT, "bookType" TEXT, "bookTypeSource" TEXT)"#)
            .execute(&pool).await.unwrap();
        // blank: nothing set. legacy: a Print nobody chose. admin: the admin's Print.
        sqlx::query(r#"INSERT INTO "Series" (id, "bookType", "bookTypeSource") VALUES ('blank', NULL, NULL), ('legacy', 'Print', NULL), ('admin', 'Print', 'ADMIN')"#)
            .execute(&pool).await.unwrap();
        pool
    }

    type SeriesRow = (Option<String>, Option<String>, Option<i64>, Option<String>, Option<String>, Option<String>,
                      Option<String>, Option<String>, Option<String>, Option<String>, Option<String>);

    async fn series_row(pool: &sqlx::AnyPool, id: &str) -> SeriesRow {
        sqlx::query_as(r#"SELECT name, publisher, year, description, "coverUrl", status, universe, "remoteCoverUrl", genres,
            "bookType", "bookTypeSource" FROM "Series" WHERE id = $1"#).bind(id).fetch_one(pool).await.unwrap()
    }

    fn s(v: &str) -> Option<String> { Some(v.to_string()) }

    #[tokio::test]
    async fn cv_series_updates_land_each_value_in_its_column_and_the_guess_only_fills_a_blank() {
        let pool = series_update_table().await;
        for id in ["blank", "legacy"] {
            sqlx::query(sqlx::AssertSqlSafe(cv_series_update_sql(true)))
                .bind("cover").bind("remote").bind(Some("OneShot")).bind(Some("GUESS")).bind("[\"g\"]").bind("desc").bind("Ended").bind(id)
                .execute(&pool).await.unwrap();
        }
        assert_eq!(series_row(&pool, "blank").await,
            (None, None, None, s("desc"), s("cover"), s("Ended"), None, s("remote"), s("[\"g\"]"), s("OneShot"), s("GUESS")));
        assert_eq!(series_row(&pool, "legacy").await.9, s("Print"), "a guess never replaces a stored type");

        let pool = series_update_table().await;
        sqlx::query(sqlx::AssertSqlSafe(cv_series_update_sql(false)))
            .bind("Name").bind("Pub").bind(2001).bind("desc").bind("cover").bind("Ended").bind("remote")
            .bind(Some("OneShot")).bind(Some("GUESS")).bind("[\"g\"]").bind("blank")
            .execute(&pool).await.unwrap();
        assert_eq!(series_row(&pool, "blank").await,
            (s("Name"), s("Pub"), Some(2001), s("desc"), s("cover"), s("Ended"), None, s("remote"), s("[\"g\"]"), s("OneShot"), s("GUESS")));
    }

    #[tokio::test]
    async fn metron_series_updates_land_each_value_in_its_column_and_replace_a_print_nobody_chose() {
        let pool = series_update_table().await;
        for id in ["legacy", "admin"] {
            sqlx::query(sqlx::AssertSqlSafe(metron_series_update_sql(true)))
                .bind("cover").bind("uni").bind("remote").bind(Some("TPB")).bind(Some("METRON")).bind("[\"g\"]").bind("desc").bind("Ended").bind(id)
                .execute(&pool).await.unwrap();
        }
        assert_eq!(series_row(&pool, "legacy").await,
            (None, None, None, s("desc"), s("cover"), s("Ended"), s("uni"), s("remote"), s("[\"g\"]"), s("TPB"), s("METRON")));
        let admin = series_row(&pool, "admin").await;
        assert_eq!((admin.9, admin.10), (s("Print"), s("ADMIN")), "Metron never replaces the admin's choice");

        let pool = series_update_table().await;
        sqlx::query(sqlx::AssertSqlSafe(metron_series_update_sql(false)))
            .bind("Name").bind("Pub").bind(2001).bind("desc").bind("cover").bind("Ended").bind("uni").bind("remote")
            .bind(Some("TPB")).bind(Some("METRON")).bind("[\"g\"]").bind("legacy")
            .execute(&pool).await.unwrap();
        assert_eq!(series_row(&pool, "legacy").await,
            (s("Name"), s("Pub"), Some(2001), s("desc"), s("cover"), s("Ended"), s("uni"), s("remote"), s("[\"g\"]"), s("TPB"), s("METRON")));
    }

    // beta.026: a row a sync finds in another series (a heal) is read with the same columns as one
    // of its own - its file (the release-date guard) and its custom cover included.
    #[tokio::test]
    async fn a_row_found_in_another_series_reads_its_file_and_its_custom_cover() {
        let db = Db::connect("sqlite::memory:", 1).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, number TEXT, "metadataId" TEXT, "metadataSource" TEXT,
            "isAnnual" BOOLEAN NOT NULL DEFAULT false, "attachedVolumeId" TEXT, "hasCustomMetadata" BOOLEAN NOT NULL DEFAULT false,
            "hasCustomCover" BOOLEAN NOT NULL DEFAULT false, name TEXT, "releaseDate" TEXT, genres TEXT, description TEXT, "coverUrl" TEXT,
            "matchState" TEXT, writers TEXT, artists TEXT, "coverArtists" TEXT, colorists TEXT, letterers TEXT, characters TEXT,
            teams TEXT, locations TEXT, "filePath" TEXT)"#).execute(&db.pool).await.unwrap();
        for (id, source) in [("cv_row", "COMICVINE"), ("metron_row", "METRON")] {
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, "metadataId", "metadataSource", "hasCustomCover", "coverUrl", "releaseDate", "filePath")
                VALUES ($1, 'other', '7', '900', $2, true, 'custom.jpg', '2017-06-30', '/lib/Saga 007.cbz')"#)
                .bind(id).bind(source).execute(&db.pool).await.unwrap();
        }

        for (source, columns) in [("COMICVINE", CV_TARGET_COLUMNS), ("METRON", METRON_TARGET_COLUMNS)] {
            let rows = cross_series_candidates(&db, "this", source, columns, &["900".to_string()]).await.unwrap();
            assert_eq!(rows.len(), 1, "{source}");
            let row = &rows[0];
            assert_eq!(row.try_get::<Option<String>, _>("filePath").unwrap().as_deref(), Some("/lib/Saga 007.cbz"), "{source}");
            assert_eq!(row.try_get::<i64, _>("hasCustomCover").unwrap(), 1, "{source}");
            assert_eq!(row.try_get::<Option<String>, _>("coverUrl").unwrap().as_deref(), Some("custom.jpg"), "{source}");
            assert_eq!(row.try_get::<Option<String>, _>("releaseDate").unwrap().as_deref(), Some("2017-06-30"), "{source}");
        }
    }
}
