// Series-monitor sync (SERIES_MONITOR) — the heavy half. Ported from queue.ts per the roadmap's
// "partial" split: this engine module does the multi-minute API fetch + match + skeleton-upsert
// (Phase 1 Metron Oracle: the upcoming window, in full weekly and incrementally between — #216;
// Phase 2 ComicVine 25 oldest-monitored series × 30
// issues; without Metron credentials, then the window's candidates from the local rows — beta.041),
// and returns the monitored, matched, not-yet-in-library issues as *candidates*. The Node
// worker keeps request creation + searchAndDownload (BullMQ) + the Phase 3 UNRELEASED upgrade sweep.
use anyhow::Result;
use crate::db::Db;
use crate::metron_client::MetronAuth;
use chrono::{DateTime, NaiveDate, Utc};
use sqlx::Row;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

use crate::discover::is_released_yet;
use crate::metadata::is_same_issue;

/// A monitored, matched, not-in-library issue the Node worker should create/upgrade a Request for.
#[derive(Serialize)]
pub struct MonitorCandidate {
    pub volume_id: String,
    // The matched series' provider (COMICVINE/METRON). The Node worker stamps it onto the created Request
    // so the indexer relevance guard can resolve the canonical name by (metadataId, metadataSource);
    // without it, a Metron-monitored series' request defaulted to COMICVINE and the lookup missed.
    pub metadata_source: String,
    pub search_name: String,
    pub issue_number: String,
    pub issue_year: String,
    pub is_released: bool,
    /// Whether the provider supplied ANY release date (store or cover). is_released defaults to
    /// true when no date exists, so the Node worker uses this to park date-less candidates as
    /// AWAITING_RELEASE instead of searching prematurely for a just-solicited issue.
    pub has_date: bool,
    pub publisher: String,
    pub is_manga: bool,
    pub image_url: Option<String>,
}

#[derive(Serialize)]
pub struct MonitorOutput {
    pub skeletons_created: i32,
    pub metron_fetched: i32,
    pub notes: Vec<String>,
    pub candidates: Vec<MonitorCandidate>,
}

#[derive(Clone)]
struct SeriesRec {
    id: String,
    name: String,
    publisher: Option<String>,
    year: i32,
    metadata_id: Option<String>,
    metadata_source: String,
    monitored: bool,
    is_manga: bool,
    cover_url: Option<String>,
    /// The cross-provider Metron series id the matcher stores on a ComicVine-sourced series
    /// (Series.metronId). Lets the Oracle anchor on an id instead of a name for such series (#208).
    metron_id: Option<String>,
}

#[derive(Clone)]
struct IssueRec {
    id: String,
    number: String,
    file_path: Option<String>,
    release_date: Option<String>,
    cover_url: Option<String>,
}

/// A file-less, non-lane Issue row the Metron pass created (metadataSource METRON), keyed by its
/// Metron issue id — the rows #208's heal may relocate or drop. A row with a file is never in here.
#[derive(Clone, Debug, PartialEq)]
struct StraySkeleton {
    issue_id: String,
    series_id: String,
    number: String,
}
type StrayMap = HashMap<String, StraySkeleton>;

#[derive(Debug, PartialEq)]
enum StrayAction {
    Relocated,
    Deleted,
    /// Its volume isn't in the library and the host provably isn't it — the row is removed.
    Evicted,
}

/// Which local series a Metron upcoming issue belongs to (#208).
#[derive(Debug, PartialEq)]
enum MetronMatch {
    Matched(usize),
    NoMatch,
    /// A same-name family the year can't settle — skipped, never guessed.
    Ambiguous { candidates: usize },
}

/// Match one Metron issue's series to a local series. Anchors, in order: the Metron id of a
/// Metron-sourced series; the cross-provider metronId the matcher stored on a ComicVine series;
/// then normalized name + publisher (when Metron names one) settled by Metron's `year_began` — an
/// exact start year, else the single sibling within a year. A lone same-name series is accepted when
/// it is within a year (or when either side has no year), and refused when it is clearly another
/// era's volume. Two or more same-name series that the year cannot tell apart are AMBIGUOUS and the
/// issue is skipped: before #208 this took the first row in table order, which filed every upcoming
/// "X-Men" under whichever of seven X-Men volumes was inserted first. A family whose every volume
/// has a recorded year and none is within a year of Metron's is NO MATCH — the volume isn't in the
/// library (his Uncanny X-Men 2013/2016/2019 against the 2024 run's upcoming issues).
fn match_series_for_metron_issue(
    series: &[SeriesRec],
    m_series_id: Option<&str>,
    m_series_name: &str,
    m_pub_name: &str,
    year_began: Option<i32>,
) -> MetronMatch {
    if let Some(msid) = m_series_id.filter(|s| !s.is_empty()) {
        if let Some(idx) = series.iter().position(|s| s.metadata_source == "METRON" && s.metadata_id.as_deref() == Some(msid)) {
            return MetronMatch::Matched(idx);
        }
        if let Some(idx) = series.iter().position(|s| s.metron_id.as_deref() == Some(msid)) {
            return MetronMatch::Matched(idx);
        }
    }
    if m_series_name.is_empty() {
        return MetronMatch::NoMatch;
    }
    let candidates: Vec<usize> = series.iter().enumerate()
        .filter(|(_, s)| normalize(&s.name) == m_series_name
            && (m_pub_name.is_empty() || normalize(s.publisher.as_deref().unwrap_or("")) == m_pub_name))
        .map(|(i, _)| i)
        .collect();
    match (candidates.len(), year_began) {
        (0, _) => MetronMatch::NoMatch,
        (1, None) => MetronMatch::Matched(candidates[0]),
        (1, Some(y)) => {
            let local = series[candidates[0]].year;
            if local == 0 || (local - y).abs() <= 1 { MetronMatch::Matched(candidates[0]) } else { MetronMatch::NoMatch }
        }
        (n, None) => MetronMatch::Ambiguous { candidates: n },
        (n, Some(y)) => {
            let exact: Vec<usize> = candidates.iter().copied().filter(|&i| series[i].year == y).collect();
            if exact.len() == 1 {
                return MetronMatch::Matched(exact[0]);
            }
            if exact.len() > 1 {
                return MetronMatch::Ambiguous { candidates: n };
            }
            let near: Vec<usize> = candidates.iter().copied()
                .filter(|&i| series[i].year != 0 && (series[i].year - y).abs() <= 1)
                .collect();
            match near.len() {
                1 => MetronMatch::Matched(near[0]),
                0 if candidates.iter().all(|&i| series[i].year != 0) => MetronMatch::NoMatch,
                _ => MetronMatch::Ambiguous { candidates: n },
            }
        }
    }
}

/// The Metron series id a local series is known by: its own id when it came from Metron, else the
/// cross-provider metronId the matcher stored. Numeric only — a Metron-sourced series can carry a
/// name slug as its metadataId (the sync resolves it by search), which identifies nothing here.
fn metron_identity(s: &SeriesRec) -> Option<&str> {
    let id = if s.metadata_source == "METRON" { s.metadata_id.as_deref() } else { s.metron_id.as_deref() };
    id.filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
}

/// Is a stray's host series provably NOT the volume the Metron issue belongs to? A Metron identity
/// on both sides decides; otherwise both start years must be known and more than a year apart.
/// Anything short of proof is false — a doubt never deletes a row.
fn stray_host_is_misfiled(host: &SeriesRec, m_series_id: Option<&str>, year_began: Option<i32>) -> bool {
    if let (Some(own), Some(msid)) = (metron_identity(host), m_series_id.filter(|s| !s.is_empty())) {
        return own != msid;
    }
    matches!(year_began, Some(y) if host.year != 0 && (host.year - y).abs() > 1)
}

/// #208 round 2: a Metron issue with no single local home (its volume isn't in the library, or the
/// family can't be settled) whose file-less METRON skeleton sits under a series that provably isn't
/// its volume — the pre-#208 first-in-table guess — is removed. Nothing is re-created in its place:
/// the matcher no longer files the issue anywhere, and if the right volume is added later the
/// monitor fills it there. None = no stray for this issue, or the host can't be proven wrong.
async fn evict_misfiled_stray(
    db: &Db,
    series: &[SeriesRec],
    issues: &mut HashMap<String, Vec<IssueRec>>,
    strays: &mut StrayMap,
    m_id: &str,
    m_series_id: Option<&str>,
    year_began: Option<i32>,
) -> Option<StrayAction> {
    let stray = strays.get(m_id)?.clone();
    let host = series.iter().find(|s| s.id == stray.series_id)?;
    if !stray_host_is_misfiled(host, m_series_id, year_began) {
        return None;
    }
    match sqlx::query(r#"DELETE FROM "Issue" WHERE id = $1"#).bind(&stray.issue_id).execute(&db.pool).await {
        Ok(_) => {
            if let Some(b) = issues.get_mut(&stray.series_id) { b.retain(|i| i.id != stray.issue_id); }
            strays.remove(m_id);
            log::info!("[Series Monitor] Removed stray skeleton #{} (Metron issue {}) from series {}: it belongs to a volume that isn't in the library (#208).", stray.number, m_id, stray.series_id);
            Some(StrayAction::Evicted)
        }
        Err(e) => { log::warn!("[Series Monitor] Could not remove stray skeleton {}: {:?}", stray.issue_id, e); None }
    }
}

/// #208 heal: a file-less METRON skeleton for Metron issue `m_id` that sits under a series other
/// than the one Metron names moves there (the row keeps its id, number, date and cover), or is
/// dropped when the right series already has that number. In-memory buckets follow the row so the
/// upsert and candidate logic that run next see the corrected state. None = nothing to do.
async fn heal_stray_skeleton(
    db: &Db,
    issues: &mut HashMap<String, Vec<IssueRec>>,
    strays: &mut StrayMap,
    m_id: &str,
    target_series_id: &str,
) -> Option<StrayAction> {
    let stray = strays.get(m_id)?.clone();
    if stray.series_id == target_series_id {
        return None;
    }
    let target_has_it = issues.get(target_series_id)
        .map(|b| b.iter().any(|i| is_same_issue(&i.number, &stray.number)))
        .unwrap_or(false);
    if target_has_it {
        match sqlx::query(r#"DELETE FROM "Issue" WHERE id = $1"#).bind(&stray.issue_id).execute(&db.pool).await {
            Ok(_) => {
                if let Some(b) = issues.get_mut(&stray.series_id) { b.retain(|i| i.id != stray.issue_id); }
                strays.remove(m_id);
                log::info!("[Series Monitor] Dropped stray skeleton #{} (Metron issue {}) from series {}: the volume it belongs to already has it (#208).", stray.number, m_id, stray.series_id);
                Some(StrayAction::Deleted)
            }
            Err(e) => { log::warn!("[Series Monitor] Could not drop stray skeleton {}: {:?}", stray.issue_id, e); None }
        }
    } else {
        match sqlx::query(r#"UPDATE "Issue" SET "seriesId" = $1 WHERE id = $2"#).bind(target_series_id).bind(&stray.issue_id).execute(&db.pool).await {
            Ok(_) => {
                let moved = issues.get_mut(&stray.series_id).and_then(|b| {
                    let pos = b.iter().position(|i| i.id == stray.issue_id)?;
                    Some(b.remove(pos))
                });
                let rec = moved.unwrap_or(IssueRec { id: stray.issue_id.clone(), number: stray.number.clone(), file_path: None, release_date: None, cover_url: None });
                issues.entry(target_series_id.to_string()).or_default().push(rec);
                if let Some(s) = strays.get_mut(m_id) { s.series_id = target_series_id.to_string(); }
                log::info!("[Series Monitor] Relocated stray skeleton #{} (Metron issue {}) from series {} to {} (#208).", stray.number, m_id, stray.series_id, target_series_id);
                Some(StrayAction::Relocated)
            }
            Err(e) => { log::warn!("[Series Monitor] Could not relocate stray skeleton {}: {:?}", stray.issue_id, e); None }
        }
    }
}

/// The out-of-window stray audit (#208). The pre-#208 name guess could file an upcoming issue under
/// ANY same-name volume — a lone one included (a library with only X-Men 2013 got X-Men 2024's
/// issues) — so every stray the Oracle window didn't cover is audited once. A stray proven at home
/// (or one the fetch can't do better on) is remembered under this key, so the Metron cost is paid
/// once per row instead of every run; the set is pruned to rows that are still strays.
const AUDIT_CHECKED_KEY: &str = "monitor_stray_audit_checked";
/// Metron calls the audit may spend per run (detail fetches and issue_list pages alike).
const AUDIT_BUDGET: usize = 40;
/// A Metron-sourced volume longer than this many issue_list pages is audited stray by stray instead.
const WALK_PAGE_CAP: usize = 10;

/// This run's audit work. `singles`: (Metron issue id, host index) — one detail fetch each;
/// same-name families first (the likeliest mis-files), then by id. `walks`: (host index, the
/// host's Metron series id, its unchecked stray ids) — a Metron-sourced volume's rows come mostly
/// from its own id-anchored sync, so one walk of its issue_list settles them all at once.
#[derive(Debug, Default, PartialEq)]
struct AuditPlan {
    singles: Vec<(String, usize)>,
    walks: Vec<(usize, String, Vec<String>)>,
}

fn plan_stray_audit(series: &[SeriesRec], strays: &StrayMap, seen: &HashSet<String>, checked: &HashSet<String>) -> AuditPlan {
    let mut families: HashMap<String, usize> = HashMap::new();
    for s in series { *families.entry(normalize(&s.name)).or_insert(0) += 1; }
    let in_family = |idx: usize| families.get(&normalize(&series[idx].name)).copied().unwrap_or(0) >= 2;
    let idx_by_id: HashMap<&str, usize> = series.iter().enumerate().map(|(i, s)| (s.id.as_str(), i)).collect();

    let mut singles: Vec<(bool, String, usize)> = Vec::new();
    let mut walks: HashMap<usize, Vec<String>> = HashMap::new();
    for (m_id, st) in strays {
        if seen.contains(m_id) || checked.contains(m_id) { continue; }
        let Some(&idx) = idx_by_id.get(st.series_id.as_str()) else { continue };
        let host = &series[idx];
        if host.metadata_source == "METRON" && metron_identity(host).is_some() {
            walks.entry(idx).or_default().push(m_id.clone());
        } else {
            singles.push((!in_family(idx), m_id.clone(), idx));
        }
    }
    singles.sort();
    let mut walks: Vec<(bool, usize, String, Vec<String>)> = walks.into_iter().map(|(idx, mut ids)| {
        ids.sort();
        (!in_family(idx), idx, series[idx].metadata_id.clone().unwrap_or_default(), ids)
    }).collect();
    walks.sort();
    AuditPlan {
        singles: singles.into_iter().map(|(_, m_id, idx)| (m_id, idx)).collect(),
        walks: walks.into_iter().map(|(_, idx, msid, ids)| (idx, msid, ids)).collect(),
    }
}

/// A walked volume's strays, split by whether its own issue_list contains them (input order kept):
/// the first are at home; the rest are fetched and matched like any other stray.
fn split_walked(m_ids: &[String], own: &HashSet<String>) -> (Vec<String>, Vec<String>) {
    m_ids.iter().cloned().partition(|id| own.contains(id))
}

/// Does an issue_list of `count` issues at `per_page` per page fit under the walk cap?
fn walk_fits(count: i64, per_page: usize) -> bool {
    if per_page == 0 { return true; }
    let pages = (count.max(0) as usize).div_ceil(per_page).max(1);
    pages <= WALK_PAGE_CAP
}

async fn load_audit_checked(db: &Db) -> HashSet<String> {
    let raw: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = $1"#)
        .bind(AUDIT_CHECKED_KEY).fetch_optional(&db.pool).await.ok().flatten();
    raw.and_then(|v| serde_json::from_str::<Vec<String>>(&v).ok()).map(|v| v.into_iter().collect()).unwrap_or_default()
}

/// Persist the checked set, pruned to the ids that are still strays (a downloaded, moved or removed
/// row needs no memory), sorted so the stored value is stable.
async fn save_audit_checked(db: &Db, checked: &HashSet<String>, strays: &StrayMap) {
    let mut ids: Vec<&String> = checked.iter().filter(|id| strays.contains_key(*id)).collect();
    ids.sort();
    let value = serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_string());
    if let Err(e) = sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#)
        .bind(AUDIT_CHECKED_KEY).bind(value).execute(&db.pool).await
    {
        log::warn!("[Series Monitor] Could not save the stray audit's checked set: {:?}", e);
    }
}

#[derive(Default)]
struct AuditTally {
    calls: usize,
    walked: usize,
    home: usize,
    relocated: usize,
    deleted: usize,
    evicted: usize,
    left: usize,
}

impl AuditTally {
    fn processed(&self) -> usize { self.home + self.relocated + self.deleted + self.evicted + self.left }
}

enum WalkOutcome {
    Own(HashSet<String>),
    /// Over WALK_PAGE_CAP pages, or Metron wouldn't list it (a non-200) — its strays go single.
    Unwalkable,
    OutOfBudget,
}

/// Walk a Metron series' issue_list within `budget` calls. OutOfBudget = stopped before the end
/// (retried next run). Err = the request itself failed; the audit stops for this run.
async fn walk_volume(db: &Db, client: &Client, auth: &MetronAuth, msid: &str, budget: usize, tally: &mut AuditTally) -> anyhow::Result<WalkOutcome> {
    let mut url = Some(format!("https://metron.cloud/api/series/{}/issue_list/", msid));
    let mut own: HashSet<String> = HashSet::new();
    let (mut used, mut first) = (0usize, true);
    while let Some(u) = url {
        if used >= budget { return Ok(WalkOutcome::OutOfBudget); }
        let (status, data) = crate::metadata::metron_fetch(db, client, auth, &u, 15, 2, None).await?;
        used += 1;
        tally.calls += 1;
        if status != 200 {
            log::warn!("[Series Monitor] issue_list for Metron series {} answered HTTP {}; checking its skeletons one by one.", msid, status);
            return Ok(WalkOutcome::Unwalkable);
        }
        let results = data.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        if first {
            first = false;
            let count = data.get("count").and_then(|v| v.as_i64()).unwrap_or(results.len() as i64);
            if !walk_fits(count, results.len()) { return Ok(WalkOutcome::Unwalkable); }
            let pages = (count.max(0) as usize).div_ceil(results.len().max(1)).max(1);
            if pages > budget { return Ok(WalkOutcome::OutOfBudget); }
        }
        own.extend(results.iter().filter_map(|r| jstr(r.get("id"))));
        url = data.get("next").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());
        if url.is_some() { tokio::time::sleep(std::time::Duration::from_millis(300)).await; }
    }
    Ok(WalkOutcome::Own(own))
}

/// One stray, one detail fetch: relocated or dropped when another local volume is its home, removed
/// when it has none and its host provably isn't it, confirmed when the host is its home. Returns
/// whether to remember it as checked. A row the fetch leaves in doubt stays (deleting on a doubt is
/// how the original defect looked from the other side) and is remembered too — asking again gives
/// the same answer until the library changes.
#[allow(clippy::too_many_arguments)]
async fn audit_single(
    db: &Db, client: &Client, auth: &MetronAuth, series: &[SeriesRec],
    issues: &mut HashMap<String, Vec<IssueRec>>, strays: &mut StrayMap, m_id: &str, host_idx: usize, tally: &mut AuditTally,
) -> anyhow::Result<bool> {
    let url = format!("https://metron.cloud/api/issue/{}/", m_id);
    let (status, data) = crate::metadata::metron_fetch(db, client, auth, &url, 15, 2, None).await?;
    tally.calls += 1;
    if status != 200 {
        tally.left += 1;
        return Ok(status == 404); // gone from Metron: asking again won't help; anything else: retry next run
    }
    let m_series_id = jstr(data.pointer("/series/id"));
    let m_name = normalize(data.pointer("/series/name").and_then(|v| v.as_str()).unwrap_or(""));
    let m_pub = normalize(data.pointer("/publisher/name").and_then(|v| v.as_str()).unwrap_or(""));
    let year_began = data.pointer("/series/year_began").and_then(|v| v.as_i64()).map(|y| y as i32).filter(|y| *y != 0);
    Ok(match match_series_for_metron_issue(series, m_series_id.as_deref(), &m_name, &m_pub, year_began) {
        MetronMatch::Matched(idx) if idx != host_idx => match heal_stray_skeleton(db, issues, strays, m_id, &series[idx].id).await {
            Some(StrayAction::Relocated) => { tally.relocated += 1; true }
            Some(StrayAction::Deleted) => { tally.deleted += 1; false }
            Some(StrayAction::Evicted) | None => { tally.left += 1; false }
        },
        MetronMatch::Matched(_) => { tally.home += 1; true }
        MetronMatch::NoMatch | MetronMatch::Ambiguous { .. } => {
            match evict_misfiled_stray(db, series, issues, strays, m_id, m_series_id.as_deref(), year_began).await {
                Some(_) => { tally.evicted += 1; false }
                None => { tally.left += 1; true }
            }
        }
    })
}

/// Drain queued single checks within the budget. Err = Metron failed; the audit stops for this run.
#[allow(clippy::too_many_arguments)]
async fn drain_singles(
    db: &Db, client: &Client, auth: &MetronAuth, series: &[SeriesRec],
    issues: &mut HashMap<String, Vec<IssueRec>>, strays: &mut StrayMap, checked: &mut HashSet<String>,
    queue: &mut std::collections::VecDeque<(String, usize)>, tally: &mut AuditTally,
) -> anyhow::Result<()> {
    while tally.calls < AUDIT_BUDGET {
        let Some((m_id, host_idx)) = queue.pop_front() else { break };
        if audit_single(db, client, auth, series, issues, strays, &m_id, host_idx, tally).await? {
            checked.insert(m_id);
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
    Ok(())
}

/// Out-of-window strays (a mis-filed issue that already shipped, say), bounded to AUDIT_BUDGET
/// Metron calls per run through the shared metron_fetch (cache, burst pacing, quota log): single
/// checks first, then Metron-sourced volumes' issue_list walks and the suspects they turn up.
#[allow(clippy::too_many_arguments)]
async fn stray_audit(
    db: &Db, client: &Client, auth: &MetronAuth,
    series: &[SeriesRec], issues: &mut HashMap<String, Vec<IssueRec>>, strays: &mut StrayMap,
    seen: &HashSet<String>, checked: &mut HashSet<String>, notes: &mut Vec<String>,
) {
    let plan = plan_stray_audit(series, strays, seen, checked);
    let total = plan.singles.len() + plan.walks.iter().map(|w| w.2.len()).sum::<usize>();
    if total == 0 {
        return;
    }
    let mut tally = AuditTally::default();
    let mut queue: std::collections::VecDeque<(String, usize)> = plan.singles.into_iter().collect();
    let mut result = drain_singles(db, client, auth, series, issues, strays, checked, &mut queue, &mut tally).await;
    if result.is_ok() {
        for (host_idx, msid, m_ids) in plan.walks {
            if tally.calls >= AUDIT_BUDGET { break; }
            match walk_volume(db, client, auth, &msid, AUDIT_BUDGET - tally.calls, &mut tally).await {
                Ok(WalkOutcome::Own(own)) => {
                    tally.walked += 1;
                    let (home, suspects) = split_walked(&m_ids, &own);
                    tally.home += home.len();
                    checked.extend(home);
                    queue.extend(suspects.into_iter().map(|id| (id, host_idx)));
                }
                Ok(WalkOutcome::Unwalkable) => queue.extend(m_ids.into_iter().map(|id| (id, host_idx))),
                Ok(WalkOutcome::OutOfBudget) => break,
                Err(e) => { result = Err(e); break; }
            }
            result = drain_singles(db, client, auth, series, issues, strays, checked, &mut queue, &mut tally).await;
            if result.is_err() { break; }
        }
    }
    if let Err(e) = &result {
        notes.push(format!("[Phase 1] #208 audit stopped early: {}", e));
    }
    notes.push(format!(
        "[Phase 1] #208 audit: checked {} of {} unchecked Metron skeleton(s) ({} Metron call(s), {} volume list(s) walked); confirmed {} at home, relocated {}, dropped {}, removed {} (volume not in the library), left {} as they were; {} still to check.",
        tally.processed(), total, tally.calls, tally.walked, tally.home, tally.relocated, tally.deleted, tally.evicted, tally.left,
        total.saturating_sub(tally.processed())
    ));
}

/// `str.toLowerCase().replace(/[^a-z0-9]/g, '')` (queue.ts `normalize`).
fn normalize(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| c.is_ascii_digit() || c.is_ascii_lowercase()).collect()
}

/// A `Value` rendered for interpolation: strings as-is, numbers stringified, else None.
fn jstr(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

/// Inserts a WANTED skeleton Issue. Returns true on success (failures swallowed, parity with `.catch`).
#[allow(clippy::too_many_arguments)]
async fn insert_skeleton(
    db: &Db, series_id: &str, metadata_id: &str, source: &str, number: &str,
    name: Option<&str>, description: Option<&str>, release_date: Option<&str>, cover_url: Option<&str>,
) -> Option<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let res = sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"INSERT INTO "Issue" (id, "seriesId", "metadataId", "metadataSource", "matchState", number, name, description, "releaseDate", "coverUrl", status, "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, 'MATCHED', $5, $6, $7, $8, $9, 'WANTED', {now}, {now})"#,
        now = db.now_expr()
    )))
    .bind(&id).bind(series_id).bind(metadata_id).bind(source).bind(number)
    .bind(name).bind(description).bind(release_date).bind(cover_url)
    .execute(&db.pool).await;
    match res {
        Ok(_) => Some(id),
        Err(e) => { log::warn!("[Series Monitor] Skeleton insert failed (issue #{}): {:?}", number, e); None }
    }
}

/// Moves the release date of a row the monitor found for an issue. beta.026: by the sync's rule
/// (metadata::synced_release_date), in the UPDATE itself: a hand-edited row keeps its date, and with
/// file_metadata_priority on a row with a file keeps its own non-empty date (the cover date read from
/// its ComicInfo.xml). Phase 1 finds a row by number whether it has a file or not, and wrote over a
/// filed issue's date on every run. Returns whether the date was written.
async fn update_skeleton_release_date(db: &Db, issue_id: &str, release_date: &str) -> bool {
    let file_priority = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'file_metadata_priority'"#)
        .fetch_optional(&db.pool).await.ok().flatten().as_deref() == Some("true");
    let keep_filed = if file_priority {
        r#" AND ("filePath" IS NULL OR TRIM("filePath") = '' OR "releaseDate" IS NULL OR TRIM("releaseDate") = '')"#
    } else {
        ""
    };
    let sql = format!(r#"UPDATE "Issue" SET "releaseDate" = $1 WHERE id = $2 AND CAST("hasCustomMetadata" AS INTEGER) = 0{keep_filed}"#);
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(release_date).bind(issue_id).execute(&db.pool).await
        .is_ok_and(|r| r.rows_affected() > 0)
}

/// Loads every Series + its issues into memory (parity with `findMany({ include: { issues } })`),
/// plus, per series, the run numbers its OWNED collected editions cover (#203 COLLECTED coverage).
async fn load_state(db: &Db) -> Result<(Vec<SeriesRec>, HashMap<String, Vec<IssueRec>>, HashMap<String, Vec<String>>, StrayMap)> {
    let series_rows = sqlx::query(
        // Bool columns are CAST for the Any driver (no SQLite BOOLEAN mapping); nullable monitored
        // is COALESCEd in SQL — the code always treated NULL as false. metronId is an integer column
        // on both dialects; CAST to TEXT reads it uniformly (NULL stays NULL).
        r#"SELECT id, name, publisher, year, "metadataId", "metadataSource", COALESCE(CAST(monitored AS INTEGER), 0) AS monitored, CAST("isManga" AS INTEGER) AS "isManga", "coverUrl", CAST("metronId" AS TEXT) AS "metronId" FROM "Series""#,
    ).fetch_all(&db.pool).await?;
    let series: Vec<SeriesRec> = series_rows.iter().map(|r| SeriesRec {
        id: r.get("id"),
        name: r.get("name"),
        publisher: r.get("publisher"),
        year: r.get("year"),
        metadata_id: r.get("metadataId"),
        metadata_source: r.get("metadataSource"),
        monitored: r.get::<i64, _>("monitored") != 0,
        is_manga: r.get::<i64, _>("isManga") != 0,
        cover_url: r.get("coverUrl"),
        metron_id: r.get::<Option<String>, _>("metronId").filter(|s| !s.is_empty()),
    }).collect();

    // #208: the Metron pass's own file-less rows, by Metron issue id — what the heal may move or drop.
    let stray_rows = sqlx::query(
        r#"SELECT id, "seriesId", "metadataId", number FROM "Issue"
           WHERE "metadataSource" = 'METRON' AND "isAnnual" = false AND "attachedVolumeId" IS NULL
             AND ("filePath" IS NULL OR "filePath" = '') AND "metadataId" IS NOT NULL AND "metadataId" <> ''"#,
    ).fetch_all(&db.pool).await?;
    let mut strays: StrayMap = HashMap::new();
    for r in &stray_rows {
        strays.insert(r.get("metadataId"), StraySkeleton { issue_id: r.get("id"), series_id: r.get("seriesId"), number: r.get("number") });
    }

    // #203: annual rows are invisible to the monitor — its candidates come from the PARENT
    // provider volume, so an owned "Annual #1" must never satisfy an is_already_in_library
    // check for the regular #1 (nor pair with provider skeletons by number). The same holds for
    // every ATTACHED lane row: an owned trade numbered "3" is not issue #3 (#203 COLLECTED).
    let issue_rows = sqlx::query(r#"SELECT id, "seriesId", number, "filePath", "releaseDate", "coverUrl" FROM "Issue" WHERE "isAnnual" = false AND "attachedVolumeId" IS NULL"#).fetch_all(&db.pool).await?;
    let mut issues: HashMap<String, Vec<IssueRec>> = HashMap::new();
    for r in &issue_rows {
        let sid: String = r.get("seriesId");
        issues.entry(sid).or_default().push(IssueRec {
            id: r.get("id"),
            number: r.get("number"),
            file_path: r.get("filePath"),
            release_date: r.get("releaseDate"),
            cover_url: r.get("coverUrl"),
        });
    }

    // #203 COLLECTED coverage: which run numbers each series' OWNED collected books reprint. An
    // issue in that set is not a candidate — you have the story — though its skeleton still
    // lives (that row is what the series page's coverage math reads).
    let coverage_rows = sqlx::query(
        r#"SELECT i."seriesId", i."coversIssues" FROM "Issue" i
           JOIN "AttachedVolume" a ON a.id = i."attachedVolumeId"
           WHERE a.kind = 'COLLECTED' AND i."filePath" IS NOT NULL AND i."filePath" <> ''
             AND i."coversIssues" IS NOT NULL AND i."coversIssues" <> ''"#,
    ).fetch_all(&db.pool).await?;
    let mut coverage: HashMap<String, Vec<String>> = HashMap::new();
    for r in &coverage_rows {
        let sid: String = r.get("seriesId");
        let expr: String = r.get("coversIssues");
        let list = coverage.entry(sid).or_default();
        for n in crate::coverage::expand_coverage(&expr) {
            if !list.contains(&n) { list.push(n); }
        }
    }
    coverage.retain(|_, v| !v.is_empty());
    Ok((series, issues, coverage, strays))
}

fn is_already_in_library(issues: &[IssueRec], num: &str) -> bool {
    issues.iter().any(|i| is_same_issue(&i.number, num) && i.file_path.as_deref().map(|p| !p.is_empty()).unwrap_or(false))
}

/// #203 COLLECTED coverage: on disk as a single, OR reprinted in a collected edition that is —
/// either way not something the monitor should ask for. Coverage comes from `load_state`.
fn in_library_or_covered(issues: &[IssueRec], covered: Option<&Vec<String>>, num: &str) -> bool {
    is_already_in_library(issues, num) || covered.is_some_and(|c| crate::coverage::is_covered(num, c))
}

// ==== #216 (bpepple, Metron's maintainer): every install paged Metron's whole upcoming window every
// night — 806 issues, 9 requests on 2026-09-29, of which 2 had changed in the previous 24 h — and did
// it even with nothing monitored. The window is now fetched in full once a week; the runs between ask
// only for what changed since the last fetch (Metron's `modified_gt`) plus the day(s) the window's far
// edge has moved onto. Candidates come from the local rows those fetches keep current, so an issue
// that didn't change is still wanted on every run without being fetched again.

/// SystemSetting key: when the window was last fetched in full, and last brought up to date.
const WINDOW_SYNC_KEY: &str = "monitor_metron_window";
/// Bump when the window's shape changes, so the next run fetches it in full.
const WINDOW_SYNC_VERSION: u32 = 1;
const WINDOW_PAST_DAYS: i64 = 14;
const WINDOW_FUTURE_DAYS: i64 = 90;
/// A full fetch at least this often: it catches what the incremental asks can't see (an issue Metron
/// deleted, or one whose date moved out of the window).
const FULL_REFRESH_DAYS: i64 = 7;
/// `modified_gt` reaches this far behind the last fetch — our clock and Metron's needn't agree.
const MODIFIED_OVERLAP_SECS: i64 = 3600;
/// Most issues one run takes from Metron.
const WINDOW_ISSUE_CAP: usize = 3000;
/// Most list pages one run asks for, whatever they hold (a `next` chain of empty pages ends here).
const WINDOW_PAGE_GUARD: usize = 100;
const METRON_ISSUE_LIST: &str = "https://metron.cloud/api/issue/";

/// The window's fetch state (SystemSetting `monitor_metron_window`, camelCase JSON). Written only after
/// a fetch that finished, so a failed run is asked again from the same point.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WindowSync {
    version: u32,
    /// Start of the last complete full fetch (Unix seconds).
    full_at: i64,
    /// Start of the last complete fetch, full or incremental (Unix seconds): the `modified_gt` mark.
    synced_at: i64,
    /// The window's far edge that fetch reached (YYYY-MM-DD).
    through: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum WindowMode {
    Full,
    Incremental,
}

/// This run's asks: the list URLs to page through, and the window they serve.
#[derive(Debug, PartialEq)]
struct WindowPlan {
    mode: WindowMode,
    urls: Vec<String>,
    from: NaiveDate,
    to: NaiveDate,
}

/// The upcoming window around `today`: released in the last two weeks through solicited three months
/// out, both edges inclusive (Metron's `store_date_range_after`/`_before` are >= / <=).
fn window_bounds(today: NaiveDate) -> (NaiveDate, NaiveDate) {
    (today - chrono::Duration::days(WINDOW_PAST_DAYS), today + chrono::Duration::days(WINDOW_FUTURE_DAYS))
}

/// What to ask Metron this run. The whole window on a first run, a week after the last full fetch, or
/// when the stored state doesn't add up; otherwise the issues in the window modified since the last
/// finished fetch (`modified_gt`, an hour early for clock drift), plus the day(s) the far edge has
/// moved onto since — an issue dated there is new to the window without having changed.
fn plan_window_fetch(state: Option<&WindowSync>, now: DateTime<Utc>) -> WindowPlan {
    let (from, to) = window_bounds(now.date_naive());
    let range = format!("store_date_range_after={}&store_date_range_before={}", from, to);
    let full = WindowPlan { mode: WindowMode::Full, urls: vec![format!("{}?{}", METRON_ISSUE_LIST, range)], from, to };
    let Some(st) = state else { return full };
    let Ok(through) = NaiveDate::parse_from_str(&st.through, "%Y-%m-%d") else { return full };
    let now_s = now.timestamp();
    let current = st.version == WINDOW_SYNC_VERSION
        && st.full_at <= st.synced_at
        && st.synced_at <= now_s
        && now_s - st.full_at < FULL_REFRESH_DAYS * 86_400;
    if !current {
        return full;
    }
    let Some(since) = DateTime::<Utc>::from_timestamp(st.synced_at - MODIFIED_OVERLAP_SECS, 0) else { return full };
    let mut urls = vec![format!("{}?modified_gt={}&{}", METRON_ISSUE_LIST, since.format("%Y-%m-%dT%H:%M:%SZ"), range)];
    if through < to {
        let edge = (through + chrono::Duration::days(1)).max(from);
        urls.push(format!("{}?store_date_range_after={}&store_date_range_before={}", METRON_ISSUE_LIST, edge, to));
    }
    WindowPlan { mode: WindowMode::Incremental, urls, from, to }
}

/// The state to store after this run's fetch, or None to leave the stored one as it is (the fetch
/// stopped early, so the next run must ask again from the same point).
fn next_window_sync(prev: Option<&WindowSync>, plan: &WindowPlan, complete: bool, started: i64) -> Option<WindowSync> {
    if !complete {
        return None;
    }
    let full_at = match (plan.mode, prev) {
        (WindowMode::Incremental, Some(p)) => p.full_at,
        _ => started,
    };
    Some(WindowSync { version: WINDOW_SYNC_VERSION, full_at, synced_at: started, through: plan.to.format("%Y-%m-%d").to_string() })
}

async fn load_window_sync(db: &Db) -> Option<WindowSync> {
    let raw: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = $1"#)
        .bind(WINDOW_SYNC_KEY).fetch_optional(&db.pool).await.ok().flatten();
    raw.and_then(|v| serde_json::from_str(&v).ok())
}

async fn save_window_sync(db: &Db, state: &WindowSync) {
    let Ok(value) = serde_json::to_string(state) else { return };
    if let Err(e) = sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#)
        .bind(WINDOW_SYNC_KEY).bind(value).execute(&db.pool).await
    {
        log::warn!("[Series Monitor] Could not save the Metron window's fetch state: {:?}", e);
    }
}

/// A row's release date (`YYYY-MM-DD`, anything after the day ignored).
fn row_date(row: &IssueRec) -> Option<NaiveDate> {
    row.release_date.as_deref().and_then(|d| NaiveDate::parse_from_str(d.get(..10)?, "%Y-%m-%d").ok())
}

/// The strays whose row is dated inside the window. The fetch that last returned such an issue matched
/// (and healed) it, and any change since would have come back in a `modified_gt` ask — so, like an issue
/// fetched this run, it's no work for the out-of-window audit (#208).
fn strays_dated_in_window(strays: &StrayMap, issues: &HashMap<String, Vec<IssueRec>>, from: NaiveDate, to: NaiveDate) -> HashSet<String> {
    strays.iter()
        .filter(|(_, st)| {
            issues.get(&st.series_id)
                .and_then(|bucket| bucket.iter().find(|row| row.id == st.issue_id))
                .and_then(row_date)
                .is_some_and(|d| d >= from && d <= to)
        })
        .map(|(m_id, _)| m_id.clone())
        .collect()
}

/// Phase 1's candidates: every monitored series' row dated inside the window that isn't on disk or
/// reprinted in an owned trade — one per issue number, in release order. Built from the local rows, so
/// an issue Metron didn't send this run (it hadn't changed) is still wanted. A row's date is its store
/// date when Metron supplied it, so "released" means that date has come.
fn window_candidates(
    series: &[SeriesRec], issues: &HashMap<String, Vec<IssueRec>>, coverage: &HashMap<String, Vec<String>>,
    from: NaiveDate, to: NaiveDate,
) -> Vec<MonitorCandidate> {
    let mut dated: Vec<(NaiveDate, MonitorCandidate)> = Vec::new();
    for s in series.iter().filter(|s| s.monitored) {
        let Some(bucket) = issues.get(&s.id) else { continue };
        let mut wanted: Vec<&str> = Vec::new();
        for row in bucket {
            let Some(date) = row_date(row).filter(|d| *d >= from && *d <= to) else { continue };
            if in_library_or_covered(bucket, coverage.get(&s.id), &row.number) || wanted.iter().any(|n| is_same_issue(n, &row.number)) {
                continue;
            }
            wanted.push(&row.number);
            let day = date.format("%Y-%m-%d").to_string();
            dated.push((date, MonitorCandidate {
                volume_id: s.metadata_id.clone().unwrap_or_else(|| s.id.clone()),
                metadata_source: s.metadata_source.clone(),
                search_name: format!("{} #{}", s.name, row.number),
                issue_number: row.number.clone(),
                issue_year: date.format("%Y").to_string(),
                is_released: is_released_yet(Some(&day), None),
                has_date: true,
                publisher: s.publisher.clone().unwrap_or_else(|| "Unknown".to_string()),
                is_manga: s.is_manga,
                // A cached cover is a local path — a request shows the provider's image or the series'.
                image_url: row.cover_url.clone().filter(|u| u.starts_with("http")).or_else(|| s.cover_url.clone()),
            }));
        }
    }
    dated.sort_by_key(|(d, _)| *d);
    dated.into_iter().map(|(_, c)| c).collect()
}

/// Calendar fix B (beta.041): appends the candidates no earlier phase sent — the same volume and the
/// same issue number (is_same_issue: "005" is "5") is one issue — and returns how many it added.
fn extend_new_candidates(candidates: &mut Vec<MonitorCandidate>, more: Vec<MonitorCandidate>) -> usize {
    let mut added = 0;
    for c in more {
        if candidates.iter().any(|e| e.volume_id == c.volume_id && is_same_issue(&e.issue_number, &c.issue_number)) {
            continue;
        }
        candidates.push(c);
        added += 1;
    }
    added
}

/// Phase 1 — Metron Oracle: bring the upcoming window up to date (in full once a week, otherwise only
/// what changed — #216), match what Metron sent to local series, upsert skeletons and heal strays,
/// then emit candidates for monitored series from the local rows. Returns how many issues Metron sent.
/// Errors are captured into `notes` (Phase 2 still runs).
#[allow(clippy::too_many_arguments)]
async fn phase1_metron(
    db: &Db, client: &Client, auth: &MetronAuth,
    series: &[SeriesRec], issues: &mut HashMap<String, Vec<IssueRec>>, coverage: &HashMap<String, Vec<String>>,
    strays: &mut StrayMap,
    skeletons_created: &mut i32, candidates: &mut Vec<MonitorCandidate>, notes: &mut Vec<String>,
) -> usize {
    let started = Utc::now();
    let prev = load_window_sync(db).await;
    let plan = plan_window_fetch(prev.as_ref(), started);

    // Pages go through the shared Metron client (metron_client.rs): paced from Metron's rate-limit
    // headers, 429s honoured (a long one ends the run), only 429/5xx retried. Uncached — each ask is
    // today's view of the window.
    let mut metron_issues: Vec<Value> = Vec::new();
    let mut returned: HashSet<String> = HashSet::new();
    let mut requests = 0usize;
    let mut failure: Option<String> = None;
    'asks: for first_page in &plan.urls {
        let mut next_url = Some(first_page.clone());
        while let Some(url) = next_url.take() {
            if metron_issues.len() >= WINDOW_ISSUE_CAP || requests >= WINDOW_PAGE_GUARD {
                failure = Some(format!("stopped at {} issues / {} pages", metron_issues.len(), requests));
                break 'asks;
            }
            let mut req = crate::metron_client::MetronRequest::new(&url);
            req.use_cache = false;
            let data = match crate::metron_client::metron_get(db, client, auth, req).await {
                Ok((200, d)) => d,
                Ok((status, _)) => { failure = Some(format!("HTTP {}", status)); break 'asks; }
                Err(e) => { failure = Some(e.to_string()); break 'asks; }
            };
            requests += 1;
            for r in data.get("results").and_then(|v| v.as_array()).into_iter().flatten() {
                // The far-edge slice can repeat an issue the modified ask already returned.
                if jstr(r.get("id")).is_none_or(|id| returned.insert(id)) {
                    metron_issues.push(r.clone());
                }
            }
            next_url = data.get("next").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());
        }
    }

    let asked = match plan.mode {
        WindowMode::Full => format!("the full {} to {} window", plan.from, plan.to),
        WindowMode::Incremental => "changed since the last fetch, or new at the window's far edge".to_string(),
    };
    notes.push(format!("[Phase 1] Metron Oracle fetched {} upcoming release(s): {} ({} request(s)).", metron_issues.len(), asked, requests));
    match &failure {
        Some(why) => notes.push(format!("[Phase 1] Metron Oracle failed: {} — the next run asks again from the same point.", why)),
        None => {
            if let Some(state) = next_window_sync(prev.as_ref(), &plan, true, started.timestamp()) {
                save_window_sync(db, &state).await;
            }
        }
    }

    // #208 bookkeeping: every Metron issue id this run returned (the audit skips them, and the strays
    // dated inside the window — added after the loop), the same-name families the year couldn't
    // settle (one note per name+year, not per issue), and what the in-window heal did.
    let mut seen: HashSet<String> = HashSet::new();
    let mut checked = load_audit_checked(db).await;
    let mut skipped: std::collections::BTreeMap<(String, Option<i32>), (usize, usize)> = std::collections::BTreeMap::new();
    let (mut relocated, mut deleted, mut evicted) = (0usize, 0usize, 0usize);

    for m in &metron_issues {
        let m_id = jstr(m.get("id")).unwrap_or_default();
        if !m_id.is_empty() { seen.insert(m_id.clone()); }
        let m_series_id = jstr(m.pointer("/series/id"));
        let m_series_raw = m.pointer("/series/name").and_then(|v| v.as_str()).unwrap_or("");
        let m_series_name = normalize(m_series_raw);
        let m_pub_name = normalize(
            m.pointer("/publisher/name").and_then(|v| v.as_str())
                .or_else(|| m.pointer("/series/publisher/name").and_then(|v| v.as_str()))
                .unwrap_or(""),
        );
        // Metron's issue list nests series {id, name, volume, year_began} — the start year is what
        // tells seven same-name volumes apart.
        let year_began = m.pointer("/series/year_began").and_then(|v| v.as_i64()).map(|y| y as i32).filter(|y| *y != 0);
        let m_num_str = match jstr(m.get("number")).or_else(|| jstr(m.get("issue"))) {
            Some(s) => s,
            None => continue,
        };
        let m_num: f64 = match m_num_str.parse() { Ok(n) => n, Err(_) => continue };

        let idx = match match_series_for_metron_issue(series, m_series_id.as_deref(), &m_series_name, &m_pub_name, year_began) {
            MetronMatch::Matched(idx) => idx,
            unhoused => {
                // No single home: a skeleton the old first-in-table guess filed for it under a volume
                // that provably isn't its own goes (a hash miss for nearly every issue in the list).
                if !m_id.is_empty()
                    && evict_misfiled_stray(db, series, issues, strays, &m_id, m_series_id.as_deref(), year_began).await.is_some()
                {
                    evicted += 1;
                }
                if let MetronMatch::Ambiguous { candidates: n } = unhoused {
                    skipped.entry((m_series_raw.to_string(), year_began)).or_insert((0, n)).0 += 1;
                }
                continue;
            }
        };
        let s = &series[idx];

        // #208 heal: a skeleton for this very Metron issue filed under another series moves here
        // (or goes, if this series already has the number) before the upsert looks at the bucket.
        if !m_id.is_empty() {
            match heal_stray_skeleton(db, issues, strays, &m_id, &s.id).await {
                Some(StrayAction::Relocated) => relocated += 1,
                Some(StrayAction::Deleted) => deleted += 1,
                Some(StrayAction::Evicted) | None => {}
            }
            // Its skeleton now sits under the volume the anchored match names — proven at home for
            // free, so the audit never spends a Metron call on it once it leaves the window.
            if strays.get(&m_id).is_some_and(|st| st.series_id == s.id) {
                checked.insert(m_id.clone());
            }
        }

        let issue_date = m.get("store_date").and_then(|v| v.as_str()).filter(|x| !x.is_empty())
            .or_else(|| m.get("cover_date").and_then(|v| v.as_str()).filter(|x| !x.is_empty()))
            .map(|x| x.to_string());

        // Skeleton upsert (matched series, monitored or not — calendar entries). Find by float equality.
        let bucket = issues.entry(s.id.clone()).or_default();
        let existing_pos = bucket.iter().position(|i| i.number.parse::<f64>().ok() == Some(m_num));
        match existing_pos {
            None => {
                let name = m.get("name").and_then(|v| v.as_str()).or_else(|| m.get("issue_name").and_then(|v| v.as_str()));
                let desc = m.get("desc").and_then(|v| v.as_str()).or_else(|| m.get("description").and_then(|v| v.as_str()));
                let cover = m.get("image").and_then(|v| v.as_str());
                if let Some(new_id) = insert_skeleton(db, &s.id, &m_id, "METRON", &m_num_str, name, desc, issue_date.as_deref(), cover).await {
                    bucket.push(IssueRec { id: new_id, number: m_num_str.clone(), file_path: None, release_date: issue_date.clone(), cover_url: cover.map(|c| c.to_string()) });
                    *skeletons_created += 1;
                }
            }
            Some(pos) => {
                if let Some(date) = &issue_date {
                    if bucket[pos].release_date.as_deref() != Some(date.as_str()) {
                        let iid = bucket[pos].id.clone();
                        if update_skeleton_release_date(db, &iid, date).await {
                            bucket[pos].release_date = Some(date.clone());
                        }
                    }
                }
            }
        }
    }

    for ((name, year), (count, n)) in &skipped {
        notes.push(format!(
            "[Phase 1] Skipped {} upcoming issue(s) of \"{}\"{}: {} local series share the name and the start year can't tell them apart (#208).",
            count, name, year.map(|y| format!(" (began {})", y)).unwrap_or_default(), n
        ));
    }
    if relocated + deleted + evicted > 0 {
        notes.push(format!(
            "[Phase 1] #208 heal: relocated {} mis-filed skeleton(s) to the volume Metron names, dropped {} duplicate(s), removed {} belonging to a volume not in the library.",
            relocated, deleted, evicted
        ));
    }
    seen.extend(strays_dated_in_window(strays, issues, plan.from, plan.to));
    stray_audit(db, client, auth, series, issues, strays, &seen, &mut checked, notes).await;
    save_audit_checked(db, &checked, strays).await;

    // Candidates last, so they see the heal's and the audit's corrections (monitored + not already in
    // the library, nor covered by an owned trade).
    candidates.extend(window_candidates(series, issues, coverage, plan.from, plan.to));
    metron_issues.len()
}

/// ComicVine's API, for Phase 2 (a test points it at a local server).
const COMICVINE: &str = "https://comicvine.gamespot.com";
/// The pause between two series' ComicVine calls in Phase 2.
const CV_SERIES_PAUSE: std::time::Duration = std::time::Duration::from_millis(2000);

/// Phase 2 — ComicVine: for the 25 oldest monitored CV series, fetch their latest 30 issues, upsert
/// skeletons for not-in-library issues, emit candidates, and bump the series' updatedAt (rotates the window).
/// beta.025: a rate limit (429/420) marks cv_rate_limit_time and ends the phase; the series it didn't
/// reach keep their place, oldest, so they come first next run. Any other failure skips the series, as
/// before (Node swallowed them), but after the same pause as a series that worked: a run of failures
/// used to ask ComicVine for the next series straight away, 25 times in a row.
#[allow(clippy::too_many_arguments)]
async fn phase2_comicvine(
    db: &Db, client: &Client, cv_base: &str, cv_api_key: &str,
    issues: &mut HashMap<String, Vec<IssueRec>>, coverage: &HashMap<String, Vec<String>>,
    skeletons_created: &mut i32, candidates: &mut Vec<MonitorCandidate>,
) -> Result<()> {
    let rows = sqlx::query(
        // isManga is CAST for the Any driver (no SQLite BOOLEAN mapping); `monitored = true`
        // stays — SQLite 3.23+ reads the TRUE literal as 1, matching the stored 0/1.
        r#"SELECT id, name, publisher, year, "metadataId", CAST("isManga" AS INTEGER) AS "isManga", "coverUrl" FROM "Series"
           WHERE monitored = true AND "metadataSource" = 'COMICVINE' ORDER BY "updatedAt" ASC LIMIT 25"#,
    ).fetch_all(&db.pool).await?;

    for row in &rows {
        let series_id: String = row.get("id");
        let series_name: String = row.get("name");
        let publisher: Option<String> = row.get("publisher");
        let year: i32 = row.get("year");
        let cv_id: Option<String> = row.get("metadataId");
        let is_manga: bool = row.get::<i64, _>("isManga") != 0;
        let cover_url: Option<String> = row.get("coverUrl");

        let Some(cv_id) = cv_id else { continue };

        let issue_req = match client.get(format!("{cv_base}/api/issues/"))
            .query(&[
                ("api_key", cv_api_key),
                ("format", "json"),
                ("filter", &format!("volume:{}", cv_id)),
                ("sort", "issue_number:desc"),
                ("limit", "30"),
                ("field_list", "id,name,issue_number,cover_date,store_date,image,deck,description"),
            ])
            .header("User-Agent", "Omnibus/1.0")
            .timeout(std::time::Duration::from_secs(10))
            .build()
        {
            Ok(r) => r,
            Err(_) => continue,
        };
        let full_url = issue_req.url().to_string();

        // Shared response cache: with the cache on, a brand-new issue is noticed at most one
        // list-TTL late — the documented freshness trade-off of metadata_cache_enabled.
        let data: Value = match crate::metadata_cache::get(db, "comicvine", &full_url).await {
            Some(hit) => hit,
            None => {
                let resp = client.execute(issue_req).await;
                crate::api_usage::log(&db.pool, "comicvine", "https://comicvine.gamespot.com/api/issues/").await;
                if let Ok(r) = &resp {
                    if let Err(e) = crate::comicvine_refusal::stop_on_rate_limit(&db.pool, r.status(), "the Series Monitor's issues fetch").await {
                        log::warn!("[Monitor] {}: the series not asked yet this run wait for the next one.", e);
                        return Err(e);
                    }
                }
                match resp.and_then(|r| r.error_for_status()) {
                    Ok(r) => match r.json::<Value>().await {
                        Ok(d) => {
                            crate::metadata_cache::put(db, "comicvine", &full_url, &d).await;
                            d
                        }
                        Err(_) => { tokio::time::sleep(CV_SERIES_PAUSE).await; continue; }
                    },
                    // Node swallows per-series CV errors.
                    Err(_) => { tokio::time::sleep(CV_SERIES_PAUSE).await; continue; }
                }
            }
        };
        let cv_issues = data.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default();

        for cv in &cv_issues {
            let cv_num_str = match jstr(cv.get("issue_number")) { Some(s) => s, None => continue };

            let bucket = issues.entry(series_id.clone()).or_default();
            let already_in_library = is_already_in_library(bucket, &cv_num_str);

            // Pad partial CV dates (year-only / year-month) before storing (parity with queue.ts).
            let mut issue_date = cv.get("store_date").and_then(|v| v.as_str()).filter(|x| !x.is_empty())
                .or_else(|| cv.get("cover_date").and_then(|v| v.as_str()).filter(|x| !x.is_empty()))
                .map(|x| x.to_string());
            if let Some(d) = issue_date.as_mut() {
                if d.len() == 4 { d.push_str("-01-01"); } else if d.len() == 7 { d.push_str("-28"); }
            }
            let is_released = is_released_yet(cv.get("store_date").and_then(|v| v.as_str()), cv.get("cover_date").and_then(|v| v.as_str()));

            if !already_in_library {
                let existing_pos = bucket.iter().position(|i| is_same_issue(&i.number, &cv_num_str));
                match existing_pos {
                    None => {
                        let cv_issue_id = jstr(cv.get("id")).unwrap_or_default();
                        let name = cv.get("name").and_then(|v| v.as_str());
                        let desc = cv.get("description").and_then(|v| v.as_str()).or_else(|| cv.get("deck").and_then(|v| v.as_str()));
                        let cover = cv.pointer("/image/medium_url").and_then(|v| v.as_str()).or_else(|| cv.pointer("/image/small_url").and_then(|v| v.as_str()));
                        let number = jstr(cv.get("issue_number")).unwrap_or_else(|| "0".to_string());
                        if let Some(new_id) = insert_skeleton(db, &series_id, &cv_issue_id, "COMICVINE", &number, name, desc, issue_date.as_deref(), cover).await {
                            bucket.push(IssueRec { id: new_id, number, file_path: None, release_date: issue_date.clone(), cover_url: cover.map(|c| c.to_string()) });
                        }
                        *skeletons_created += 1; // parity: Node increments on attempt, not just success
                    }
                    Some(pos) => {
                        if let Some(date) = &issue_date {
                            if bucket[pos].release_date.as_deref() != Some(date.as_str()) {
                                let iid = bucket[pos].id.clone();
                                if update_skeleton_release_date(db, &iid, date).await {
                                    bucket[pos].release_date = Some(date.clone());
                                }
                            }
                        }
                    }
                }
            }

            // The skeleton above is kept either way; only the CANDIDATE is withheld for a covered issue.
            if in_library_or_covered(bucket, coverage.get(&series_id), &cv_num_str) { continue; }

            let issue_year = issue_date.as_deref().and_then(|d| d.split('-').next()).filter(|y| !y.is_empty())
                .map(|y| y.to_string()).unwrap_or_else(|| year.to_string());
            let image_url = cv.pointer("/image/medium_url").and_then(|v| v.as_str()).map(|s| s.to_string()).or_else(|| cover_url.clone());
            candidates.push(MonitorCandidate {
                volume_id: cv_id.clone(),
                // This phase queries only COMICVINE-monitored series (see the SQL filter above).
                metadata_source: "COMICVINE".to_string(),
                search_name: format!("{} #{}", series_name, cv_num_str),
                issue_number: cv_num_str.clone(),
                issue_year,
                is_released,
                has_date: issue_date.is_some(),
                publisher: publisher.clone().unwrap_or_else(|| "Unknown".to_string()),
                is_manga,
                image_url,
            });
        }

        let _ = sqlx::query(sqlx::AssertSqlSafe(format!(r#"UPDATE "Series" SET "updatedAt" = {} WHERE id = $1"#, db.now_expr()))).bind(&series_id).execute(&db.pool).await;
        tokio::time::sleep(CV_SERIES_PAUSE).await;
    }
    Ok(())
}

pub async fn run_series_monitor(db: Db) -> Result<MonitorOutput> {
    let (series, mut issues, coverage, mut strays) = load_state(&db).await?;
    let client = Client::builder().build()?;

    let mut skeletons_created = 0;
    let mut candidates: Vec<MonitorCandidate> = Vec::new();
    let mut notes: Vec<String> = Vec::new();

    // Phase 1 — Metron, when credentials are present (an API token, or username + password) and
    // something is monitored: the window feeds monitored series' requests and the calendar's tracked
    // view, and asking Metron for it with nothing to feed only costs Metron (#216).
    let mut metron_fetched = 0;
    let mut window_sent = false;
    if let Some(auth) = crate::metron_client::load_auth(&db.pool).await {
        if series.iter().any(|s| s.monitored) {
            metron_fetched = phase1_metron(&db, &client, &auth, &series, &mut issues, &coverage, &mut strays, &mut skeletons_created, &mut candidates, &mut notes).await;
            window_sent = true;
        } else {
            notes.push("[Phase 1] Nothing is monitored, so Metron wasn't asked for upcoming releases.".to_string());
        }
    }

    // Phase 2 — ComicVine (only when a key is present).
    let cv_api_key: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'cv_api_key'"#)
        .fetch_optional(&db.pool).await?;
    let cv_api_key = crate::secret_crypto::decrypt_setting(&db.pool, cv_api_key).await.filter(|s| !s.is_empty());
    if let Some(key) = cv_api_key {
        if let Err(e) = phase2_comicvine(&db, &client, COMICVINE, &key, &mut issues, &coverage, &mut skeletons_created, &mut candidates).await {
            notes.push(format!("[Phase 2] ComicVine sync error: {}", e));
        }
    }

    // Calendar fix B (beta.041): without Metron credentials Phase 1 never ran, and its last step with it —
    // every monitored series' unowned row dated inside the window, from the local rows. Phase 2 reaches
    // only 25 ComicVine series a run, so an issue already on the Calendar waited for the rotation to come
    // round to its series. The same local pass runs here instead (no API call), after Phase 2 so its new
    // skeletons and corrected dates count; an issue Phase 2 already sent isn't sent twice.
    if !window_sent {
        let (from, to) = window_bounds(Utc::now().date_naive());
        let added = extend_new_candidates(&mut candidates, window_candidates(&series, &issues, &coverage, from, to));
        if added > 0 {
            notes.push(format!(
                "[Local] {} issue(s) of monitored series dated {} to {} wanted from the library's own rows (no Metron credentials).",
                added, from, to
            ));
        }
    }

    Ok(MonitorOutput { skeletons_created, metron_fetched: metron_fetched as i32, notes, candidates })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_strips_to_lower_alnum() {
        assert_eq!(normalize("The Amazing Spider-Man (2018)!"), "theamazingspiderman2018");
        assert_eq!(normalize("X-Men: Red"), "xmenred");
        assert_eq!(normalize(""), "");
    }

    fn issue(number: &str, file_path: Option<&str>) -> IssueRec {
        IssueRec { id: "i".into(), number: number.into(), file_path: file_path.map(|s| s.into()), release_date: None, cover_url: None }
    }

    #[test]
    fn already_in_library_requires_match_and_nonempty_path() {
        let issues = vec![
            issue("012", Some("/lib/Saga 012.cbz")),  // downloaded
            issue("13", None),                         // skeleton, no file
            issue("14", Some("")),                     // empty path
        ];
        // #12 matches "012" by isSameIssue AND has a real file → in library.
        assert!(is_already_in_library(&issues, "12"));
        // #13 has no file → not in library (just a skeleton).
        assert!(!is_already_in_library(&issues, "13"));
        // #14 has an empty path → not in library.
        assert!(!is_already_in_library(&issues, "14"));
        // #99 not present at all.
        assert!(!is_already_in_library(&issues, "99"));
    }

    // #203 COLLECTED coverage: a covered issue is withheld from candidates exactly like an owned one.
    #[test]
    fn covered_counts_as_in_library_for_candidates_only_when_an_owned_book_says_so() {
        let issues = vec![issue("3", Some("/lib/3.cbz")), issue("21", None)];
        let covered = vec!["21".to_string(), "22".to_string()];
        assert!(in_library_or_covered(&issues, Some(&covered), "3"));    // on disk
        assert!(in_library_or_covered(&issues, Some(&covered), "21"));   // a skeleton, but reprinted in an owned trade
        assert!(in_library_or_covered(&issues, Some(&covered), "022"));  // number rules apply to coverage too
        assert!(!in_library_or_covered(&issues, Some(&covered), "23"));
        assert!(!in_library_or_covered(&issues, None, "21"));
    }

    /// A file-backed fixture with the three tables load_state reads (the Any driver's in-memory
    /// handling differs per connection — the same shape attached_volumes/scanner tests use).
    async fn fixture(tag: &str) -> Db {
        let base = std::env::temp_dir().join(format!("omnibus_mon_{}_{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).expect("create fixture dir");
        let db_file = base.join("mon.db");
        std::fs::File::create(&db_file).expect("pre-create sqlite file");
        let db_url = format!("file:{}", db_file.to_string_lossy().replace('\\', "/"));
        let db = Db::connect(&db_url, 2).await.expect("connect file-backed sqlite");
        for ddl in [
            r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, name TEXT, publisher TEXT, year INTEGER, "metadataId" TEXT,
                "metadataSource" TEXT, monitored INTEGER, "isManga" INTEGER DEFAULT 0, "coverUrl" TEXT, "metronId" INTEGER)"#,
            r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, number TEXT, "filePath" TEXT, "releaseDate" TEXT,
                "isAnnual" INTEGER DEFAULT 0, "attachedVolumeId" TEXT, "coversIssues" TEXT, "metadataId" TEXT, "metadataSource" TEXT,
                "coverUrl" TEXT, "hasCustomMetadata" INTEGER NOT NULL DEFAULT 0)"#,
            r#"CREATE TABLE "AttachedVolume" (id TEXT PRIMARY KEY, "seriesId" TEXT, kind TEXT)"#,
            r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.expect("create schema");
        }
        db
    }

    #[allow(clippy::too_many_arguments)]
    async fn insert_series(db: &Db, id: &str, name: &str, publisher: &str, year: i32, meta_id: &str, source: &str, monitored: i32, metron_id: Option<i64>) {
        sqlx::query(r#"INSERT INTO "Series" (id, name, publisher, year, "metadataId", "metadataSource", monitored, "isManga", "coverUrl", "metronId")
                       VALUES ($1,$2,$3,$4,$5,$6,$7,0,NULL,$8)"#)
            .bind(id).bind(name).bind(publisher).bind(year).bind(meta_id).bind(source).bind(monitored).bind(metron_id)
            .execute(&db.pool).await.unwrap();
    }

    #[allow(clippy::too_many_arguments)]
    async fn insert_issue(db: &Db, id: &str, series_id: &str, num: &str, path: Option<&str>, annual: i32, lane: Option<&str>, covers: Option<&str>, meta_id: Option<&str>, source: Option<&str>) {
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, "filePath", "releaseDate", "isAnnual", "attachedVolumeId", "coversIssues", "metadataId", "metadataSource")
                       VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9)"#)
            .bind(id).bind(series_id).bind(num).bind(path).bind(annual).bind(lane).bind(covers).bind(meta_id).bind(source)
            .execute(&db.pool).await.unwrap();
    }

    #[tokio::test]
    async fn load_state_keeps_lane_rows_out_of_the_run_and_reads_only_owned_coverage() {
        let db = fixture("coverage").await;
        insert_series(&db, "s1", "Absolute Batman", "DC", 2024, "160294", "COMICVINE", 1, None).await;
        sqlx::query(r#"INSERT INTO "AttachedVolume" VALUES ('att1','s1','COLLECTED')"#).execute(&db.pool).await.unwrap();
        for (id, num, path, annual, lane, covers) in [
            ("run3", "3", Some("/lib/AB 003.cbz"), 0, None, None),             // the run, on disk
            ("run21", "21", None, 0, None, None),                              // the run, a skeleton
            ("ann1", "1", Some("/lib/AB Annual 001.cbz"), 1, None, None),      // an annual — invisible
            ("vol3", "3", Some("/lib/AB Vol 3.cbz"), 0, Some("att1"), Some("15-23")), // an OWNED trade, numbered "3"
            ("vol1", "1", None, 0, Some("att1"), Some("1-6")),                 // a trade NOT owned — covers nothing
        ] {
            insert_issue(&db, id, "s1", num, path, annual, lane, covers, None, None).await;
        }

        let (series, issues, coverage, _strays) = load_state(&db).await.unwrap();

        assert_eq!(series.len(), 1);
        let mut run: Vec<&str> = issues["s1"].iter().map(|i| i.number.as_str()).collect();
        run.sort();
        assert_eq!(run, vec!["21", "3"], "no lane row and no annual in the run — an owned trade numbered 3 is not issue #3");
        assert_eq!(coverage["s1"], (15..=23).map(|n| n.to_string()).collect::<Vec<_>>(), "only the OWNED book's coverage");
        // The trade's own "3" never made #3 look owned; #21 is withheld only through coverage.
        assert!(!is_already_in_library(&issues["s1"], "21"));
        assert!(in_library_or_covered(&issues["s1"], coverage.get("s1"), "21"));
        assert!(!in_library_or_covered(&issues["s1"], coverage.get("s1"), "5"));
    }

    // ==== #208 (anacronismo): Phase 1 matched Metron's upcoming issues to a local series by
    // normalized name + publisher only and took the first row in table order — every upcoming
    // "X-Men" issue landed on whichever of his seven X-Men volumes was inserted first (the 2013
    // run), as METRON skeletons with the 2024 covers. The match is now anchored on the Metron id
    // (the series' own, or the cross-provider metronId the matcher stores on a ComicVine series),
    // then on name + publisher + Metron's year_began — and a same-name family that the year can't
    // settle is skipped, never guessed.

    fn rec(id: &str, name: &str, publisher: &str, year: i32, source: &str, meta_id: Option<&str>, metron_id: Option<&str>) -> SeriesRec {
        SeriesRec {
            id: id.into(), name: name.into(), publisher: Some(publisher.into()), year,
            metadata_id: meta_id.map(|s| s.into()), metadata_source: source.into(),
            monitored: true, is_manga: false, cover_url: None, metron_id: metron_id.map(|s| s.into()),
        }
    }

    fn xmen_family() -> Vec<SeriesRec> {
        vec![
            rec("s2013", "X-Men", "Marvel", 2013, "COMICVINE", Some("65678"), None),
            rec("s2019", "X-Men", "Marvel", 2019, "COMICVINE", Some("122333"), None),
            rec("s2024", "X-Men", "Marvel", 2024, "COMICVINE", Some("160511"), None),
        ]
    }

    #[test]
    fn metron_match_prefers_the_metron_sourced_series_id() {
        let mut series = xmen_family();
        series.push(rec("m2024", "X-Men", "Marvel", 2024, "METRON", Some("7914"), None));
        // Even with a same-name ComicVine 2024 row earlier in the table, the Metron-sourced id wins.
        assert_eq!(match_series_for_metron_issue(&series, Some("7914"), "xmen", "marvel", Some(2024)), MetronMatch::Matched(3));
    }

    #[test]
    fn metron_match_uses_the_cross_provider_metron_id_on_a_comicvine_series() {
        let mut series = xmen_family();
        series[2].metron_id = Some("7914".into());
        // The matcher stored metronId on the ComicVine row; the id decides before any name is compared.
        assert_eq!(match_series_for_metron_issue(&series, Some("7914"), "xmen", "marvel", None), MetronMatch::Matched(2));
    }

    #[test]
    fn metron_match_picks_the_same_name_volume_whose_year_began_agrees() {
        let series = xmen_family();
        // 2013 sits first in table order — the exact bug; the year picks 2024.
        assert_eq!(match_series_for_metron_issue(&series, Some("7914"), "xmen", "marvel", Some(2024)), MetronMatch::Matched(2));
        assert_eq!(match_series_for_metron_issue(&series, None, "xmen", "marvel", Some(2019)), MetronMatch::Matched(1));
        assert_eq!(match_series_for_metron_issue(&series, None, "xmen", "marvel", Some(2013)), MetronMatch::Matched(0));
    }

    #[test]
    fn metron_match_never_guesses_between_same_name_volumes_without_a_year() {
        let series = xmen_family();
        assert_eq!(match_series_for_metron_issue(&series, Some("7914"), "xmen", "marvel", None), MetronMatch::Ambiguous { candidates: 3 });
    }

    #[test]
    fn metron_match_finds_no_home_when_no_same_name_volume_is_within_a_year() {
        // #208 round 2: his Uncanny X-Men family is 2013 / 2016 / 2019 and Metron's upcoming issues
        // are the 2024 run he doesn't own. The year rules every local volume out — that is "not in
        // the library", not a family the year can't settle.
        let uncanny = vec![
            rec("u2013", "Uncanny X-Men", "Marvel", 2013, "COMICVINE", Some("65678"), None),
            rec("u2016", "Uncanny X-Men", "Marvel", 2016, "COMICVINE", Some("90001"), None),
            rec("u2019", "Uncanny X-Men", "Marvel", 2019, "COMICVINE", Some("120001"), None),
        ];
        assert_eq!(match_series_for_metron_issue(&uncanny, Some("8106"), "uncannyxmen", "marvel", Some(2024)), MetronMatch::NoMatch);
        // A year between the volumes that none of them is within a year of: no home either.
        assert_eq!(match_series_for_metron_issue(&xmen_family(), None, "xmen", "marvel", Some(2016)), MetronMatch::NoMatch);
        // A same-name volume with no recorded year could be the one — that stays ambiguous.
        let mut with_unknown = uncanny.clone();
        with_unknown.push(rec("u0", "Uncanny X-Men", "Marvel", 0, "COMICVINE", None, None));
        assert_eq!(match_series_for_metron_issue(&with_unknown, None, "uncannyxmen", "marvel", Some(2024)), MetronMatch::Ambiguous { candidates: 4 });
    }

    #[test]
    fn metron_match_falls_back_to_the_only_neighbour_within_a_year() {
        let series = xmen_family();
        // Metron says 2025 (cover-date vs store-date drift): only the 2024 run is within a year.
        assert_eq!(match_series_for_metron_issue(&series, None, "xmen", "marvel", Some(2025)), MetronMatch::Matched(2));
        let close = vec![
            rec("a", "Batman", "DC", 2023, "COMICVINE", None, None),
            rec("b", "Batman", "DC", 2025, "COMICVINE", None, None),
        ];
        // Two volumes each a year away → ambiguous, skipped.
        assert_eq!(match_series_for_metron_issue(&close, None, "batman", "dc", Some(2024)), MetronMatch::Ambiguous { candidates: 2 });
    }

    #[test]
    fn metron_match_rejects_a_lone_same_name_volume_from_a_different_era() {
        let only_2013 = vec![rec("s2013", "X-Men", "Marvel", 2013, "COMICVINE", Some("65678"), None)];
        // The library has only the 2013 run: a 2024 upcoming issue is a volume it doesn't own.
        assert_eq!(match_series_for_metron_issue(&only_2013, Some("7914"), "xmen", "marvel", Some(2024)), MetronMatch::NoMatch);
        // Within a year of it, or with no year from Metron at all (the pre-#208 behaviour), it matches.
        assert_eq!(match_series_for_metron_issue(&only_2013, None, "xmen", "marvel", Some(2014)), MetronMatch::Matched(0));
        assert_eq!(match_series_for_metron_issue(&only_2013, None, "xmen", "marvel", None), MetronMatch::Matched(0));
        // A local series with no year recorded can't be told apart by year — accept it as before.
        let unknown_year = vec![rec("s0", "X-Men", "Marvel", 0, "COMICVINE", None, None)];
        assert_eq!(match_series_for_metron_issue(&unknown_year, None, "xmen", "marvel", Some(2024)), MetronMatch::Matched(0));
    }

    #[test]
    fn metron_match_requires_the_publisher_when_metron_names_one() {
        let series = vec![
            rec("img", "X-Men", "Image", 2024, "COMICVINE", None, None),
            rec("mvl", "X-Men", "Marvel", 2024, "COMICVINE", None, None),
        ];
        assert_eq!(match_series_for_metron_issue(&series, None, "xmen", "marvel", Some(2024)), MetronMatch::Matched(1));
        // Two exact-year rows and no publisher to split them → skipped, not the first one.
        assert_eq!(match_series_for_metron_issue(&series, None, "xmen", "", Some(2024)), MetronMatch::Ambiguous { candidates: 2 });
        assert_eq!(match_series_for_metron_issue(&series, None, "wolverine", "marvel", Some(2024)), MetronMatch::NoMatch);
    }

    #[tokio::test]
    async fn load_state_reads_metron_ids_and_the_file_less_metron_skeletons() {
        let db = fixture("strays").await;
        insert_series(&db, "s2013", "X-Men", "Marvel", 2013, "65678", "COMICVINE", 0, None).await;
        insert_series(&db, "s2024", "X-Men", "Marvel", 2024, "160511", "COMICVINE", 1, Some(7914)).await;
        insert_issue(&db, "stray34", "s2013", "34", None, 0, None, None, Some("172602"), Some("METRON")).await;      // file-less METRON → a stray candidate
        insert_issue(&db, "owned35", "s2013", "35", Some("/lib/x35.cbz"), 0, None, None, Some("172603"), Some("METRON")).await; // has a file → never touched
        insert_issue(&db, "cv36", "s2013", "36", None, 0, None, None, Some("99"), Some("COMICVINE")).await;           // ComicVine skeleton → not Metron's
        insert_issue(&db, "lane1", "s2013", "1", None, 0, Some("att1"), None, Some("172700"), Some("METRON")).await;   // a lane row → invisible

        let (series, _issues, _coverage, strays) = load_state(&db).await.unwrap();

        let by_id: HashMap<&str, &SeriesRec> = series.iter().map(|s| (s.id.as_str(), s)).collect();
        assert_eq!(by_id["s2024"].metron_id.as_deref(), Some("7914"), "metronId is read as text on every dialect");
        assert_eq!(by_id["s2013"].metron_id, None);
        assert_eq!(strays.len(), 1);
        let stray = &strays["172602"];
        assert_eq!((stray.issue_id.as_str(), stray.series_id.as_str(), stray.number.as_str()), ("stray34", "s2013", "34"));
    }

    #[tokio::test]
    async fn heal_relocates_a_stray_skeleton_to_the_volume_metron_names() {
        let db = fixture("relocate").await;
        insert_series(&db, "s2013", "X-Men", "Marvel", 2013, "65678", "COMICVINE", 0, None).await;
        insert_series(&db, "s2024", "X-Men", "Marvel", 2024, "160511", "COMICVINE", 1, None).await;
        insert_issue(&db, "stray34", "s2013", "34", None, 0, None, None, Some("172602"), Some("METRON")).await;
        let (_series, mut issues, _coverage, mut strays) = load_state(&db).await.unwrap();

        let action = heal_stray_skeleton(&db, &mut issues, &mut strays, "172602", "s2024").await;

        assert_eq!(action, Some(StrayAction::Relocated));
        let owner: String = sqlx::query_scalar(r#"SELECT "seriesId" FROM "Issue" WHERE id = 'stray34'"#).fetch_one(&db.pool).await.unwrap();
        assert_eq!(owner, "s2024", "the row moved; its id, number and cover survive");
        // The in-memory buckets follow the row, so the upsert that follows sees #34 under 2024 and
        // the 2013 run no longer reports it missing.
        assert!(issues.get("s2013").map(|b| b.is_empty()).unwrap_or(true));
        assert_eq!(issues["s2024"].iter().map(|i| i.number.as_str()).collect::<Vec<_>>(), vec!["34"]);
        assert_eq!(strays["172602"].series_id, "s2024");
        // Already where it belongs → nothing to do.
        assert_eq!(heal_stray_skeleton(&db, &mut issues, &mut strays, "172602", "s2024").await, None);
        assert_eq!(heal_stray_skeleton(&db, &mut issues, &mut strays, "no-such-id", "s2024").await, None);
    }

    #[tokio::test]
    async fn heal_deletes_a_stray_when_the_right_volume_already_has_the_number() {
        let db = fixture("delete").await;
        insert_series(&db, "s2013", "X-Men", "Marvel", 2013, "65678", "COMICVINE", 0, None).await;
        insert_series(&db, "s2024", "X-Men", "Marvel", 2024, "160511", "COMICVINE", 1, None).await;
        insert_issue(&db, "stray34", "s2013", "34", None, 0, None, None, Some("172602"), Some("METRON")).await;
        insert_issue(&db, "own34", "s2024", "034", Some("/lib/X-Men 034.cbz"), 0, None, None, Some("160511-34"), Some("COMICVINE")).await;
        let (_series, mut issues, _coverage, mut strays) = load_state(&db).await.unwrap();

        let action = heal_stray_skeleton(&db, &mut issues, &mut strays, "172602", "s2024").await;

        assert_eq!(action, Some(StrayAction::Deleted));
        let left: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "Issue" WHERE id = 'stray34'"#).fetch_one(&db.pool).await.unwrap();
        assert_eq!(left, 0, "the 2024 run already has #34 (as \"034\") — the twin is dropped, not duplicated");
        assert!(issues.get("s2013").map(|b| b.is_empty()).unwrap_or(true));
        assert_eq!(issues["s2024"].len(), 1);
        assert!(!strays.contains_key("172602"));
    }

    // ==== #208 lone-volume audit: the out-of-window audit visited same-name FAMILIES only, so a
    // stray the old first-in-table guess filed under a LONE same-name volume (a library with just
    // X-Men 2013 got X-Men 2024's issues too) stayed once it left the Oracle window. The audit now
    // covers every unseen stray, remembers the ones it has proven at home so the cost is one-time,
    // and settles a Metron-sourced volume's own rows with one issue_list walk instead of a fetch each.

    fn strays_of(rows: &[(&str, &str)]) -> StrayMap {
        rows.iter().map(|(m_id, series_id)| {
            ((*m_id).to_string(), StraySkeleton { issue_id: format!("i{}", m_id), series_id: (*series_id).into(), number: "1".into() })
        }).collect()
    }

    #[test]
    fn the_stray_audit_plans_every_unseen_unchecked_stray_families_first() {
        let series = vec![
            rec("x2013", "X-Men", "Marvel", 2013, "COMICVINE", None, None),
            rec("x2024", "X-Men", "Marvel", 2024, "COMICVINE", None, None),
            rec("u2013", "Uncanny X-Men", "Marvel", 2013, "COMICVINE", None, None),  // LONE — the gap
            rec("hulk", "Hulk", "Marvel", 2021, "COMICVINE", None, Some("7000")),     // ComicVine with a metronId
            rec("wolv", "Wolverine", "Marvel", 2024, "METRON", Some("9000"), None),   // Metron-sourced
            rec("slug", "Storm", "Marvel", 2023, "METRON", Some("storm-2023"), None), // Metron-sourced by slug — no id to walk
        ];
        let strays = strays_of(&[
            ("300", "x2013"),  // family → single, first
            ("100", "u2013"),  // lone ComicVine volume → single (was never audited)
            ("200", "hulk"),   // ComicVine host with a metronId → single (its Metron rows are the monitor's)
            ("250", "slug"),   // slug-keyed Metron host → single, never a walk of /series/<slug>/
            ("400", "x2013"),  // seen by the Oracle this run → not planned
            ("500", "u2013"),  // already proven at home on an earlier run → not planned
            ("610", "wolv"),   // Metron-sourced host → one walk of its own issue list for both
            ("600", "wolv"),
            ("700", "gone"),   // host no longer in the library → not planned
        ]);
        let seen: HashSet<String> = ["400".to_string()].into_iter().collect();
        let checked: HashSet<String> = ["500".to_string()].into_iter().collect();

        let plan = plan_stray_audit(&series, &strays, &seen, &checked);

        assert_eq!(plan.singles, vec![("300".to_string(), 0usize), ("100".to_string(), 2usize), ("200".to_string(), 3usize), ("250".to_string(), 5usize)]);
        assert_eq!(plan.walks, vec![(4usize, "9000".to_string(), vec!["600".to_string(), "610".to_string()])]);
    }

    #[test]
    fn a_walked_volume_keeps_its_own_issues_and_suspects_the_rest() {
        let own: HashSet<String> = ["600", "601", "602"].iter().map(|s| s.to_string()).collect();
        let (home, suspects) = split_walked(&["600".to_string(), "610".to_string(), "602".to_string()], &own);
        assert_eq!(home, vec!["600".to_string(), "602".to_string()]);
        assert_eq!(suspects, vec!["610".to_string()], "not in the volume's own list → fetched and matched like any stray");
    }

    #[test]
    fn a_volume_walk_is_attempted_only_when_it_fits_the_page_cap() {
        assert!(walk_fits(250, 100));                       // 3 pages
        assert!(walk_fits(0, 0));                           // an empty list is one page, already read
        assert!(walk_fits((WALK_PAGE_CAP * 100) as i64, 100));
        assert!(!walk_fits((WALK_PAGE_CAP * 100 + 1) as i64, 100), "one page over the cap → the volume's strays fall back to single checks");
    }

    #[tokio::test]
    async fn the_checked_set_persists_and_is_pruned_to_rows_that_are_still_strays() {
        let db = fixture("checked").await;
        assert!(load_audit_checked(&db).await.is_empty(), "no setting yet → nothing checked");

        let checked: HashSet<String> = ["100", "200", "300"].iter().map(|s| s.to_string()).collect();
        let strays = strays_of(&[("100", "u2013"), ("300", "x2013"), ("900", "x2013")]);
        save_audit_checked(&db, &checked, &strays).await;

        let back = load_audit_checked(&db).await;
        let mut ids: Vec<&str> = back.iter().map(|s| s.as_str()).collect();
        ids.sort();
        assert_eq!(ids, vec!["100", "300"], "200 is no longer a stray (downloaded, moved or removed) → dropped from the set");

        sqlx::query(r#"UPDATE "SystemSetting" SET value = 'not json' WHERE key = $1"#).bind(AUDIT_CHECKED_KEY).execute(&db.pool).await.unwrap();
        assert!(load_audit_checked(&db).await.is_empty(), "an unreadable value starts over rather than failing the run");
    }

    // ==== #208 round 2 (anacronismo): X-Men (2013) healed, Uncanny X-Men (2013) did not — the heal
    // only moved a stray TO a matched local volume, and he doesn't own Uncanny X-Men (2024), so its
    // upcoming #36-38 had no home to move to and stayed on the 2013 run. A stray whose host is
    // provably another volume, for an issue with no single local home, is now evicted.

    #[test]
    fn a_host_is_misfiled_only_when_the_year_or_the_metron_id_proves_it() {
        let host = |year: i32, source: &str, meta: Option<&str>, metron: Option<&str>| rec("h", "Uncanny X-Men", "Marvel", year, source, meta, metron);
        // Began 2013, Metron says the issue's volume began 2024 → not this volume.
        assert!(stray_host_is_misfiled(&host(2013, "COMICVINE", Some("65678"), None), Some("8106"), Some(2024)));
        // Within a year (cover-date drift) → could be it; never evicted on a doubt.
        assert!(!stray_host_is_misfiled(&host(2023, "COMICVINE", None, None), None, Some(2024)));
        // No recorded year on the host, or no year from Metron, and no ids → nothing proves it.
        assert!(!stray_host_is_misfiled(&host(0, "COMICVINE", None, None), Some("8106"), Some(2024)));
        assert!(!stray_host_is_misfiled(&host(2013, "COMICVINE", None, None), Some("8106"), None));
        // A Metron identity decides before the year: another Metron series is another volume even in
        // the same year; the Metron series itself is home.
        assert!(stray_host_is_misfiled(&host(2024, "COMICVINE", None, Some("9000")), Some("8106"), Some(2024)));
        assert!(stray_host_is_misfiled(&host(2024, "METRON", Some("9000"), None), Some("8106"), Some(2024)));
        assert!(!stray_host_is_misfiled(&host(2013, "COMICVINE", None, Some("8106")), Some("8106"), Some(2024)));
        // A Metron-sourced series can carry a name SLUG as its metadataId (the sync resolves it by
        // search) — that is no Metron identity, so it never "proves" a mismatch; the year decides.
        assert!(!stray_host_is_misfiled(&host(2024, "METRON", Some("uncanny-x-men-2024"), None), Some("8106"), Some(2024)));
        assert!(stray_host_is_misfiled(&host(2013, "METRON", Some("uncanny-x-men-2013"), None), Some("8106"), Some(2024)));
    }

    #[tokio::test]
    async fn evict_drops_a_stray_whose_volume_is_not_in_the_library() {
        let db = fixture("evict").await;
        insert_series(&db, "u2013", "Uncanny X-Men", "Marvel", 2013, "65678", "COMICVINE", 0, None).await;
        insert_series(&db, "u2016", "Uncanny X-Men", "Marvel", 2016, "90001", "COMICVINE", 0, None).await;
        insert_series(&db, "u0", "Uncanny X-Men", "Marvel", 0, "70000", "COMICVINE", 0, None).await;
        insert_issue(&db, "own35", "u2013", "35", Some("/lib/UXM 035.cbz"), 0, None, None, Some("65678-35"), Some("COMICVINE")).await;
        insert_issue(&db, "stray36", "u2013", "36", None, 0, None, None, Some("174666"), Some("METRON")).await;
        insert_issue(&db, "stray37", "u0", "37", None, 0, None, None, Some("174667"), Some("METRON")).await;
        let (series, mut issues, _coverage, mut strays) = load_state(&db).await.unwrap();

        let action = evict_misfiled_stray(&db, &series, &mut issues, &mut strays, "174666", Some("8106"), Some(2024)).await;

        assert_eq!(action, Some(StrayAction::Evicted));
        let left: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "Issue" WHERE id = 'stray36'"#).fetch_one(&db.pool).await.unwrap();
        assert_eq!(left, 0, "Uncanny X-Men (2024) #36 no longer shows missing from the 2013 run");
        assert_eq!(issues["u2013"].iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), vec!["own35"], "the run's own issues are untouched");
        assert!(!strays.contains_key("174666"));
        // A host with no recorded year can't be proven wrong → left as it is.
        assert_eq!(evict_misfiled_stray(&db, &series, &mut issues, &mut strays, "174667", Some("8106"), Some(2024)).await, None);
        let kept: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "Issue" WHERE id = 'stray37'"#).fetch_one(&db.pool).await.unwrap();
        assert_eq!(kept, 1);
        // No stray for this Metron issue (the common case for the industry-wide list) → nothing.
        assert_eq!(evict_misfiled_stray(&db, &series, &mut issues, &mut strays, "999999", Some("8106"), Some(2024)).await, None);
    }

    // ==== #216 (bpepple, Metron's maintainer): the monitor paged Metron's whole upcoming window every
    // night on every install, monitored series or not. The window is now fetched in full once a week,
    // the runs between ask only for what changed plus the window's new far edge, candidates come from
    // the local rows, and an install that monitors nothing doesn't ask at all.

    fn at(rfc3339: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(rfc3339).unwrap().with_timezone(&Utc)
    }

    fn day(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    fn synced(full_at: &str, synced_at: &str, through: &str) -> WindowSync {
        WindowSync { version: WINDOW_SYNC_VERSION, full_at: at(full_at).timestamp(), synced_at: at(synced_at).timestamp(), through: through.into() }
    }

    fn dated(id: &str, number: &str, file: Option<&str>, date: Option<NaiveDate>, cover: Option<&str>) -> IssueRec {
        IssueRec {
            id: id.into(), number: number.into(), file_path: file.map(|s| s.into()),
            release_date: date.map(|d| d.format("%Y-%m-%d").to_string()), cover_url: cover.map(|s| s.into()),
        }
    }

    #[test]
    fn a_first_run_fetches_the_whole_window() {
        let plan = plan_window_fetch(None, at("2026-09-29T20:00:00Z"));
        assert_eq!(plan.mode, WindowMode::Full);
        assert_eq!((plan.from, plan.to), (day("2026-09-15"), day("2026-12-28")));
        assert_eq!(plan.urls, vec!["https://metron.cloud/api/issue/?store_date_range_after=2026-09-15&store_date_range_before=2026-12-28".to_string()]);
    }

    #[test]
    fn the_next_night_asks_only_for_changes_and_the_day_the_far_edge_moved_onto() {
        let state = synced("2026-09-29T20:00:00Z", "2026-09-29T20:00:00Z", "2026-12-28");
        let plan = plan_window_fetch(Some(&state), at("2026-09-30T20:00:00Z"));
        assert_eq!(plan.mode, WindowMode::Incremental);
        assert_eq!(plan.urls, vec![
            // Changed since the last fetch (an hour of overlap for clock drift), inside today's window…
            "https://metron.cloud/api/issue/?modified_gt=2026-09-29T19:00:00Z&store_date_range_after=2026-09-16&store_date_range_before=2026-12-29".to_string(),
            // …plus the day the far edge moved onto: an issue dated there needn't have changed to be new to us.
            "https://metron.cloud/api/issue/?store_date_range_after=2026-12-29&store_date_range_before=2026-12-29".to_string(),
        ]);
    }

    #[test]
    fn a_missed_night_widens_the_far_edge_slice_and_a_same_day_rerun_skips_it() {
        let state = synced("2026-09-29T20:00:00Z", "2026-09-29T20:00:00Z", "2026-12-28");
        let later = plan_window_fetch(Some(&state), at("2026-10-02T06:00:00Z"));
        assert_eq!(later.mode, WindowMode::Incremental);
        assert_eq!(later.urls[1], "https://metron.cloud/api/issue/?store_date_range_after=2026-12-29&store_date_range_before=2026-12-31");

        let rerun = plan_window_fetch(Some(&state), at("2026-09-29T23:30:00Z"));
        assert_eq!(rerun.urls, vec!["https://metron.cloud/api/issue/?modified_gt=2026-09-29T19:00:00Z&store_date_range_after=2026-09-15&store_date_range_before=2026-12-28".to_string()]);
    }

    #[test]
    fn a_week_old_full_fetch_or_a_state_that_makes_no_sense_means_a_full_refresh() {
        let mode = |s: WindowSync| plan_window_fetch(Some(&s), at("2026-10-06T20:00:00Z")).mode;
        assert_eq!(mode(synced("2026-09-29T20:00:01Z", "2026-10-05T20:00:00Z", "2027-01-03")), WindowMode::Incremental, "a second short of a week");
        assert_eq!(mode(synced("2026-09-29T20:00:00Z", "2026-10-05T20:00:00Z", "2027-01-03")), WindowMode::Full, "a week since the full fetch");
        assert_eq!(mode(WindowSync { version: 0, ..synced("2026-10-05T20:00:00Z", "2026-10-05T20:00:00Z", "2027-01-03") }), WindowMode::Full, "an older state shape");
        assert_eq!(mode(synced("2026-10-05T20:00:00Z", "2026-10-07T20:00:00Z", "2027-01-03")), WindowMode::Full, "a fetch from the future (the clock moved)");
        assert_eq!(mode(synced("2026-10-05T20:00:00Z", "2026-10-04T20:00:00Z", "2027-01-03")), WindowMode::Full, "synced before its own full fetch");
        assert_eq!(mode(synced("2026-10-05T20:00:00Z", "2026-10-05T20:00:00Z", "soon")), WindowMode::Full, "an unreadable far edge");
    }

    #[test]
    fn the_state_advances_only_after_a_fetch_that_finished() {
        let prev = synced("2026-09-29T20:00:00Z", "2026-10-01T20:00:00Z", "2026-12-30");
        let now = at("2026-10-02T20:00:00Z");
        let started = now.timestamp();

        let inc = plan_window_fetch(Some(&prev), now);
        assert_eq!(
            next_window_sync(Some(&prev), &inc, true, started),
            Some(WindowSync { version: WINDOW_SYNC_VERSION, full_at: prev.full_at, synced_at: started, through: "2026-12-31".into() }),
            "an incremental run moves the mark and the far edge, never the full-fetch time"
        );
        let full = plan_window_fetch(None, now);
        assert_eq!(
            next_window_sync(None, &full, true, started),
            Some(WindowSync { version: WINDOW_SYNC_VERSION, full_at: started, synced_at: started, through: "2026-12-31".into() })
        );
        // Stopped early (a 429, the daily limit, an error, the cap) → nothing written: the next run
        // asks again from the same point instead of skipping what this one missed.
        assert_eq!(next_window_sync(Some(&prev), &inc, false, started), None);
        assert_eq!(next_window_sync(None, &full, false, started), None);
    }

    #[test]
    fn candidates_are_every_monitored_series_unowned_row_dated_inside_the_window() {
        let today = Utc::now().date_naive();
        let d = |n: i64| Some(today + chrono::Duration::days(n));
        let (from, to) = window_bounds(today);
        let mut xmen = rec("x", "X-Men", "Marvel", 2024, "COMICVINE", Some("160511"), None);
        xmen.cover_url = Some("https://cv/x-men.jpg".into());
        let mut council = rec("q", "Quiet Council", "Marvel", 2024, "METRON", Some("9000"), None);
        council.monitored = false;
        let series = vec![xmen, council];
        let mut issues: HashMap<String, Vec<IssueRec>> = HashMap::new();
        issues.insert("x".into(), vec![
            dated("soon", "6", None, d(20), Some("/app/covers/x6.jpg")),     // not out yet; a cached (local) cover → the series cover
            dated("out", "5", None, d(-5), Some("https://metron/x5.jpg")),   // out last week
            dated("twin", "005", None, d(-5), None),                         // the same number again → one candidate
            dated("owned", "4", Some("/lib/X-Men 004.cbz"), d(-3), None),    // on disk
            dated("old", "1", None, d(-15), None),                           // left the window
            dated("far", "9", None, d(91), None),                            // not in it yet
            dated("undated", "10", None, None, None),                        // no date → not the window's
            dated("trade", "21", None, d(10), None),                         // reprinted in an owned trade
            dated("edge-past", "2", None, d(-14), None),                     // both edges are inside
            dated("edge-far", "8", None, d(90), None),
        ]);
        issues.insert("q".into(), vec![dated("qc", "1", None, d(3), None)]); // not monitored
        let coverage: HashMap<String, Vec<String>> = [("x".to_string(), vec!["21".to_string()])].into_iter().collect();

        let got = window_candidates(&series, &issues, &coverage, from, to);

        let summary: Vec<(&str, bool, bool, &str)> = got.iter()
            .map(|c| (c.search_name.as_str(), c.is_released, c.has_date, c.image_url.as_deref().unwrap_or(""))).collect();
        assert_eq!(summary, vec![
            ("X-Men #2", true, true, "https://cv/x-men.jpg"),
            ("X-Men #5", true, true, "https://metron/x5.jpg"),
            ("X-Men #6", false, true, "https://cv/x-men.jpg"),
            ("X-Men #8", false, true, "https://cv/x-men.jpg"),
        ], "in date order; #4 owned, #21 covered, #1/#9/#10 outside the window, #005 is #5, the unmonitored series wants nothing");
        let first = &got[0];
        assert_eq!(
            (first.volume_id.as_str(), first.metadata_source.as_str(), first.issue_number.as_str(), first.publisher.as_str()),
            ("160511", "COMICVINE", "2", "Marvel")
        );
        assert_eq!(first.issue_year, (today - chrono::Duration::days(14)).format("%Y").to_string());
    }

    #[test]
    fn strays_dated_inside_the_window_count_as_seen() {
        let today = Utc::now().date_naive();
        let d = |n: i64| Some(today + chrono::Duration::days(n));
        let (from, to) = window_bounds(today);
        let strays: StrayMap = [("100", "i100", "x"), ("200", "i200", "x"), ("300", "i300", "x"), ("400", "i400", "gone")]
            .iter()
            .map(|(m, i, s)| (m.to_string(), StraySkeleton { issue_id: i.to_string(), series_id: s.to_string(), number: "1".into() }))
            .collect();
        let mut issues: HashMap<String, Vec<IssueRec>> = HashMap::new();
        issues.insert("x".into(), vec![
            dated("i100", "1", None, d(30), None),   // inside → the fetch that last returned it matched it
            dated("i200", "2", None, d(-40), None),  // left the window → the audit's to check
            dated("i300", "3", None, None, None),    // no date → the audit's to check
        ]);

        let mut seen: Vec<String> = strays_dated_in_window(&strays, &issues, from, to).into_iter().collect();
        seen.sort();

        assert_eq!(seen, vec!["100".to_string()]);
    }

    #[tokio::test]
    async fn the_window_state_round_trips_and_an_unreadable_value_starts_over() {
        let db = fixture("window_state").await;
        assert_eq!(load_window_sync(&db).await, None, "no setting yet → a full fetch");

        let state = synced("2026-09-29T20:00:00Z", "2026-09-30T20:00:00Z", "2026-12-29");
        save_window_sync(&db, &state).await;
        assert_eq!(load_window_sync(&db).await, Some(state));
        let raw: String = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'monitor_metron_window'"#).fetch_one(&db.pool).await.unwrap();
        assert!(raw.contains(r#""fullAt""#) && raw.contains(r#""syncedAt""#), "camelCase like the other shared settings: {}", raw);

        sqlx::query(r#"UPDATE "SystemSetting" SET value = 'not json' WHERE key = 'monitor_metron_window'"#).execute(&db.pool).await.unwrap();
        assert_eq!(load_window_sync(&db).await, None, "an unreadable value starts over rather than failing the run");
    }

    /// Metron credentials plus a shared 429 block an hour long: metron_client refuses any request the
    /// run makes before sending it, so these runs never reach the network.
    async fn with_metron_blocked(db: &Db) {
        let until = Utc::now().timestamp_millis() + 3_600_000;
        for (key, value) in [
            ("metron_user", "lab".to_string()),
            ("metron_pass", "secret".to_string()),
            ("metron_rate_status", format!(r#"{{"blockedUntil":{}}}"#, until)),
        ] {
            sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2)"#).bind(key).bind(value).execute(&db.pool).await.unwrap();
        }
    }

    #[tokio::test]
    async fn an_install_that_monitors_nothing_never_asks_metron() {
        let db = fixture("unmonitored").await;
        with_metron_blocked(&db).await;
        insert_series(&db, "s1", "Saga", "Image", 2012, "4000", "METRON", 0, None).await;

        let out = run_series_monitor(db.clone()).await.unwrap();

        assert!(out.notes.iter().any(|n| n.contains("Nothing is monitored")), "{:?}", out.notes);
        assert!(!out.notes.iter().any(|n| n.contains("Metron Oracle")), "no fetch was attempted: {:?}", out.notes);
        assert_eq!(out.metron_fetched, 0);
        assert!(out.candidates.is_empty());
    }

    #[tokio::test]
    async fn a_refused_fetch_still_wants_the_windows_issues_and_keeps_the_old_mark() {
        let db = fixture("refused").await;
        with_metron_blocked(&db).await;
        insert_series(&db, "s1", "Saga", "Image", 2012, "4000", "METRON", 1, None).await;
        let soon = (Utc::now().date_naive() + chrono::Duration::days(12)).format("%Y-%m-%d").to_string();
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, "filePath", "releaseDate", "metadataId", "metadataSource") VALUES ('i67', 's1', '67', NULL, $1, '180000', 'METRON')"#)
            .bind(&soon).execute(&db.pool).await.unwrap();

        let out = run_series_monitor(db.clone()).await.unwrap();

        assert!(out.notes.iter().any(|n| n.contains("Metron Oracle failed")), "{:?}", out.notes);
        assert_eq!(
            out.candidates.iter().map(|c| c.search_name.as_str()).collect::<Vec<_>>(), vec!["Saga #67"],
            "an upcoming issue that didn't change is still wanted — from the local row"
        );
        assert!(!out.candidates[0].is_released);
        assert!(!out.notes.iter().any(|n| n.contains("#208 audit")), "an in-window stray costs the audit nothing: {:?}", out.notes);
        assert_eq!(load_window_sync(&db).await, None, "a fetch that didn't finish writes no state");
    }

    // ==== Calendar fix B (beta.041): without Metron credentials Phase 1 never ran, and its last step — the
    // window's candidates from the local rows — with it. Phase 2 reaches only the 25 least-recently-checked
    // ComicVine series a run, so an issue already on the Calendar waited for the rotation to come round to its
    // series. The same local pass now runs after Phase 2 whenever Phase 1 didn't.

    fn cand(volume: &str, number: &str) -> MonitorCandidate {
        MonitorCandidate {
            volume_id: volume.into(), metadata_source: "COMICVINE".into(), search_name: format!("V{} #{}", volume, number),
            issue_number: number.into(), issue_year: "2026".into(), is_released: true, has_date: true,
            publisher: "Marvel".into(), is_manga: false, image_url: None,
        }
    }

    #[test]
    fn the_local_pass_adds_only_the_issues_no_earlier_phase_sent() {
        let mut got = vec![cand("160511", "5")];

        let added = extend_new_candidates(&mut got, vec![cand("160511", "005"), cand("160511", "6"), cand("999", "5")]);

        assert_eq!(added, 2);
        assert_eq!(
            got.iter().map(|c| (c.volume_id.as_str(), c.issue_number.as_str())).collect::<Vec<_>>(),
            vec![("160511", "5"), ("160511", "6"), ("999", "5")],
            "#005 is #5 of the same volume, sent already; another volume's #5 is its own issue"
        );
    }

    /// A ComicVine-sourced row of `series_id` released `days` from today (negative = already out).
    async fn dated_issue(db: &Db, id: &str, series_id: &str, num: &str, path: Option<&str>, days: i64) {
        let date = (Utc::now().date_naive() + chrono::Duration::days(days)).format("%Y-%m-%d").to_string();
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, "filePath", "releaseDate", "metadataId", "metadataSource") VALUES ($1, $2, $3, $4, $5, $6, 'COMICVINE')"#)
            .bind(id).bind(series_id).bind(num).bind(path).bind(&date).bind(format!("cv_{}", id))
            .execute(&db.pool).await.unwrap();
    }

    #[tokio::test]
    async fn without_metron_the_monitored_series_own_rows_in_the_window_are_wanted() {
        // No Metron credentials and no ComicVine key: Phase 1 and Phase 2 both skip, nothing touches the network.
        let db = fixture("local_window").await;
        insert_series(&db, "s1", "Saga", "Image", 2012, "4000", "COMICVINE", 1, None).await;
        insert_series(&db, "s2", "Paper Girls", "Image", 2015, "5000", "COMICVINE", 0, None).await;
        dated_issue(&db, "out", "s1", "61", None, -3).await;                          // out three days ago
        dated_issue(&db, "soon", "s1", "62", None, 10).await;                         // out in ten days
        dated_issue(&db, "old", "s1", "40", None, -20).await;                         // left the window
        dated_issue(&db, "owned", "s1", "60", Some("/lib/Saga 060 (2022).cbz"), -10).await; // on disk
        dated_issue(&db, "unmon", "s2", "1", None, -3).await;                         // not monitored

        let out = run_series_monitor(db.clone()).await.unwrap();

        assert_eq!(
            out.candidates.iter().map(|c| (c.search_name.as_str(), c.is_released, c.volume_id.as_str())).collect::<Vec<_>>(),
            vec![("Saga #61", true, "4000"), ("Saga #62", false, "4000")],
            "the released one is searched now, the upcoming one waits as UNRELEASED - as on a Metron install"
        );
        assert!(out.notes.iter().any(|n| n.starts_with("[Local] 2 issue(s) of monitored series")), "{:?}", out.notes);
        assert_eq!(out.metron_fetched, 0);
    }

    #[tokio::test]
    async fn with_metron_the_window_is_phase_1s_and_each_issue_comes_once() {
        let db = fixture("local_window_metron").await;
        with_metron_blocked(&db).await;
        insert_series(&db, "s1", "Saga", "Image", 2012, "4000", "COMICVINE", 1, None).await;
        dated_issue(&db, "out", "s1", "61", None, -3).await;

        let out = run_series_monitor(db.clone()).await.unwrap();

        assert_eq!(out.candidates.iter().map(|c| c.search_name.as_str()).collect::<Vec<_>>(), vec!["Saga #61"]);
        assert!(!out.notes.iter().any(|n| n.starts_with("[Local]")), "Phase 1 already sent the window: {:?}", out.notes);
    }

    #[test]
    fn jstr_renders_strings_and_numbers() {
        assert_eq!(jstr(Some(&serde_json::json!("5"))), Some("5".to_string()));
        assert_eq!(jstr(Some(&serde_json::json!(7))), Some("7".to_string()));
        assert_eq!(jstr(Some(&serde_json::json!(""))), None);
        assert_eq!(jstr(Some(&serde_json::Value::Null)), None);
        assert_eq!(jstr(None), None);
    }

    // beta.025: Phase 2 stops at a ComicVine rate limit (marking it), and pauses after a series that
    // failed as after one that worked.
    #[tokio::test]
    async fn phase2_stops_at_a_rate_limit_and_pauses_after_a_failed_series() {
        use axum::{extract::Query, http::StatusCode, routing::get, Router};
        use std::sync::{Arc, Mutex};
        use std::time::Instant;

        let asked: Arc<Mutex<Vec<(String, Instant)>>> = Arc::default();
        let log = asked.clone();
        let app = Router::new().route("/api/issues/", get(move |Query(q): Query<HashMap<String, String>>| {
            let log = log.clone();
            async move {
                let filter = q.get("filter").cloned().unwrap_or_default();
                log.lock().unwrap().push((filter.clone(), Instant::now()));
                let status = if filter == "volume:111" { 500 } else { 420 };
                (StatusCode::from_u16(status).unwrap(), "{}")
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let db = fixture("cv_limit").await;
        sqlx::query(r#"ALTER TABLE "Series" ADD COLUMN "updatedAt" INTEGER"#).execute(&db.pool).await.unwrap();
        for (i, (id, cv)) in [("s1", "111"), ("s2", "222"), ("s3", "333")].iter().enumerate() {
            insert_series(&db, id, id, "DC", 2020, cv, "COMICVINE", 1, None).await;
            sqlx::query(r#"UPDATE "Series" SET "updatedAt" = $1 WHERE id = $2"#).bind(i as i64 + 1).bind(*id).execute(&db.pool).await.unwrap();
        }

        let (mut issues, coverage, mut skeletons, mut candidates) = (HashMap::new(), HashMap::new(), 0, Vec::new());
        let err = phase2_comicvine(&db, &Client::new(), &base, "KEY", &mut issues, &coverage, &mut skeletons, &mut candidates)
            .await.unwrap_err().to_string();

        assert_eq!(err, "ComicVine rate limited (429/420) on the Series Monitor's issues fetch");
        let asked = asked.lock().unwrap().clone();
        // The third series is never asked.
        assert_eq!(asked.iter().map(|(f, _)| f.as_str()).collect::<Vec<_>>(), ["volume:111", "volume:222"]);
        assert!(asked[1].1 - asked[0].1 >= std::time::Duration::from_millis(1900), "no pause after the failed series");
        let flag: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'cv_rate_limit_time'"#)
            .fetch_optional(&db.pool).await.unwrap();
        assert!(flag.is_some(), "the rate limit is marked");
        // Neither the failed series nor the ones not reached moved back in the rotation.
        let order: Vec<i64> = sqlx::query_scalar(r#"SELECT "updatedAt" FROM "Series" ORDER BY id"#).fetch_all(&db.pool).await.unwrap();
        assert_eq!(order, [1, 2, 3]);
    }

    // beta.026: a date the monitor moves onto a row it found follows the sync's rule.
    async fn release_date_of(db: &Db, id: &str) -> Option<String> {
        sqlx::query_scalar(r#"SELECT "releaseDate" FROM "Issue" WHERE id = $1"#).bind(id).fetch_one(&db.pool).await.unwrap()
    }

    async fn dated_rows(db: &Db) {
        insert_series(db, "s1", "Saga", "Image", 2012, "900", "METRON", 1, None).await;
        insert_issue(db, "filed", "s1", "1", Some("/lib/Saga 001.cbz"), 0, None, None, Some("m1"), Some("METRON")).await;
        insert_issue(db, "filed_blank", "s1", "2", Some("/lib/Saga 002.cbz"), 0, None, None, Some("m2"), Some("METRON")).await;
        insert_issue(db, "skeleton", "s1", "3", None, 0, None, None, Some("m3"), Some("METRON")).await;
        insert_issue(db, "locked", "s1", "4", None, 0, None, None, Some("m4"), Some("METRON")).await;
        for (id, date) in [("filed", Some("2017-06-30")), ("filed_blank", None), ("skeleton", Some("2017-07-01")), ("locked", Some("2017-07-02"))] {
            sqlx::query(r#"UPDATE "Issue" SET "releaseDate" = $1 WHERE id = $2"#).bind(date).bind(id).execute(&db.pool).await.unwrap();
        }
        sqlx::query(r#"UPDATE "Issue" SET "hasCustomMetadata" = 1 WHERE id = 'locked'"#).execute(&db.pool).await.unwrap();
    }

    #[tokio::test]
    async fn a_moved_date_keeps_a_filed_issues_own_date_and_a_hand_edited_one() {
        let db = fixture("dates_priority").await;
        dated_rows(&db).await;
        sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('file_metadata_priority', 'true')"#).execute(&db.pool).await.unwrap();

        let wrote: Vec<bool> = move_dates_to_april(&db, ["filed", "filed_blank", "skeleton", "locked"]).await;

        assert_eq!(wrote, [false, true, true, false]);
        assert_eq!(release_date_of(&db, "filed").await.as_deref(), Some("2017-06-30"), "the cover date read from the file stays");
        assert_eq!(release_date_of(&db, "filed_blank").await.as_deref(), Some("2017-04-19"), "a blank is still filled");
        assert_eq!(release_date_of(&db, "skeleton").await.as_deref(), Some("2017-04-19"), "a placeholder moves on the calendar");
        assert_eq!(release_date_of(&db, "locked").await.as_deref(), Some("2017-07-02"), "a hand-edited issue keeps its date");
    }

    #[tokio::test]
    async fn with_file_priority_off_a_filed_issue_takes_the_providers_date_as_before() {
        let db = fixture("dates_open").await;
        dated_rows(&db).await;

        let wrote: Vec<bool> = move_dates_to_april(&db, ["filed", "skeleton", "locked"]).await;

        assert_eq!(wrote, [true, true, false]);
        assert_eq!(release_date_of(&db, "filed").await.as_deref(), Some("2017-04-19"));
        assert_eq!(release_date_of(&db, "locked").await.as_deref(), Some("2017-07-02"));
    }

    /// Moves each row's date to 2017-04-19, one after another; what each call said it did.
    async fn move_dates_to_april<const N: usize>(db: &Db, ids: [&str; N]) -> Vec<bool> {
        let mut out = Vec::new();
        for id in ids {
            out.push(update_skeleton_release_date(db, id, "2017-04-19").await);
        }
        out
    }
}
