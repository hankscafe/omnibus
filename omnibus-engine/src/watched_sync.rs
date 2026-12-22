use anyhow::Result;
use crate::db::Db;
use serde::Deserialize;
use sqlx::Row;
use std::path::{Path, PathBuf};
use tokio::task::JoinSet;
use regex::Regex;
use std::sync::{Mutex, MutexGuard, OnceLock};
use crate::naming::{self, IssuePadding, NamingInput};

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "PascalCase")]
struct ComicInfo {
    title: Option<String>,
    series: Option<String>,
    number: Option<String>,
    year: Option<i32>,
    #[serde(default)]
    month: Option<i32>,
    #[serde(default)]
    day: Option<i32>,
    #[serde(default)]
    volume: Option<String>,
    // #203: <Format> is one of the annual-domain signals (annual_flag_for_signals).
    #[serde(default)]
    format: Option<String>,
    publisher: Option<String>,
    manga: Option<String>,
    #[serde(default)]
    universe: Option<String>,
    #[serde(default)]
    series_group: Option<String>,
    #[serde(default)]
    imprint: Option<String>,
    #[serde(default)]
    writer: Option<String>,
    #[serde(default)]
    penciller: Option<String>,
    #[serde(default)]
    characters: Option<String>,
    #[serde(default)]
    web: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    comic_vine_volume_id: Option<String>,
    #[serde(default)]
    metron_id: Option<String>,
    #[serde(default)]
    comic_vine_issue_id: Option<String>,
    #[serde(default)]
    metron_issue_id: Option<String>,
}

struct PreProcessedFile {
    original_path: PathBuf,
    working_path: PathBuf,
    meta: Option<ComicInfo>,
}

/// `4050-(\d+)` — the numeric ComicVine VOLUME id inside an embedded `/volume/4050-<id>/` Web URL.
fn re_cv_volume() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"4050-(\d+)").unwrap())
}

/// `/series/(\d+)` — the numeric Metron SERIES id inside an embedded `/series/<id>/` Web URL.
fn re_metron_series() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"/series/(\d+)").unwrap())
}

/// `4000-(\d+)` — the numeric ComicVine ISSUE id inside an embedded `/issue/4000-<id>/` Web URL.
fn re_cv_issue() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"4000-(\d+)").unwrap())
}

/// `/issue/(\d+)` — the numeric Metron ISSUE id inside an embedded `/issue/<id>/` Web URL.
fn re_metron_issue() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"/issue/(\d+)").unwrap())
}

// ==========================================
// ONE SWEEP AT A TIME
// ==========================================
// Three things trigger a sweep: the schedule, the importer after it routes a batch pack here, and
// an admin's Run now. A sweep converting big packs can outlast the next trigger, and two sweeps
// over one folder race each other's moves and imports (#240). A trigger that lands mid-sweep is
// folded into ONE more sweep after the running one - its files may have arrived after the running
// sweep listed the folder, so dropping it would leave them for the next scheduled run.

struct SweepState {
    running: bool,
    rerun: bool,
}

/// Admits one watched-folder sweep at a time; see [`spawn_exclusive`].
pub(crate) struct SweepGate(Mutex<SweepState>);

/// The gate every watched-folder trigger goes through.
pub(crate) static WATCHED_SWEEP: SweepGate = SweepGate::new();

impl SweepGate {
    pub(crate) const fn new() -> Self {
        SweepGate(Mutex::new(SweepState { running: false, rerun: false }))
    }

    fn state(&self) -> MutexGuard<'_, SweepState> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Claims the gate, or None when a sweep is running - which then sweeps once more.
    fn try_acquire(&'static self) -> Option<SweepClaim> {
        let mut s = self.state();
        if s.running {
            s.rerun = true;
            None
        } else {
            s.running = true;
            Some(SweepClaim { gate: self, released: false })
        }
    }
}

/// The running sweep's hold on its gate; dropping it (a panicked sweep included) opens the gate.
struct SweepClaim {
    gate: &'static SweepGate,
    released: bool,
}

impl SweepClaim {
    /// After a sweep: true when a trigger landed during it (sweep again, still holding the gate);
    /// false opens the gate under the same lock, so no trigger can slip in between unseen.
    fn rerun_requested(&mut self) -> bool {
        let mut s = self.gate.state();
        if s.rerun {
            s.rerun = false;
            true
        } else {
            s.running = false;
            self.released = true;
            false
        }
    }
}

impl Drop for SweepClaim {
    fn drop(&mut self) {
        if !self.released {
            let mut s = self.gate.state();
            s.running = false;
            s.rerun = false;
        }
    }
}

/// Runs `sweep` on a background task unless one is already running on `gate`; None means this
/// trigger was folded into one more sweep after the running one.
pub(crate) fn spawn_exclusive<F, Fut>(gate: &'static SweepGate, sweep: F) -> Option<tokio::task::JoinHandle<()>>
where
    F: Fn() -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let mut claim = gate.try_acquire()?;
    Some(tokio::spawn(async move {
        loop {
            sweep().await;
            if !claim.rerun_requested() {
                break;
            }
            log::info!("[Watched Sync] Sweeping again for the trigger that arrived during the last sweep.");
        }
    }))
}

pub async fn process_watched_folder(db: Db) -> Result<(i32, i32, String)> {
    let watched_dir = std::env::var("OMNIBUS_WATCHED_DIR").unwrap_or_else(|_| "/watched".to_string());
    let unmatched_dir = std::env::var("OMNIBUS_AWAITING_MATCH_DIR").unwrap_or_else(|_| "/unmatched".to_string());
    sweep_folders(db, watched_dir, unmatched_dir).await
}

/// Every comic file in the watched folder (hidden entries skipped), plus the other files it skipped.
/// A folder that can't be read fails the sweep.
fn watched_comic_files(watched_dir: &Path) -> Result<(Vec<PathBuf>, Vec<PathBuf>)> {
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    for entry in crate::walk::parallel(watched_dir) {
        let path = entry?.path();
        if path.is_file() {
            let ext = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
            if matches!(ext.as_str(), "cbz" | "cbr" | "zip" | "rar" | "cb7" | "epub") {
                files.push(path);
            } else {
                skipped.push(path);
            }
        }
    }
    Ok((files, skipped))
}

/// How many skipped-file names the summary line lists.
const SKIPPED_NAMES_SHOWN: usize = 5;

fn escape_log_text(value: &str) -> String {
    let mut escaped = String::new();
    for ch in value.chars() {
        if ch.is_control() || matches!(ch, '\\' | '\u{2028}' | '\u{2029}') {
            escaped.extend(ch.escape_debug());
        } else {
            escaped.push(ch);
        }
    }
    escaped
}

/// #290: one line per sweep for the files it can't import, or `None` when nothing was skipped.
fn skipped_summary(skipped: &[PathBuf]) -> Option<String> {
    if skipped.is_empty() {
        return None;
    }
    let mut counts = std::collections::BTreeMap::<String, usize>::new();
    for path in skipped {
        let ext = path.extension()
            .filter(|ext| !ext.is_empty())
            .map(|ext| ext.to_string_lossy().to_lowercase())
            .unwrap_or_else(|| "no extension".to_string());
        *counts.entry(ext).or_default() += 1;
    }
    let counts = counts.iter()
        .map(|(ext, n)| format!("{}: {n}", escape_log_text(ext)))
        .collect::<Vec<_>>()
        .join(", ");
    let mut names = skipped.iter()
        .take(SKIPPED_NAMES_SHOWN)
        .map(|path| escape_log_text(&path.file_name().unwrap_or_default().to_string_lossy()))
        .collect::<Vec<_>>()
        .join(", ");
    if skipped.len() > SKIPPED_NAMES_SHOWN {
        names.push_str(&format!(" and {} more", skipped.len() - SKIPPED_NAMES_SHOWN));
    }
    let noun = if skipped.len() == 1 { "file" } else { "files" };
    Some(format!("Skipped {} unsupported {noun} in the watched folder ({counts}): {names}", skipped.len()))
}

async fn sweep_folders(db: Db, watched_dir: String, unmatched_dir: String) -> Result<(i32, i32, String)> {
    std::fs::create_dir_all(&watched_dir)?;
    std::fs::create_dir_all(&unmatched_dir)?;

    let (files_to_process, skipped) = watched_comic_files(Path::new(&watched_dir))?;
    if let Some(line) = skipped_summary(&skipped) {
        log::info!("[Watched Sync] {}", line);
    }

    if files_to_process.is_empty() {
        return Ok((0, 0, "No files found in watched folder.".to_string()));
    }

    // #261: a file parked in unmatched must never be swept again. With unmatched the watched folder
    // (one host folder mounted at both paths counts) or inside it, every file this sweep can't
    // import comes back on the next run - 1.4.9 renamed it "(copy 1)" each time, and the cross-mount
    // move before that deleted it. Nothing is converted, moved or imported until the folders differ.
    if probe_reaches(Path::new(&watched_dir), Path::new(&unmatched_dir)) {
        anyhow::bail!(
            "The unmatched folder ({}) is the watched folder ({}) or inside it, so every file parked there would be swept again. Nothing was imported. Give unmatched a folder of its own: point OMNIBUS_AWAITING_MATCH_DIR at a different host folder than the watched one.",
            unmatched_dir,
            watched_dir
        );
    }

    // ==========================================
    // PHASE 1: PARALLEL FILE I/O & CONVERSION
    // ==========================================
    let cfg = crate::engine_config::EngineConfig::load(&db.pool).await;
    // Auto-Convert CBR/RAR to CBZ (Settings → Library & Files), read once per sweep. Off, a RAR or 7z
    // is filed as it is and read natively, like the importer does.
    let auto_convert = crate::converter::auto_convert_settings(&db.pool).await.is_some();
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(cfg.convert_workers));
    let mut join_set = JoinSet::new();

    for path in files_to_process {
        let sem = sem.clone();
        join_set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            tokio::task::spawn_blocking(move || {
                let mut working_path = path.clone();
                let ext = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();

                // #276: a .cbz that is really a RAR or 7z converts like a .cb7, under its own name, so
                // the library gets a real .cbz. A file that isn't converted keeps its ComicInfo.xml
                // all the same: it is read from the RAR or 7z below.
                if ext == "cbr" || ext == "rar" || ext == "cb7" || crate::converter::disguised_archive_kind(&path).is_some() {
                    if !auto_convert {
                        log::info!("[Watched Sync] Auto-Convert is off - keeping {:?} as it is (read natively).", path.file_name().unwrap_or_default());
                    } else {
                        match crate::converter::convert_cbr_to_cbz(&path) {
                            Ok(new_path) => working_path = new_path,
                            Err(e) => log::warn!("[Watched Sync] Could not convert {:?} to .cbz ({e}) - filing it as it is.", path.file_name().unwrap_or_default()),
                        }
                    }
                }

                let meta = extract_comicinfo(&working_path);
                PreProcessedFile { original_path: path, working_path, meta }
            })
            .await
            .ok()
        });
    }

    let mut preprocessed_files = Vec::new();
    while let Some(res) = join_set.join_next().await {
        if let Ok(Some(file_data)) = res {
            preprocessed_files.push(file_data);
        }
    }

    // ==========================================
    // PHASE 2: SEQUENTIAL DATABASE ROUTING
    // ==========================================
    let settings: Vec<(String, String)> = sqlx::query(r#"SELECT key, value FROM "SystemSetting""#)
        .fetch_all(&db.pool)
        .await?
        .into_iter()
        .map(|row| (row.get("key"), row.get("value")))
        .collect();
    let naming_settings = WatchedNaming::from_settings(settings.iter().map(|(k, v)| (k.as_str(), v.as_str())));

    // Bool columns are CAST for the Any driver — SQLite's BOOLEAN decltype has no mapping.
    let libraries = sqlx::query(r#"SELECT id, path, CAST("isDefault" AS INTEGER) AS "isDefault", CAST("isManga" AS INTEGER) AS "isManga" FROM "Library""#).fetch_all(&db.pool).await?;
    if libraries.is_empty() {
        anyhow::bail!("No libraries configured in the database!");
    }

    // Manga-detection waterfall inputs, loaded once per job (parity with the scanner): publisher
    // lists + a shared HTTP client for the AniList fallback. Used only for NEW series whose ComicInfo
    // <Manga> tag didn't already settle it.
    let (manga_pubs, western_pubs) = crate::manga_detector::get_detector_settings(&db.pool).await;
    let manga_http = reqwest::Client::new();

    let mut success_count = 0;
    let mut unmatched_count = 0;
    let mut synced_series_ids = std::collections::HashSet::new();

    for file_data in preprocessed_files {
        // #240 PR B: the import handoff is keyed on the file AS IT WAS HANDED OVER, so it is
        // recorded against the original name — the CBR→CBZ conversion above must not move the key.
        let handoff_path = file_data.original_path.clone();
        let path = file_data.working_path;
        
        if let Some(info) = file_data.meta {
            if info.series.is_none() {
                if park_to_unmatched(&db, &watched_dir, &handoff_path, &path, &unmatched_dir).await {
                    unmatched_count += 1;
                }
                continue;
            }

            let series_name = info.series.clone().unwrap_or_else(|| "Unknown".to_string());
            let publisher = info.publisher.clone().unwrap_or_else(|| "Other".to_string());
            // ComicInfo <Volume> usually holds the start year; fall back to <Year> (parity with
            // parseComicInfo / metadata-extractor.ts). 0 means "unknown" — rendered as "" in the
            // naming patterns below so an empty (year) is cleaned up rather than printed as "0".
            let year = info.volume.as_deref()
                .and_then(|v| v.trim().parse::<i32>().ok())
                .filter(|y| *y != 0)
                .or_else(|| info.year.filter(|y| *y != 0))
                .unwrap_or(0);
            let issue_num = info.number.clone().unwrap_or_else(|| "1".to_string());
            // #203: annual domain flag from the file's own signals (Format / Number shape / the
            // ORIGINAL filename — checked before any rename). The number keeps its ComicInfo-only
            // contract above; the flag rides beside it into dedupe + the row.
            let source_file_name = path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            let is_annual = crate::scanner::annual_flag_for_signals(info.format.as_deref(), info.number.as_deref(), &source_file_name);
            
            let manga_str = info.manga.as_deref().unwrap_or("").to_lowercase();
            let mut is_manga = manga_str == "yes" || manga_str == "yesandrighttoleft";

            // Resolve the provider source + NUMERIC series ID. Prefer the dedicated ID tags Omnibus
            // embeds (ComicVineVolumeId / MetronId); fall back to the numeric id inside the <Web> URL
            // (comicvine .../volume/4050-<id>/ or metron .../series/<id>/). A file with no resolvable
            // numeric series ID stays LOCAL and is routed to /unmatched below for a human to match —
            // mirroring Node's `if (meta.metadataId && meta.series)` import gate — instead of being
            // imported as MATCHED under a random UUID (which corrupts downstream metadata sync).
            let only_digits = |s: &str| -> Option<String> {
                let t = s.trim();
                if !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()) { Some(t.to_string()) } else { None }
            };
            let web = info.web.as_deref().unwrap_or("");
            let cv_id = info.comic_vine_volume_id.as_deref().and_then(only_digits).or_else(|| {
                if web.contains("comicvine.gamespot.com") {
                    re_cv_volume().captures(web).and_then(|c| c.get(1)).map(|m| m.as_str().to_string())
                } else {
                    None
                }
            });
            let metron_id = info.metron_id.as_deref().and_then(only_digits).or_else(|| {
                if web.contains("metron.cloud") {
                    re_metron_series().captures(web).and_then(|c| c.get(1)).map(|m| m.as_str().to_string())
                } else {
                    None
                }
            });
            let (meta_source, meta_id) = if let Some(id) = cv_id {
                ("COMICVINE".to_string(), id)
            } else if let Some(id) = metron_id {
                ("METRON".to_string(), id)
            } else {
                ("LOCAL".to_string(), String::new())
            };

            // Per-issue provider ID (parity with metadata-extractor.ts + importer.ts): prefer the
            // dedicated ComicVineIssueId/MetronIssueId tags, else the numeric id in the <Web> URL
            // (.../4000-<id>/ for ComicVine, metron.cloud/issue/<id> for Metron; Metron takes
            // precedence). With a real per-issue id the issue is MATCHED under that id; without one
            // it is imported UNMATCHED under an `unmatched_<uuid>` placeholder so the follow-up
            // metadata sync can match it (Node: matchState = metadataIssueId ? 'MATCHED' : 'UNMATCHED').
            let cv_issue_id = info.comic_vine_issue_id.as_deref().and_then(only_digits).or_else(|| {
                if web.contains("comicvine") {
                    re_cv_issue().captures(web).and_then(|c| c.get(1)).map(|m| m.as_str().to_string())
                } else { None }
            });
            let metron_issue_id = info.metron_issue_id.as_deref().and_then(only_digits).or_else(|| {
                if web.contains("metron.cloud") {
                    re_metron_issue().captures(web).and_then(|c| c.get(1)).map(|m| m.as_str().to_string())
                } else { None }
            });
            let resolved_issue_id = metron_issue_id.clone().or_else(|| cv_issue_id.clone());
            let issue_id_source = if metron_issue_id.is_some() || meta_source == "METRON" { "METRON" } else { "COMICVINE" };

            if meta_source == "LOCAL" || meta_id.is_empty() {
                log::info!("[Watched Sync] '{}' has no ComicVine/Metron ID; routing to unmatched for review.", series_name);
                if park_to_unmatched(&db, &watched_dir, &handoff_path, &path, &unmatched_dir).await {
                    unmatched_count += 1;
                }
                continue;
            }

            // Match an existing series strictly by the (metadataSource, metadataId) unique key, like
            // Node's findUnique. The earlier name+publisher OR clause could merge two distinct series
            // or shadow a real ID match on a stale name collision.
            let existing_series = sqlx::query(
                // isManga is CAST for the Any driver (no SQLite BOOLEAN mapping).
                r#"SELECT id, CAST("isManga" AS INTEGER) AS "isManga", "libraryId", "folderPath", imprint,
                          CAST("hasCustomMetadata" AS INTEGER) AS "hasCustomMetadata" FROM "Series"
                   WHERE "metadataSource" = $1 AND "metadataId" = $2"#
            )
            .bind(&meta_source).bind(&meta_id)
            .fetch_optional(&db.pool).await?;

            let had_existing_series = existing_series.is_some();
            let mut existing_imprint: Option<String> = None;
            let mut existing_has_custom_metadata = false;
            let series_id: String;
            let target_lib_id: String;
            let dest_folder: PathBuf;

            if let Some(series_row) = existing_series {
                series_id = series_row.get("id");
                is_manga = series_row.get::<i64, _>("isManga") != 0;
                target_lib_id = series_row.get("libraryId");
                dest_folder = PathBuf::from(series_row.get::<String, _>("folderPath"));
                existing_imprint = series_row.try_get("imprint").unwrap_or(None);
                existing_has_custom_metadata = series_row.try_get::<i64, _>("hasCustomMetadata").unwrap_or(0) != 0;
            } else {
                series_id = uuid::Uuid::new_v4().to_string();

                // The ComicInfo <Manga> tag is honored above; for a NEW series that the tag didn't
                // mark as manga, run the full detection waterfall (manga-publisher list → western
                // bypass → AniList) so an untagged manga dropped into /watched is filed correctly
                // instead of landing in the comics library (parity with Node's watched-sync detectManga).
                if !is_manga {
                    is_manga = crate::manga_detector::detect_manga(
                        &manga_http, &db.pool, &series_name, &publisher, year, &manga_pubs, &western_pubs,
                    ).await;
                }

                // Library selection tiers (parity with Node: default+match → any match → first):
                // a matching default library wins, else any library whose isManga matches, else the
                // first library. Without the middle tier a non-default manga library is never chosen.
                let mut fallback_lib_path = String::new();
                let mut fallback_lib_id = String::new();
                for lib in &libraries {
                    let lib_manga: bool = lib.get::<i64, _>("isManga") != 0;
                    let lib_default: bool = lib.get::<i64, _>("isDefault") != 0;
                    if lib_manga == is_manga && lib_default {
                        fallback_lib_path = lib.get("path");
                        fallback_lib_id = lib.get("id");
                        break;
                    }
                }
                if fallback_lib_path.is_empty() {
                    for lib in &libraries {
                        let lib_manga: bool = lib.get::<i64, _>("isManga") != 0;
                        if lib_manga == is_manga {
                            fallback_lib_path = lib.get("path");
                            fallback_lib_id = lib.get("id");
                            break;
                        }
                    }
                }
                if fallback_lib_path.is_empty() {
                    fallback_lib_path = libraries[0].get("path");
                    fallback_lib_id = libraries[0].get("id");
                }

                target_lib_id = fallback_lib_id;
                // naming.rs gives plain segments only; a pattern that would leave the library root
                // (or give no folder at all) is refused and the file sent to unmatched.
                let folder_values = comicinfo_naming(&info, year, info.imprint.clone(), &issue_num, None);
                let Some(segments) = naming::folder_segments(&naming_settings.folder, &folder_values) else {
                    log::warn!("[Watched Sync] The folder pattern \"{}\" gives no folder inside the library for '{}'; routing to unmatched for review.", naming_settings.folder, series_name);
                    if park_to_unmatched(&db, &watched_dir, &handoff_path, &path, &unmatched_dir).await {
                        unmatched_count += 1;
                    }
                    continue;
                };
                dest_folder = segments.iter().fold(PathBuf::from(&fallback_lib_path), |folder, segment| folder.join(segment));
            }

            // #271: a file whose only Annual sign is its <Format> while its ComicInfo carries the issue
            // id of the series' same-number run row IS that run issue — it fills the run's row under
            // the run's name instead of arriving as an annual twin beside it.
            let is_annual = is_annual && !(
                had_existing_series
                    && crate::scanner::annual_by_format_only(info.format.as_deref(), info.number.as_deref(), &source_file_name)
                    && run_holds_issue_id(&db, &series_id, resolved_issue_id.as_deref().map(|id| (issue_id_source, id)), &issue_num).await
            );

            // A curated nonblank Series imprint is authoritative. Otherwise a new or unlocked
            // existing series may adopt the archive's standard ComicInfo value for this import.
            let effective_imprint = resolve_effective_imprint(
                had_existing_series,
                existing_imprint.as_deref(),
                existing_has_custom_metadata,
                info.imprint.as_deref(),
            );
            let imprint_db = if effective_imprint.is_empty() { None } else { Some(effective_imprint.clone()) };
            let should_adopt_imprint = imprint_db.is_some()
                && (!had_existing_series || (!existing_has_custom_metadata && existing_imprint.as_deref().map(str::trim).unwrap_or("").is_empty()));

            // #243: {IssueYear} is this issue's own year, not the series' (`year` above is the
            // Volume-first SERIES year). A series already in the library may hold the issue's row
            // (the monitor's placeholder for a wanted issue) with its release date.
            let issue_release = if had_existing_series {
                issue_release_date(&db, &series_id, &issue_num, is_annual).await
            } else {
                None
            };
            // #203 Phase 1: an annual arriving through the watched folder is named the Mylar way
            // ("Batman Annual #001 (2012)"). Every name goes through naming.rs, so a file lands
            // under the same name whichever door it came through.
            let pattern_to_use = if is_annual {
                crate::renamer::ANNUAL_FILE_PATTERN
            } else if is_manga {
                naming_settings.manga_file.as_str()
            } else {
                naming_settings.file.as_str()
            };
            let file_values = comicinfo_naming(&info, year, Some(effective_imprint.clone()), &issue_num, issue_release);
            let Some(new_filename) = naming::file_name(pattern_to_use, &file_values, naming_settings.padding) else {
                log::warn!("[Watched Sync] The file pattern \"{}\" leaves no name for '{}'; routing to unmatched for review.", pattern_to_use, series_name);
                if park_to_unmatched(&db, &watched_dir, &handoff_path, &path, &unmatched_dir).await { unmatched_count += 1; }
                continue;
            };

            // Never write where the server can't keep it (beta.018 follow-up): the engine runs as root,
            // so a Root Path the server can't use - "C:\Comics" under Docker, a leading space, a typo
            // nothing is mounted at - would be CREATED inside the container and the comic lost on the
            // next image update. The file stays in the watched folder until the path is fixed.
            let target_root: Option<String> = libraries
                .iter()
                .find(|lib| lib.get::<String, _>("id") == target_lib_id)
                .map(|lib| lib.get::<String, _>("path"));
            if let Some(problem) = crate::server_paths::series_folder_problem(&dest_folder, target_root.as_deref()) {
                log::error!(
                    "[Watched Sync] Not importing {:?} for '{}': {} The file stays in the watched folder and is imported on the next sweep after the fix.",
                    path.file_name().unwrap_or_default(),
                    series_name,
                    problem
                );
                continue;
            }

            let _ = std::fs::create_dir_all(&dest_folder);

            // The file's first bytes, not its name, give its extension (parity with the importer's
            // fixMagicNumberSync): a zip is filed as .cbz, a RAR left as it is (Auto-Convert off, or a
            // failed conversion) as .cbr and a 7z as .cb7 - never under a .cbz name, which every
            // ComicInfo.xml write would fail on (#276). An .epub is left as .epub so a renamed EPUB
            // isn't mislabeled as a comic archive.
            let dest_ext = match path.extension().and_then(|e| e.to_str()).map(|e| e.to_lowercase()).as_deref() {
                Some("epub") => "epub",
                _ => crate::converter::signature_comic_ext(&path).unwrap_or("cbz"),
            };
            let final_dest = dest_folder.join(format!("{}.{}", new_filename, dest_ext));

            // #295 (#293's rule at this door): the issue row this file would fill, read BEFORE the
            // move - same number, same annual domain (#203). A row whose file is still on disk keeps
            // it: this file is a second copy and is parked in /unmatched for review, never filed beside
            // it and never moved over a library file of the same name (robust_move replaces its
            // destination). A row whose file is gone takes this one, as before.
            let existing_issue: Option<(String, Option<String>)> = sqlx::query(
                r#"SELECT id, number, CAST("isAnnual" AS INTEGER) AS is_annual, "filePath" FROM "Issue" WHERE "seriesId" = $1"#,
            )
            .bind(&series_id)
            .fetch_all(&db.pool)
            .await
            .unwrap_or_default()
            .iter()
            .find_map(|r| {
                let n: String = r.get("number");
                let row_annual = r.try_get::<i64, _>("is_annual").map(|v| v != 0).unwrap_or(false);
                (row_annual == is_annual && crate::metadata::is_same_issue(&n, &issue_num))
                    .then(|| (r.get::<String, _>("id"), r.try_get::<Option<String>, _>("filePath").unwrap_or(None)))
            });
            if let Some((_, Some(held))) = &existing_issue {
                if Path::new(held).is_file() {
                    log::warn!(
                        "[Watched Sync] {:?} is another copy of '{}' #{}: the library's file {} stays. Parked in unmatched for review.",
                        path.file_name().unwrap_or_default(), series_name, issue_num, held
                    );
                    if park_to_unmatched(&db, &watched_dir, &handoff_path, &path, &unmatched_dir).await { unmatched_count += 1; }
                    continue;
                }
            }
            let existing_issue_id = existing_issue.map(|(id, _)| id);

            if robust_move(&path, &final_dest).is_ok() {
                // Move sibling images (Cover scans) utilizing the original path
                if let Some(parent_dir) = file_data.original_path.parent() {
                    if let Ok(siblings) = std::fs::read_dir(parent_dir) {
                        for sibling in siblings.flatten() {
                            let sib_path = sibling.path();
                            if sib_path.is_file() {
                                let sib_ext = sib_path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
                                if matches!(sib_ext.as_str(), "jpg" | "jpeg" | "png" | "webp") {
                                    let sib_dest = dest_folder.join(sibling.file_name());
                                    let _ = robust_move(&sib_path, &sib_dest);
                                }
                            }
                        }
                    }
                }

                // Raw (un-sanitized) Series Group for DB storage — only set on a fresh insert; an
                // existing series' row is left as it is (upsert_series_row), so its group is never clobbered.
                let series_group_db = info.series_group.clone()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());

                let _ = upsert_series_row(
                    &db, &series_id, &series_name, &publisher, year, &dest_folder.to_string_lossy(),
                    &meta_id, &meta_source, is_manga, series_group_db.as_deref(), &target_lib_id,
                ).await;

                if should_adopt_imprint {
                    if let Some(imprint_value) = imprint_db.as_deref() {
                        let _ = sqlx::query(r#"UPDATE "Series" SET imprint = $1 WHERE id = $2"#)
                            .bind(imprint_value).bind(&series_id).execute(&db.pool).await;
                    }
                }

                let issue_id = uuid::Uuid::new_v4().to_string();

                // Credits parsed from ComicInfo.xml (parity with the main importer).
                let writers_json = split_to_json(info.writer.as_deref());
                let artists_json = split_to_json(info.penciller.as_deref());
                let characters_json = split_to_json(info.characters.as_deref());

                let (issue_meta_id, issue_meta_source, issue_match_state): (String, String, &str) = match &resolved_issue_id {
                    Some(id) => {
                        let src = issue_id_source;
                        // Local-first ingest (discussion #182, parity with the scanner): an id AND
                        // creative credits from the file = enrichment-complete → DEEP_SYNCED, so
                        // opening the imported issue never costs a provider call.
                        let state = if writers_json != "[]" || artists_json != "[]" { "DEEP_SYNCED" } else { "MATCHED" };
                        (id.clone(), src.to_string(), state)
                    }
                    None => (format!("unmatched_{}", uuid::Uuid::new_v4()), "LOCAL".to_string(), "UNMATCHED"),
                };
                log::debug!("[Watched Sync Debug] Issue {} #{} resolved → metadataId={}, source={}, matchState={}", series_name, issue_num, issue_meta_id, issue_meta_source, issue_match_state);
                let issue_title = info.title.clone().unwrap_or_default();
                let issue_summary = info.summary.clone().unwrap_or_default();
                // ISO release date from <Year>/<Month>/<Day> (discussion #182, parity with the
                // scanner) — without it a keyless local-first import never gets calendar dates.
                let release_date = crate::scanner::compose_release_date(info.year, info.month, info.day);
                let file_path_str = final_dest.to_string_lossy().to_string();

                // pageCount feeds OPDS-PSE (pse:count), counted from the file as it was filed: zip,
                // RAR or 7z.
                let count_path = final_dest.clone();
                let page_count = tokio::task::spawn_blocking(move || crate::converter::count_archive_pages(&count_path))
                    .await.ok().flatten().unwrap_or(0);

                // Dedupe: an existing issue with the same number - in the same annual domain (#203),
                // read before the move above - is updated instead of inserting a duplicate.

                // #240 PR B: the id the handoff reports is the issue row this file really landed
                // in — the existing row when that number already had one, the new id otherwise.
                let handoff_issue_id = existing_issue_id.clone().unwrap_or_else(|| issue_id.clone());

                let res = if let Some(eid) = existing_issue_id {
                    sqlx::query(sqlx::AssertSqlSafe(format!(
                        // Preserve already-present data on re-import (parity with importer.ts dedupe):
                        // keep existing non-empty name/description/credits and a real metadataId; only
                        // upgrade metadataSource from LOCAL and matchState from UNMATCHED — never clobber
                        // a richly-matched issue with freshly-parsed (possibly empty) values.
                        // Issue.fileAddedAt (#206 follow-up, importer.ts parity): filling a placeholder
                        // is an arrival; replacing a file the row already had is not.
                        r#"UPDATE "Issue" SET
                               number=$1,
                               status='DOWNLOADED',
                               {stamp},
                               "filePath"=$2,
                               name=COALESCE(NULLIF(name, ''), $3),
                               description=COALESCE(NULLIF(description, ''), $4),
                               "releaseDate"=COALESCE(NULLIF("releaseDate", ''), $13),
                               writers=CASE WHEN writers IS NOT NULL AND writers <> '' AND writers <> '[]' THEN writers ELSE $5 END,
                               artists=CASE WHEN artists IS NOT NULL AND artists <> '' AND artists <> '[]' THEN artists ELSE $6 END,
                               characters=CASE WHEN characters IS NOT NULL AND characters <> '' AND characters <> '[]' THEN characters ELSE $7 END,
                               "metadataId"=CASE WHEN "metadataId" IS NULL OR "metadataId" = '' OR "metadataId" LIKE 'unmatched%' THEN $8 ELSE "metadataId" END,
                               "metadataSource"=CASE WHEN "metadataSource" = 'LOCAL' THEN $9 ELSE "metadataSource" END,
                               "matchState"=CASE WHEN "matchState" = 'UNMATCHED' THEN $10 ELSE "matchState" END,
                               "pageCount"=CASE WHEN $11 > 0 THEN $11 ELSE "pageCount" END
                           WHERE id=$12"#,
                        stamp = crate::file_added::arrival_set(&db)
                    )))
                    .bind(&issue_num).bind(&file_path_str).bind(&issue_title).bind(&issue_summary)
                    .bind(&writers_json).bind(&artists_json).bind(&characters_json)
                    .bind(&issue_meta_id).bind(&issue_meta_source).bind(issue_match_state).bind(page_count).bind(&eid)
                    .bind(&release_date)
                    .execute(&db.pool).await
                } else {
                    sqlx::query(sqlx::AssertSqlSafe(format!(
                        // isAnnual as a SQL literal — the Any-driver bool rule (#203).
                        r#"INSERT INTO "Issue" (id, "seriesId", number, "isAnnual", status, "filePath", name, description, writers, artists, characters, "matchState", "metadataId", "metadataSource", "pageCount", "releaseDate", "fileAddedAt", "createdAt")
                           VALUES ($1, $2, $3, {annual}, 'DOWNLOADED', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, {now}, {now})"#,
                        annual = if is_annual { "true" } else { "false" },
                        now = db.now_expr()
                    )))
                    .bind(&issue_id).bind(&series_id).bind(&issue_num).bind(&file_path_str)
                    .bind(&issue_title).bind(&issue_summary)
                    .bind(&writers_json).bind(&artists_json).bind(&characters_json)
                    .bind(issue_match_state).bind(&issue_meta_id).bind(&issue_meta_source).bind(page_count)
                    .bind(&release_date)
                    .execute(&db.pool).await
                };

                if let Err(e) = res {
                    log::error!("[Watched Sync] Failed to upsert issue {:?}: {:?}", final_dest.file_name(), e);
                    // #240 PR B: the sweep did handle the file — it just could not become a library
                    // issue. Recorded as unmatched so the batch settles instead of waiting on a row
                    // that nothing will ever close; the health check still flags the request.
                    record_handoff(&db, &watched_dir, &handoff_path, HANDOFF_UNMATCHED, None, None).await;
                } else {
                    record_handoff(&db, &watched_dir, &handoff_path, HANDOFF_IMPORTED, Some(&handoff_issue_id), Some(&file_path_str)).await;
                }

                synced_series_ids.insert(series_id);
                success_count += 1;
            } else {
                log::warn!("Skipping file {:?}. It might be locked by another program or cross-drive move failed.", path.file_name());
            }
        } else {
            if park_to_unmatched(&db, &watched_dir, &handoff_path, &path, &unmatched_dir).await {
                unmatched_count += 1;
            }
        }
    }

    // The tidy-up walks the whole watched folder, so it gets a blocking thread of its own.
    let tidy = PathBuf::from(&watched_dir);
    let _ = tokio::task::spawn_blocking(move || clean_empty_folders(&tidy)).await;

    if !synced_series_ids.is_empty() {
        let series_list: Vec<String> = synced_series_ids.into_iter().collect();
        let db_clone = db.clone();
        tokio::spawn(async move {
            // An automatic import never asks for per-issue Metron credits, and never overrides the
            // ComicInfo.xml write setting (#251): the settings decide.
            let _ = crate::metadata::sync_metadata(db_clone, Some(series_list), false, None).await;
        });
    }

    Ok((success_count, unmatched_count, format!("Processed watched folder. Imported: {}. Moved to unmatched: {}.", success_count, unmatched_count)))
}

/// The series row a watched-folder file lands in. A new series is created with the folder its first
/// file went to. An existing series keeps the folder it has (#286): this file was filed into the
/// folder read for it, and if another import moved the series meanwhile, writing that folder back
/// pointed the series at its old folder again - the second folder #286 found.
#[allow(clippy::too_many_arguments)]
async fn upsert_series_row(
    db: &Db, id: &str, name: &str, publisher: &str, year: i32, folder: &str,
    meta_id: &str, meta_source: &str, is_manga: bool, series_group: Option<&str>, library_id: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"INSERT INTO "Series" (id, name, publisher, year, "folderPath", "metadataId", "metadataSource", "matchState", "isManga", "seriesGroup", "libraryId", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'MATCHED', $8, $9, $10, {now})
           ON CONFLICT (id) DO UPDATE SET "updatedAt" = {now}"#,
        now = db.now_expr()
    )))
    .bind(id).bind(name).bind(publisher).bind(year).bind(folder)
    .bind(meta_id).bind(meta_source).bind(is_manga).bind(series_group).bind(library_id)
    .execute(&db.pool).await?;
    Ok(())
}

/// #271: whether one of the series' run rows (neither an annual nor on a lane) holds this provider
/// issue id for the same number — crate::scanner::main_run_holds_issue_id over the series' rows.
async fn run_holds_issue_id(db: &Db, series_id: &str, embedded: Option<(&str, &str)>, issue_num: &str) -> bool {
    if embedded.is_none() {
        return false;
    }
    let rows: Vec<(String, String, String, bool)> = sqlx::query(
        r#"SELECT "metadataSource", "metadataId", number, CAST("isAnnual" AS INTEGER) AS is_annual, "attachedVolumeId"
           FROM "Issue" WHERE "seriesId" = $1 AND "metadataId" IS NOT NULL"#,
    )
    .bind(series_id)
    .fetch_all(&db.pool)
    .await
    .unwrap_or_default()
    .iter()
    .map(|r| (
        r.try_get::<Option<String>, _>("metadataSource").unwrap_or(None).unwrap_or_default(),
        r.get::<String, _>("metadataId"),
        r.get::<String, _>("number"),
        r.try_get::<i64, _>("is_annual").map(|v| v == 0).unwrap_or(false)
            && r.try_get::<Option<String>, _>("attachedVolumeId").unwrap_or(None).is_none(),
    ))
    .collect();
    crate::scanner::main_run_holds_issue_id(embedded, issue_num, &rows)
}

/// What a handed-off file became (#240 PR B, "ImportHandoff".outcome). PENDING is the importer's
/// row; the sweep only ever writes these two.
const HANDOFF_IMPORTED: &str = "IMPORTED";
const HANDOFF_UNMATCHED: &str = "UNMATCHED";

/// #240 PR B: record what happened to a file this batch was handed, so the request that asked for
/// it is closed on the STORAGE and not on the routing. Keyed on the file's path relative to the
/// watched folder — the same key the importer wrote — and only on the newest row still PENDING: an
/// older settled row under the same name belongs to an earlier batch and is left alone. Best-effort
/// by design: a file nobody queued, or a busy database, must never fail the import itself.
async fn record_handoff(db: &Db, watched_dir: &str, handoff_path: &Path, outcome: &str, issue_id: Option<&str>, destination: Option<&str>) {
    let rel = handoff_path
        .strip_prefix(watched_dir)
        .map(|r| r.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| handoff_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default());
    if rel.is_empty() {
        return;
    }

    // Dual-dialect rules of db.rs: positional placeholders in order, now_expr() for the timestamp
    // (Prisma's SQLite connector stores DateTime columns as INTEGER epoch-milliseconds).
    let sql = format!(
        r#"UPDATE "ImportHandoff" SET outcome = $1, "issueId" = $2, destination = $3, "updatedAt" = {now}
           WHERE id = (SELECT id FROM "ImportHandoff" WHERE "relPath" = $4 AND outcome = 'PENDING'
                       ORDER BY "createdAt" DESC LIMIT 1)"#,
        now = db.now_expr()
    );
    match sqlx::query(sqlx::AssertSqlSafe(sql.as_str())).bind(outcome).bind(issue_id).bind(destination).bind(&rel).execute(&db.pool).await {
        Ok(res) if res.rows_affected() > 0 => {
            log::debug!("[Watched Sync] Import handoff {} -> {} ({})", rel, outcome, destination.unwrap_or(""));
        }
        Ok(_) => {}
        Err(e) => log::warn!("[Watched Sync] Could not stamp the import handoff for {}: {:?}", rel, e),
    }
}

/// ComicInfo.xml of a watched-folder file, read the scanner's way: zip, RAR and 7z alike, found by
/// the file's first bytes, so a RAR or 7z left as it is (Auto-Convert off, or a failed conversion)
/// still files into its series. Bare ampersands are sanitized so a "Cloak & Dagger"-style tag doesn't
/// fail the parse and needlessly route the file to /unmatched.
fn extract_comicinfo(path: &Path) -> Option<ComicInfo> {
    quick_xml::de::from_str(&crate::scanner::comic_info_xml(path)?).ok()
}

/// The release date of the series' row for this issue, if the library already has one - same
/// identity as the import dedupe below: number (by issue identity, "38" == "038") + annual domain.
async fn issue_release_date(db: &Db, series_id: &str, issue_num: &str, is_annual: bool) -> Option<String> {
    let rows = sqlx::query(
        // isAnnual is CAST for the Any driver (no SQLite BOOLEAN mapping); releaseDate is TEXT.
        r#"SELECT number, CAST("isAnnual" AS INTEGER) AS is_annual, "releaseDate" FROM "Issue" WHERE "seriesId" = $1"#,
    )
    .bind(series_id)
    .fetch_all(&db.pool)
    .await
    .ok()?;
    rows.iter()
        .find(|r| {
            let n: String = r.try_get("number").unwrap_or_default();
            let row_annual = r.try_get::<i64, _>("is_annual").map(|v| v != 0).unwrap_or(false);
            row_annual == is_annual && crate::metadata::is_same_issue(&n, issue_num)
        })
        .and_then(|r| r.try_get::<Option<String>, _>("releaseDate").ok().flatten())
}

fn robust_move(src: &Path, dest: &Path) -> Result<()> {
    if std::fs::rename(src, dest).is_ok() {
        return Ok(());
    }
    copy_then_replace(src, dest)
}

/// The cross-device fallback of `robust_move` (a plain rename can't cross mounts): copy beside the
/// destination under a temp name of its own, swap it into place, then remove the source. A failed
/// copy or swap removes the staged copy and keeps the source.
fn copy_then_replace(src: &Path, dest: &Path) -> Result<()> {
    // #261: a destination that is the source under another path (one host folder mounted at two
    // paths) is already in place. Swapping a copy into it and then removing the "source" would
    // delete the only copy.
    if same_file(src, dest) {
        return Ok(());
    }
    let tmp_dest = crate::converter::temp_sibling(dest, "move");
    let staged = (|| -> Result<()> {
        std::fs::copy(src, &tmp_dest)?;
        if cfg!(target_os = "windows") && dest.exists() {
            let _ = std::fs::remove_file(dest);
        }
        std::fs::rename(&tmp_dest, dest)?;
        Ok(())
    })();
    if let Err(e) = staged {
        let _ = std::fs::remove_file(&tmp_dest);
        return Err(e);
    }
    std::fs::remove_file(src)?;

    Ok(())
}

/// Whether two paths name one existing file: device + inode on Unix (two mounts of one folder
/// agree there), the resolved paths elsewhere.
fn same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match (std::fs::metadata(a), std::fs::metadata(b)) {
            (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
            (Ok(x), Ok(y)) => x == y,
            _ => false,
        }
    }
}

/// #261: whether a file parked in `unmatched` would be swept again from `watched` - the two are one
/// folder or unmatched sits inside watched. Paths can't show one host folder mounted at two paths,
/// so a probe file is written to unmatched and looked for by the sweep's own walk of watched
/// (hidden entries skipped). Parity: src/lib/utils/ingest-folders.ts.
fn probe_reaches(watched: &Path, unmatched: &Path) -> bool {
    // Not a dot-name (the walk skips those) and never a comic extension, so nothing else picks it up.
    let name = format!("omnibus-unmatched-check-{}.tmp", uuid::Uuid::new_v4());
    let probe = unmatched.join(&name);
    if std::fs::write(&probe, b"").is_err() {
        // Nothing can be parked in a folder nothing can be written to, so there is nothing to stop.
        return false;
    }
    let seen = crate::walk::parallel(watched)
        .filter_map(|entry| entry.ok())
        .any(|entry| entry.file_name().to_str() == Some(name.as_str()));
    let _ = std::fs::remove_file(&probe);
    seen
}

/// #240 PR B: every exit that parks a file in /unmatched stamps its handoff row before leaving the
/// file behind — the sweep did handle it, so a request waiting on that file is closed on this
/// outcome instead of waiting on a PENDING row nothing will ever touch. Returns whether the file
/// actually moved (the caller counts it as unmatched when it did).
///
/// One helper because there are five such exits, and one of them (the file pattern leaving no name)
/// used to move the file without stamping, which left its whole batch PENDING forever and the
/// request waiting on it IMPORTING until a person looked (#240 review, hankscafe).
async fn park_to_unmatched(db: &Db, watched_dir: &str, handoff_path: &Path, path: &Path, unmatched_dir: &str) -> bool {
    if move_to_unmatched(path, unmatched_dir).is_ok() {
        record_handoff(db, watched_dir, handoff_path, HANDOFF_UNMATCHED, None, None).await;
        true
    } else {
        false
    }
}

fn move_to_unmatched(src: &Path, unmatched_dir: &str) -> Result<()> {
    let file_name = src
        .file_name()
        .ok_or_else(|| anyhow::anyhow!("{:?} has no file name to move into unmatched", src))?;
    // Never over a file already waiting in /unmatched: two ComicInfo-less files with one name (two
    // packs, or one name in two subfolders of the watched folder) used to leave only the last one.
    // When no "(copy N)" is free the move gives up and the file stays in the watched folder.
    let dest = crate::converter::unique_dest(Path::new(unmatched_dir), file_name)
        .ok_or_else(|| anyhow::anyhow!("no free name for {:?} in {}", file_name, unmatched_dir))?;
    if dest.file_name() != Some(file_name) {
        log::info!(
            "[Watched Sync] {:?} is already waiting in unmatched; keeping both - this one is {:?}.",
            file_name,
            dest.file_name().unwrap_or_default()
        );
    }
    robust_move(src, &dest)?;
    Ok(())
}

/// Removes the empty folders inside the watched folder, deepest first, so a folder that held only
/// empty folders goes too; never the watched folder itself. A link is never followed or removed
/// (#282 E): a folder elsewhere it points at is left alone, and a folder holding one isn't empty.
fn clean_empty_folders(watched: &Path) {
    let mut folders: Vec<(usize, PathBuf)> = crate::walk::within(watched, crate::walk::everything)
        .flatten()
        .filter(|e| e.depth > 0 && e.file_type().is_dir())
        .map(|e| (e.depth, e.path()))
        .collect();
    folders.sort_by_key(|(depth, _)| std::cmp::Reverse(*depth));
    for (_, folder) in folders {
        // Only an empty folder can be removed: one with anything left in it stays.
        let _ = std::fs::remove_dir(folder);
    }
}

fn resolve_effective_imprint(
    had_existing_series: bool,
    stored_imprint: Option<&str>,
    has_custom_metadata: bool,
    comic_info_imprint: Option<&str>,
) -> String {
    match stored_imprint.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => value.to_string(),
        None if had_existing_series && has_custom_metadata => String::new(),
        None => comic_info_imprint.unwrap_or_default().trim().to_string(),
    }
}

/// The naming settings a sweep reads once: the three patterns - a blank one is the default, as on
/// the Node side - and the issue-number padding (#244).
struct WatchedNaming {
    folder: String,
    file: String,
    manga_file: String,
    padding: IssuePadding,
}

impl WatchedNaming {
    fn from_settings<'a>(rows: impl IntoIterator<Item = (&'a str, &'a str)>) -> Self {
        let mut naming = WatchedNaming {
            folder: "{Publisher}/{Series} ({Year})".to_string(),
            file: "{Series} #{Issue}".to_string(),
            manga_file: "{Series} Vol. {Issue}".to_string(),
            padding: IssuePadding::Three,
        };
        for (key, value) in rows {
            let pattern = Some(value).filter(|v| !v.trim().is_empty()).map(str::to_string);
            match (key, pattern) {
                ("folder_naming_pattern", Some(p)) => naming.folder = p,
                ("file_naming_pattern", Some(p)) => naming.file = p,
                ("manga_file_naming_pattern", Some(p)) => naming.manga_file = p,
                ("issue_number_padding", _) => naming.padding = IssuePadding::from_setting(Some(value)),
                _ => {}
            }
        }
        naming
    }
}

/// What a watched file's ComicInfo gives the naming rules (naming.rs). The caller picks the
/// imprint: the archive's own <Imprint> for a new series' folder, the effective one (a curated
/// imprint wins) for the file name.
fn comicinfo_naming(info: &ComicInfo, series_year: i32, imprint: Option<String>, issue_number: &str, release_date: Option<String>) -> NamingInput {
    NamingInput {
        publisher: info.publisher.clone(),
        series: info.series.clone().unwrap_or_default(),
        series_year,
        issue_number: issue_number.to_string(),
        release_date,
        comic_info_year: info.year,
        issue_title: info.title.clone(),
        universe: info.universe.clone(),
        series_group: info.series_group.clone(),
        imprint,
    }
}

/// Splits a comma-separated ComicInfo field into a JSON array string (e.g. "A, B" -> `["A","B"]`).
/// Shared with the scanner's issue_file_meta (discussion #177).
pub(crate) fn split_to_json(s: Option<&str>) -> String {
    match s {
        Some(v) => {
            let parts: Vec<&str> = v.split(',').map(|p| p.trim()).filter(|p| !p.is_empty()).collect();
            serde_json::to_string(&parts).unwrap_or_else(|_| "[]".to_string())
        }
        None => "[]".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // ==== Unique temp files: the cross-device move used to stage every copy as
    // `dest.with_extension("tmp_move")` - shared by any two moves of the same name (and by
    // "X.cbr" / "X.cbz", which both become "X.tmp_move"), and left behind when the swap failed.

    fn move_fixture() -> (PathBuf, PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("omnibus_move_{}", uuid::Uuid::new_v4()));
        let (from, to) = (base.join("watched"), base.join("unmatched"));
        std::fs::create_dir_all(&from).unwrap();
        std::fs::create_dir_all(&to).unwrap();
        let src = from.join("Batman 001.cbz");
        std::fs::write(&src, b"the comic").unwrap();
        (base, src, to)
    }

    #[test]
    fn skipped_summary_is_silent_when_nothing_was_skipped() {
        assert_eq!(skipped_summary(&[]), None);
    }

    #[test]
    fn skipped_summary_counts_each_extension() {
        let skipped: Vec<PathBuf> = ["a.pdf", "b.PDF", "notes.txt", "README", "README."].iter().map(PathBuf::from).collect();
        assert_eq!(
            skipped_summary(&skipped).as_deref(),
            Some("Skipped 5 unsupported files in the watched folder (no extension: 2, pdf: 2, txt: 1): a.pdf, b.PDF, notes.txt, README, README.")
        );
    }

    #[test]
    fn skipped_summary_escapes_controls_in_names_and_extensions() {
        let skipped = [PathBuf::from("part\n2.p\r\t\nDf")];
        assert_eq!(
            skipped_summary(&skipped).as_deref(),
            Some(r"Skipped 1 unsupported file in the watched folder (p\r\t\ndf: 1): part\n2.p\r\t\nDf")
        );
    }

    #[test]
    fn skipped_summary_caps_the_names() {
        let skipped: Vec<PathBuf> = (1..=7).map(|i| PathBuf::from(format!("dir/{i}.pdf"))).collect();
        assert_eq!(
            skipped_summary(&skipped).as_deref(),
            Some("Skipped 7 unsupported files in the watched folder (pdf: 7): 1.pdf, 2.pdf, 3.pdf, 4.pdf, 5.pdf and 2 more")
        );
    }

    fn names_in(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string()).collect();
        v.sort();
        v
    }

    #[test]
    fn copy_then_replace_never_touches_another_movers_temp_file() {
        let (base, src, to) = move_fixture();
        // Another move into the same folder is mid-copy under the name every move used to share.
        let theirs = to.join("Batman 001.tmp_move");
        std::fs::write(&theirs, b"another mover's bytes").unwrap();
        let dest = to.join("Batman 001.cbz");

        copy_then_replace(&src, &dest).unwrap();

        assert_eq!(std::fs::read(&dest).unwrap(), b"the comic");
        assert!(!src.exists(), "the source is removed after the move");
        assert_eq!(std::fs::read(&theirs).unwrap(), b"another mover's bytes", "another move's temp file is untouched");
        assert_eq!(names_in(&to), vec!["Batman 001.cbz", "Batman 001.tmp_move"], "no temp file of ours left behind");
        let _ = std::fs::remove_dir_all(&base);
    }

    use crate::walk::test_support::{link_dir, unlink_dir};

    // ==== #282 E: the sweep's tidy-up removes the empty folders inside the watched folder, and
    // nothing else. It took a link for a folder: it went into a folder elsewhere and removed the empty
    // folders there, and round a link back up the tree.

    #[test]
    fn the_tidy_up_removes_empty_folders_and_keeps_the_rest() {
        let base = probe_fixture();
        let watched = base.join("watched");
        std::fs::create_dir_all(watched.join("Batman").join("Vol 1").join("empty")).unwrap();
        std::fs::create_dir_all(watched.join(".empty")).unwrap();
        std::fs::create_dir_all(watched.join("Superman").join("empty")).unwrap();
        std::fs::write(watched.join("Superman").join("Superman 001.cbz"), b"x").unwrap();
        std::fs::create_dir_all(watched.join("Flash")).unwrap();
        std::fs::write(watched.join("Flash").join(".DS_Store"), b"x").unwrap();

        clean_empty_folders(&watched);

        assert_eq!(names_in(&watched), ["Flash", "Superman"], "Batman emptied all the way up, .empty too");
        assert_eq!(names_in(&watched.join("Superman")), ["Superman 001.cbz"]);
        std::fs::remove_dir_all(watched.join("Flash")).unwrap();
        std::fs::remove_file(watched.join("Superman").join("Superman 001.cbz")).unwrap();
        clean_empty_folders(&watched);
        assert!(watched.is_dir() && names_in(&watched).is_empty(), "the watched folder itself is kept");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_tidy_up_never_follows_a_link_out_of_the_watched_folder() {
        let base = probe_fixture();
        let (watched, elsewhere) = (base.join("watched"), base.join("elsewhere"));
        std::fs::create_dir_all(elsewhere.join("empty, and not ours")).unwrap();
        std::fs::create_dir_all(watched.join("Batman")).unwrap();
        let (out_link, loop_link) = (watched.join("linked"), watched.join("Batman").join("again"));
        if !link_dir(&elsewhere, &out_link) || !link_dir(&watched, &loop_link) {
            eprintln!("skipped: this machine can't link a folder");
        } else {
            clean_empty_folders(&watched);
            assert!(elsewhere.join("empty, and not ours").is_dir(), "a folder elsewhere is left alone");
            for link in [&out_link, &loop_link] {
                let kept = std::fs::symlink_metadata(link).map(|m| m.file_type().is_symlink()).unwrap_or(false);
                assert!(kept, "the link {link:?} is kept: a folder holding one isn't empty");
            }
        }
        unlink_dir(&out_link);
        unlink_dir(&loop_link);
        let _ = std::fs::remove_dir_all(&base);
    }

    // ==== #261: one folder mounted at two paths. The cross-mount move copied the file, swapped the
    // copy into the destination - the source itself under its other path - then removed the
    // "source": the only copy. A link stands in for the second mount.

    #[test]
    fn copy_then_replace_leaves_a_file_that_is_already_its_own_destination() {
        let (base, src, _to) = move_fixture();
        let alias = base.join("alias");
        if !link_dir(&base.join("watched"), &alias) {
            eprintln!("skipped: this machine can't link a folder");
            let _ = std::fs::remove_dir_all(&base);
            return;
        }

        copy_then_replace(&alias.join("Batman 001.cbz"), &src).unwrap();

        assert_eq!(std::fs::read(&src).unwrap(), b"the comic", "the only copy survives");
        assert_eq!(names_in(&base.join("watched")), vec!["Batman 001.cbz"], "and nothing is staged beside it");
        unlink_dir(&alias);
        let _ = std::fs::remove_dir_all(&base);
    }

    // ==== #261: unmatched must be a folder the sweep doesn't read. The probe is written to unmatched
    // and looked for the way the sweep walks watched, so one host folder mounted at both paths is
    // seen too - paths alone can't show that.

    fn probe_fixture() -> PathBuf {
        let base = std::env::temp_dir().join(format!("omnibus_probe_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        base
    }

    // #282: while rayon's shared pool was busy, the watched-folder walk failed the whole sweep with
    // "rayon thread-pool too busy", and the probe walk missed an unmatched folder inside the watched one.

    #[test]
    fn the_sweep_lists_the_watched_folder_while_the_pool_is_busy() {
        use crate::walk::test_support::{busy_pool, file_names, walk_tree};
        let root = walk_tree();
        let (found, skipped) = busy_pool(|| watched_comic_files(&root)).expect("a busy pool doesn't fail the sweep");
        assert_eq!(skipped, [root.join("sub").join("notes.txt")]);
        assert_eq!(file_names(found), ["a.cbz", "b.cbr", "c.zip"]);
        assert!(watched_comic_files(&root.join("missing")).is_err(), "a folder that can't be read still fails it");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_probe_sees_unmatched_inside_the_watched_folder_while_the_pool_is_busy() {
        let base = probe_fixture();
        let watched = base.join("watched");
        let unmatched = watched.join("deeper").join("unmatched");
        std::fs::create_dir_all(&unmatched).unwrap();

        assert!(crate::walk::test_support::busy_pool(|| probe_reaches(&watched, &unmatched)));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_probe_sees_unmatched_when_it_is_the_watched_folder() {
        let base = probe_fixture();
        let shared = base.join("quarantine");
        std::fs::create_dir_all(&shared).unwrap();

        assert!(probe_reaches(&shared, &shared));
        assert!(names_in(&shared).is_empty(), "the probe is removed");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_probe_sees_unmatched_inside_the_watched_folder() {
        let base = probe_fixture();
        let watched = base.join("watched");
        let unmatched = watched.join("deeper").join("unmatched");
        std::fs::create_dir_all(&unmatched).unwrap();

        assert!(probe_reaches(&watched, &unmatched));
        assert!(names_in(&unmatched).is_empty(), "the probe is removed");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_probe_sees_one_folder_reached_by_two_paths() {
        let base = probe_fixture();
        let watched = base.join("quarantine");
        std::fs::create_dir_all(&watched).unwrap();
        let unmatched = base.join("unmatched");
        if !link_dir(&watched, &unmatched) {
            eprintln!("skipped: this machine can't link a folder");
            let _ = std::fs::remove_dir_all(&base);
            return;
        }

        assert!(probe_reaches(&watched, &unmatched));
        assert!(names_in(&watched).is_empty(), "the probe is removed");
        unlink_dir(&unmatched);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_probe_leaves_a_folder_of_its_own_alone() {
        let base = probe_fixture();
        let (watched, unmatched) = (base.join("watched"), base.join("unmatched"));
        std::fs::create_dir_all(&watched).unwrap();
        std::fs::create_dir_all(&unmatched).unwrap();
        std::fs::write(watched.join("Batman 001.cbz"), b"x").unwrap();

        assert!(!probe_reaches(&watched, &unmatched));
        assert!(names_in(&unmatched).is_empty(), "the probe is removed");
        assert_eq!(names_in(&watched), vec!["Batman 001.cbz"]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_probe_ignores_unmatched_in_a_hidden_folder_the_sweep_never_reads() {
        let base = probe_fixture();
        let watched = base.join("watched");
        let unmatched = watched.join(".unmatched");
        std::fs::create_dir_all(&unmatched).unwrap();

        assert!(!probe_reaches(&watched, &unmatched));
        assert!(names_in(&unmatched).is_empty(), "the probe is removed");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_probe_that_cannot_be_written_finds_nothing() {
        let base = probe_fixture();
        let watched = base.join("watched");
        std::fs::create_dir_all(&watched).unwrap();

        // No unmatched folder to write into: parking would fail too, so there is nothing to stop.
        assert!(!probe_reaches(&watched, &watched.join("missing")));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn copy_then_replace_cleans_up_when_the_final_swap_fails() {
        let (base, src, to) = move_fixture();
        // The destination name is taken by a non-empty folder: the copy succeeds, the swap can't.
        let dest = to.join("Batman 001.cbz");
        std::fs::create_dir_all(dest.join("inner")).unwrap();

        assert!(copy_then_replace(&src, &dest).is_err());

        assert!(src.exists(), "a failed move keeps the source");
        assert_eq!(names_in(&to), vec!["Batman 001.cbz"], "the staged copy is removed");
        let _ = std::fs::remove_dir_all(&base);
    }

    // ==== /unmatched never replaces a file: two ComicInfo-less files with one name (two packs, or
    // the same name in two subfolders of the watched folder, flattened in one sweep) used to leave
    // only the second - the first was silently overwritten. The newcomer takes " (copy N)", the
    // rule the upload route uses too: never a bare " (N)", which the filename parser reads as the
    // issue number on scene-style names ("Saga 054 (2018) (Digital) (1)" parses as #1).

    #[test]
    fn move_to_unmatched_keeps_the_file_already_there() {
        let (base, src, to) = move_fixture();
        std::fs::write(to.join("Batman 001.cbz"), b"the first").unwrap();

        move_to_unmatched(&src, &to.to_string_lossy()).unwrap();

        assert_eq!(std::fs::read(to.join("Batman 001.cbz")).unwrap(), b"the first", "the file already in unmatched is untouched");
        assert_eq!(std::fs::read(to.join("Batman 001 (copy 1).cbz")).unwrap(), b"the comic", "the newcomer sits beside it");
        assert!(!src.exists(), "the source is removed after the move");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn move_to_unmatched_takes_the_next_free_copy_number() {
        let (base, src, to) = move_fixture();
        std::fs::write(to.join("Batman 001.cbz"), b"the first").unwrap();
        std::fs::write(to.join("Batman 001 (copy 1).cbz"), b"the second").unwrap();

        move_to_unmatched(&src, &to.to_string_lossy()).unwrap();

        assert_eq!(names_in(&to), vec!["Batman 001 (copy 1).cbz", "Batman 001 (copy 2).cbz", "Batman 001.cbz"]);
        assert_eq!(std::fs::read(to.join("Batman 001 (copy 1).cbz")).unwrap(), b"the second");
        assert_eq!(std::fs::read(to.join("Batman 001 (copy 2).cbz")).unwrap(), b"the comic");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn move_to_unmatched_keeps_the_name_when_it_is_free() {
        let (base, src, to) = move_fixture();

        move_to_unmatched(&src, &to.to_string_lossy()).unwrap();

        assert_eq!(names_in(&to), vec!["Batman 001.cbz"]);
        assert_eq!(std::fs::read(to.join("Batman 001.cbz")).unwrap(), b"the comic");
        let _ = std::fs::remove_dir_all(&base);
    }

    // ==== #243: {IssueYear} carried the SERIES year (ComicInfo <Volume>, else <Year>) for every
    // file the watched folder imported - "X-Men #38 (2024)" for a 2026 issue of a 2024 series.

    #[tokio::test]
    async fn issue_release_date_reads_the_matching_row_in_the_files_domain() {
        let base = std::env::temp_dir().join(format!("omnibus_issueyear_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let db_file = base.join("iy.db");
        std::fs::File::create(&db_file).unwrap();
        let db_url = format!("file:{}", db_file.to_string_lossy().replace('\\', "/"));
        let db = crate::db::Db::connect(&db_url, 2).await.expect("connect file-backed sqlite");
        // Column types as Prisma creates them on SQLite (BOOLEAN has no Any-driver mapping).
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, number TEXT, "isAnnual" BOOLEAN NOT NULL DEFAULT false, "releaseDate" TEXT)"#)
            .execute(&db.pool).await.unwrap();
        for (id, series, number, annual, date) in [
            ("a", "xmen", "37", false, Some("2025-12-10")),
            ("b", "xmen", "38", false, Some("2026-01-14")),
            ("c", "xmen", "1", false, Some("2024-07-10")),
            ("d", "xmen", "1", true, Some("2025-08-20")),
            ("e", "xmen", "39", false, None),
            ("f", "other", "38", false, Some("1999-01-01")),
        ] {
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, "isAnnual", "releaseDate") VALUES ($1, $2, $3, $4, $5)"#)
                .bind(id).bind(series).bind(number).bind(if annual { 1_i64 } else { 0_i64 }).bind(date)
                .execute(&db.pool).await.unwrap();
        }

        assert_eq!(issue_release_date(&db, "xmen", "38", false).await.as_deref(), Some("2026-01-14"));
        assert_eq!(issue_release_date(&db, "xmen", "038", false).await.as_deref(), Some("2026-01-14"), "same issue identity as the import dedupe");
        assert_eq!(issue_release_date(&db, "xmen", "1", true).await.as_deref(), Some("2025-08-20"), "an annual reads the annual's row");
        assert_eq!(issue_release_date(&db, "xmen", "1", false).await.as_deref(), Some("2024-07-10"));
        assert_eq!(issue_release_date(&db, "xmen", "39", false).await, None, "a row with no date");
        assert_eq!(issue_release_date(&db, "xmen", "40", false).await, None, "no row yet");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn comicinfo_imprint_deserializes() {
        let info: ComicInfo = quick_xml::de::from_str(
            "<ComicInfo><Imprint>Absolute</Imprint></ComicInfo>",
        ).expect("parse ComicInfo imprint");
        assert_eq!(info.imprint.as_deref(), Some("Absolute"));
    }

    #[test]
    fn stored_or_locked_imprint_precedence_is_respected() {
        assert_eq!(resolve_effective_imprint(true, Some(" Vertigo "), true, Some("Absolute")), "Vertigo");
        assert_eq!(resolve_effective_imprint(false, None, false, Some(" Absolute ")), "Absolute");
        assert_eq!(resolve_effective_imprint(true, None, false, Some(" Absolute ")), "Absolute");
        assert_eq!(resolve_effective_imprint(true, None, true, Some("Absolute")), "");
    }

    // ==== Naming (#244 + the naming cleanup): a watched file is named by naming.rs, the same rules
    // Standardize and every Node path use. It used to pad only a single digit ("#01" beside
    // Standardize's "#001"), matched every token but {Imprint} case-sensitively, left a dangling
    // "- " for a blank token, used a blank pattern setting as an empty pattern, and put <Number>
    // into the file name unsanitized - "1/2" became a sub-path the move then failed on.

    fn comicinfo(xml: &str) -> ComicInfo {
        quick_xml::de::from_str(xml).expect("parse ComicInfo")
    }

    #[test]
    fn a_watched_file_is_named_like_standardize_names_it() {
        let info = comicinfo("<ComicInfo><Series>Batman</Series><Number>1</Number><Volume>2016</Volume><Year>2017</Year><Publisher>DC Comics</Publisher></ComicInfo>");
        let v = comicinfo_naming(&info, 2016, None, "1", None);
        assert_eq!(naming::file_name("{Series} #{Issue} ({IssueYear})", &v, IssuePadding::Three).as_deref(), Some("Batman #001 (2017)"));
        assert_eq!(naming::file_name("{series} #{ISSUE}", &v, IssuePadding::Three).as_deref(), Some("Batman #001"));
        assert_eq!(naming::file_name("{Imprint} - {Series} #{Issue}", &v, IssuePadding::Three).as_deref(), Some("Batman #001"));
        assert_eq!(naming::file_name("{Series} #{Issue}", &v, IssuePadding::None).as_deref(), Some("Batman #1"));
        assert_eq!(
            naming::folder_segments("{Publisher}/{Series} ({Year})", &v),
            Some(vec!["DC Comics".to_string(), "Batman (2016)".to_string()])
        );
    }

    #[test]
    fn a_slash_in_the_number_never_becomes_a_sub_path() {
        let info = comicinfo("<ComicInfo><Series>Wizard</Series><Number>1/2</Number></ComicInfo>");
        let name = naming::file_name("{Series} #{Issue}", &comicinfo_naming(&info, 0, None, "1/2", None), IssuePadding::Three).unwrap();
        assert!(!name.contains(['/', '\\']), "{name:?}");
    }

    #[test]
    fn imprint_expands_in_watched_folder_and_file_patterns() {
        let info = comicinfo("<ComicInfo><Series>Batman</Series><Number>1</Number><Imprint>Absolute</Imprint></ComicInfo>");
        let with = comicinfo_naming(&info, 2016, Some("Absolute".into()), "1", None);
        let without = comicinfo_naming(&info, 2016, None, "1", None);
        assert_eq!(naming::folder_segments("{Imprint}/{Series} ({Year})", &with), Some(vec!["Absolute".to_string(), "Batman (2016)".to_string()]));
        assert_eq!(naming::folder_segments("{Imprint}/{Series} ({Year})", &without), Some(vec!["Batman (2016)".to_string()]));
        assert_eq!(naming::file_name("{Imprint} {Series} #{Issue}", &with, IssuePadding::Three).as_deref(), Some("Absolute Batman #001"));
        assert_eq!(naming::file_name("{Imprint} {Series} #{Issue}", &without, IssuePadding::Three).as_deref(), Some("Batman #001"));
    }

    #[test]
    fn dot_dot_comicinfo_values_cannot_climb_out_of_the_library_root() {
        for pattern in ["{Publisher}/{Series} ({Year})", "{Series}", "{UniverseName}/{SeriesGroup}/{Series}"] {
            for hostile in ["..", ".", "...", " .. ", "../..", "..\\.."] {
                for (publisher, series, universe, group) in [
                    (hostile, "Saga", "", ""),
                    ("Image", hostile, "", ""),
                    (hostile, hostile, hostile, hostile),
                ] {
                    let xml = format!(
                        "<ComicInfo><Series>{series}</Series><Publisher>{publisher}</Publisher><Universe>{universe}</Universe><SeriesGroup>{group}</SeriesGroup></ComicInfo>"
                    );
                    let segments = naming::folder_segments(pattern, &comicinfo_naming(&comicinfo(&xml), 0, None, "1", None))
                        .unwrap_or_else(|| panic!("{pattern:?} with {hostile:?} was refused; sanitizing should defuse it"));
                    assert!(segments.iter().all(|s| !s.chars().all(|c| c == '.')), "{pattern:?} with {hostile:?}: {segments:?}");
                }
            }
        }
        // The default pattern still reads naturally around the neutralized value.
        let info = comicinfo("<ComicInfo><Series>Saga</Series><Publisher>..</Publisher></ComicInfo>");
        assert_eq!(
            naming::folder_segments("{Publisher}/{Series} ({Year})", &comicinfo_naming(&info, 2012, None, "1", None)),
            Some(vec!["_".to_string(), "Saga (2012)".to_string()])
        );
    }

    #[test]
    fn blank_naming_settings_fall_back_to_the_defaults_and_the_padding_is_read() {
        let n = WatchedNaming::from_settings([
            ("folder_naming_pattern", ""),
            ("file_naming_pattern", "   "),
            ("manga_file_naming_pattern", "{Series} v{Issue}"),
            ("issue_number_padding", "2"),
        ]);
        assert_eq!(n.folder, "{Publisher}/{Series} ({Year})");
        assert_eq!(n.file, "{Series} #{Issue}");
        assert_eq!(n.manga_file, "{Series} v{Issue}");
        assert_eq!(n.padding, IssuePadding::Two);

        let defaults = WatchedNaming::from_settings([]);
        assert_eq!((defaults.manga_file.as_str(), defaults.padding), ("{Series} Vol. {Issue}", IssuePadding::Three));
    }

    #[test]
    fn comicinfo_fields_split_to_json_arrays() {
        assert_eq!(split_to_json(Some("A, B")), r#"["A","B"]"#);
        assert_eq!(split_to_json(Some("Solo")), r#"["Solo"]"#);
        assert_eq!(split_to_json(Some(" , ,")), "[]"); // empty parts filtered
        assert_eq!(split_to_json(None), "[]");
    }

    // These regexes decide whether a watched file imports MATCHED or routes to /unmatched —
    // high blast-radius, so the URL shapes are pinned here.
    #[test]
    fn provider_id_regexes_extract_numeric_ids() {
        let cv_vol = "https://comicvine.gamespot.com/spider-man/4050-12345/";
        assert_eq!(re_cv_volume().captures(cv_vol).unwrap().get(1).unwrap().as_str(), "12345");

        let cv_issue = "https://comicvine.gamespot.com/issue/4000-999/";
        assert_eq!(re_cv_issue().captures(cv_issue).unwrap().get(1).unwrap().as_str(), "999");

        let metron_series = "https://metron.cloud/series/678/";
        assert_eq!(re_metron_series().captures(metron_series).unwrap().get(1).unwrap().as_str(), "678");

        let metron_issue = "https://metron.cloud/issue/55/";
        assert_eq!(re_metron_issue().captures(metron_issue).unwrap().get(1).unwrap().as_str(), "55");

        // Non-numeric / unrelated URLs must NOT match.
        assert!(re_cv_volume().captures("https://example.com/foo").is_none());
        assert!(re_metron_series().captures("https://metron.cloud/series/slug-name/").is_none());
    }

    // ==== One sweep at a time (#240): every trigger - the schedule, the importer after a batch
    // pack, an admin's Run now - spawned its own sweep, so a long sweep had others running over
    // the same folder beside it (four sweeps finishing in the same second).

    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::Arc;

    type SweepFuture = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;

    /// A stand-in sweep that counts its runs and overlaps, and holds until the test finishes it.
    struct FakeSweeps {
        started: AtomicUsize,
        active: AtomicUsize,
        max_active: AtomicUsize,
        finish: tokio::sync::Semaphore,
    }

    impl FakeSweeps {
        fn new() -> Arc<Self> {
            Arc::new(FakeSweeps {
                started: AtomicUsize::new(0),
                active: AtomicUsize::new(0),
                max_active: AtomicUsize::new(0),
                finish: tokio::sync::Semaphore::new(0),
            })
        }

        fn sweep(self: &Arc<Self>) -> impl Fn() -> SweepFuture + Send + 'static {
            let me = self.clone();
            move || {
                let me = me.clone();
                Box::pin(async move {
                    me.started.fetch_add(1, SeqCst);
                    let now = me.active.fetch_add(1, SeqCst) + 1;
                    me.max_active.fetch_max(now, SeqCst);
                    me.finish.acquire().await.unwrap().forget();
                    me.active.fetch_sub(1, SeqCst);
                })
            }
        }

        fn finish_one(&self) {
            self.finish.add_permits(1);
        }

        async fn wait_started(&self, n: usize) {
            for _ in 0..2000 {
                if self.started.load(SeqCst) >= n {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
            panic!("sweep {} never started", n);
        }
    }

    #[tokio::test]
    async fn triggers_during_a_sweep_become_one_more_sweep_after_it_never_one_beside_it() {
        static GATE: SweepGate = SweepGate::new();
        let fake = FakeSweeps::new();

        let first = spawn_exclusive(&GATE, fake.sweep()).expect("an idle gate runs the sweep");
        fake.wait_started(1).await;

        // The schedule and a batch import both fire while it runs.
        assert!(spawn_exclusive(&GATE, fake.sweep()).is_none(), "a trigger mid-sweep doesn't start a second sweep");
        assert!(spawn_exclusive(&GATE, fake.sweep()).is_none(), "nor does a third");
        assert_eq!(fake.started.load(SeqCst), 1);

        // Its files may have landed after the running sweep listed the folder: one more sweep follows.
        fake.finish_one();
        fake.wait_started(2).await;
        fake.finish_one();
        first.await.unwrap();

        assert_eq!(fake.started.load(SeqCst), 2, "two mid-sweep triggers fold into one follow-up sweep");
        assert_eq!(fake.max_active.load(SeqCst), 1, "never two sweeps at once");

        // Idle again: the next trigger sweeps straight away.
        let next = spawn_exclusive(&GATE, fake.sweep()).expect("the gate opens once the sweeps finish");
        fake.finish_one();
        next.await.unwrap();
        assert_eq!(fake.started.load(SeqCst), 3);
    }

    #[tokio::test]
    async fn a_sweep_with_no_trigger_during_it_runs_once() {
        static GATE: SweepGate = SweepGate::new();
        let fake = FakeSweeps::new();

        let only = spawn_exclusive(&GATE, fake.sweep()).expect("an idle gate runs the sweep");
        fake.finish_one();
        only.await.unwrap();

        assert_eq!(fake.started.load(SeqCst), 1, "no follow-up without a trigger");
        assert!(spawn_exclusive(&GATE, fake.sweep()).is_some(), "and the gate is open");
        fake.finish_one();
    }

    #[tokio::test]
    async fn a_sweep_that_panics_still_opens_the_gate() {
        static GATE: SweepGate = SweepGate::new();

        let crashed = spawn_exclusive(&GATE, || async { panic!("sweep crashed"); }).expect("an idle gate runs the sweep");
        assert!(crashed.await.is_err(), "the sweep panicked");

        let fake = FakeSweeps::new();
        let next = spawn_exclusive(&GATE, fake.sweep()).expect("a crashed sweep doesn't hold the gate shut");
        fake.finish_one();
        next.await.unwrap();
        assert_eq!(fake.started.load(SeqCst), 1);
    }
}


#[cfg(test)]
mod handoff_tests {
    use super::*;
    use std::io::Write as _;

    /// A file-backed sqlite of its own holding the `ImportHandoff` table exactly as Prisma creates
    /// it on SQLite: TEXT ids, DATETIME (epoch-ms) timestamps — the two processes share one file.
    async fn handoff_db(base: &Path) -> Db {
        let db_file = base.join("handoff.db");
        std::fs::File::create(&db_file).expect("pre-create sqlite file");
        let db_url = format!("file:{}", db_file.to_string_lossy().replace('\\', "/"));
        let db = crate::db::Db::connect(&db_url, 1).await.expect("connect file-backed sqlite");

        // The model exactly as Prisma creates it on SQLite: TEXT ids, DATETIME (epoch-ms) timestamps.
        sqlx::query(
            r#"CREATE TABLE "ImportHandoff" (
                id TEXT PRIMARY KEY NOT NULL,
                "batchId" TEXT NOT NULL,
                "requestIds" TEXT NOT NULL DEFAULT '[]',
                "relPath" TEXT NOT NULL,
                "volumeId" TEXT,
                "metadataSource" TEXT,
                outcome TEXT NOT NULL DEFAULT 'PENDING',
                "issueId" TEXT,
                destination TEXT,
                "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "updatedAt" DATETIME NOT NULL
            )"#,
        )
        .execute(&db.pool)
        .await
        .expect("create handoff table");

        db
    }

    /// #240 PR B: the sweep's whole job in the handoff is to stamp a file's outcome under the key
    /// the importer wrote (its name relative to the watched folder), on Prisma's real SQLite column
    /// types — the two processes share one database file.
    #[tokio::test]
    async fn stamps_the_newest_pending_handoff_row_for_the_relative_path() {
        let base = std::env::temp_dir().join(format!("omnibus_handoff_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).expect("create temp dir");
        let db = handoff_db(&base).await;

        let watched = base.join("watched");
        std::fs::create_dir_all(&watched).unwrap();
        let watched_str = watched.to_string_lossy().to_string();
        let routed = watched.join("Pack #1.cbz");
        std::fs::File::create(&routed).and_then(|mut f| f.write_all(b"x")).expect("write fixture file");
        let rel = "Pack #1.cbz";

        // Two batches, same file name: the older row is already settled, the newer one is pending.
        for (id, outcome, created) in [("old", "UNMATCHED", 1_000_i64), ("new", "PENDING", 2_000_i64)] {
            sqlx::query(
                r#"INSERT INTO "ImportHandoff" (id, "batchId", "requestIds", "relPath", outcome, "createdAt", "updatedAt")
                   VALUES ($1, 'b1', '[]', $2, $3, $4, $4)"#,
            )
            .bind(id)
            .bind(rel)
            .bind(outcome)
            .bind(created)
            .execute(&db.pool)
            .await
            .expect("seed handoff row");
        }

        // A file nobody queued: no row to stamp, and no error either.
        record_handoff(&db, &watched_str, &watched.join("Stranger.cbz"), HANDOFF_UNMATCHED, None, None).await;

        record_handoff(&db, &watched_str, &routed, HANDOFF_IMPORTED, Some("issue-1"), Some("/comics/Pack #1.cbz")).await;

        let rows: Vec<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
            r#"SELECT id, outcome, "issueId", destination FROM "ImportHandoff" ORDER BY "createdAt""#,
        )
        .fetch_all(&db.pool)
        .await
        .expect("read handoff rows");

        assert_eq!(rows.len(), 2, "no row is invented for a file nobody queued");
        assert_eq!(rows[0].0, "old");
        assert_eq!(rows[0].1, "UNMATCHED", "an already-settled row is never rewritten");
        assert_eq!(rows[1].0, "new");
        assert_eq!(rows[1].1, "IMPORTED");
        assert_eq!(rows[1].2.as_deref(), Some("issue-1"));
        assert_eq!(rows[1].3.as_deref(), Some("/comics/Pack #1.cbz"));

        // A second pass over the same file leaves the row it already settled alone.
        record_handoff(&db, &watched_str, &routed, HANDOFF_UNMATCHED, None, None).await;
        let (outcome,): (String,) = sqlx::query_as(r#"SELECT outcome FROM "ImportHandoff" WHERE id = 'new'"#)
            .fetch_one(&db.pool)
            .await
            .expect("read settled row");
        assert_eq!(outcome, "IMPORTED");

        let _ = std::fs::remove_dir_all(&base);
    }

    /// #240 review (hankscafe): the fifth exit — the file pattern leaving no name — used to move the
    /// file to /unmatched without stamping its row, which left the whole batch PENDING forever and
    /// the request waiting on it IMPORTING until a person looked. Every park now goes through
    /// `park_to_unmatched`, so this pins the shared behaviour: the file lands in /unmatched AND its
    /// row is settled.
    #[tokio::test]
    async fn parking_a_file_settles_its_pending_handoff_row() {
        let base = std::env::temp_dir().join(format!("omnibus_handoff_park_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).expect("create temp dir");
        let db = handoff_db(&base).await;

        let watched = base.join("watched");
        let unmatched = base.join("unmatched");
        std::fs::create_dir_all(&watched).unwrap();
        // The sweep creates this up front (`process_watched_folder`); the park needs it to exist.
        std::fs::create_dir_all(&unmatched).unwrap();
        let watched_str = watched.to_string_lossy().to_string();
        let file = watched.join("Pack #1.cbz");
        std::fs::File::create(&file).and_then(|mut f| f.write_all(b"x")).expect("write fixture file");

        sqlx::query(
            r#"INSERT INTO "ImportHandoff" (id, "batchId", "requestIds", "relPath", outcome, "createdAt", "updatedAt")
               VALUES ('row1', 'b1', '["req_1"]', 'Pack #1.cbz', 'PENDING', 1000, 1000)"#,
        )
        .execute(&db.pool)
        .await
        .expect("seed handoff row");

        let moved = park_to_unmatched(&db, &watched_str, &file, &file, &unmatched.to_string_lossy()).await;

        assert!(moved, "the file left the watched folder");
        assert!(!file.exists());
        assert!(unmatched.join("Pack #1.cbz").exists(), "and it is parked in /unmatched");
        let (outcome,): (String,) = sqlx::query_as(r#"SELECT outcome FROM "ImportHandoff" WHERE id = 'row1'"#)
            .fetch_one(&db.pool)
            .await
            .expect("read the row");
        assert_eq!(outcome, "UNMATCHED", "the batch settles instead of waiting on a PENDING row");

        let _ = std::fs::remove_dir_all(&base);
    }

    fn names_in(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string()).collect();
        v.sort();
        v
    }

    /// #261: one host folder as both watched and unmatched. Every sweep parked each file it couldn't
    /// import into the folder it had just read it from - 1.4.9 renamed it "(copy 1)" each run, and
    /// before that the cross-mount move deleted it. The sweep now refuses, says why, and touches
    /// nothing: no conversion, no move, no rename.
    #[tokio::test]
    async fn a_sweep_refuses_when_unmatched_is_the_watched_folder_and_touches_nothing() {
        let base = std::env::temp_dir().join(format!("omnibus_shared_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).expect("create temp dir");
        let db = handoff_db(&base).await;
        let shared = base.join("quarantine");
        std::fs::create_dir_all(&shared).unwrap();
        std::fs::write(shared.join("Batman 001.cbz"), b"no comicinfo").unwrap();
        let shared_str = shared.to_string_lossy().to_string();

        let err = sweep_folders(db, shared_str.clone(), shared_str.clone()).await.expect_err("the sweep refuses");

        let msg = err.to_string();
        assert!(msg.contains(&format!("({0}) is the watched folder ({0}) or inside it", shared_str)), "it says why: {}", msg);
        assert!(msg.contains("OMNIBUS_AWAITING_MATCH_DIR"), "and how to fix it: {}", msg);
        assert_eq!(names_in(&shared), vec!["Batman 001.cbz"], "the file keeps its name, nothing is left beside it");
        assert_eq!(std::fs::read(shared.join("Batman 001.cbz")).unwrap(), b"no comicinfo");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn a_sweep_refuses_when_unmatched_is_inside_the_watched_folder() {
        let base = std::env::temp_dir().join(format!("omnibus_nested_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).expect("create temp dir");
        let db = handoff_db(&base).await;
        let watched = base.join("watched");
        let unmatched = watched.join("unmatched");
        std::fs::create_dir_all(&unmatched).unwrap();
        std::fs::write(watched.join("Batman 001.cbz"), b"no comicinfo").unwrap();

        let (watched_str, unmatched_str) = (watched.to_string_lossy().to_string(), unmatched.to_string_lossy().to_string());
        let err = sweep_folders(db, watched_str.clone(), unmatched_str.clone()).await.expect_err("the sweep refuses");

        assert!(err.to_string().contains(&format!("({}) is the watched folder ({}) or inside it", unmatched_str, watched_str)), "{}", err);
        assert_eq!(names_in(&watched), vec!["Batman 001.cbz", "unmatched"]);
        assert!(names_in(&unmatched).is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The usual setup gets past the check. This fixture has no settings or library tables, so the
    /// sweep stops at its first query - after the check, which is what this pins.
    #[tokio::test]
    async fn a_sweep_with_unmatched_of_its_own_gets_past_the_check() {
        let base = std::env::temp_dir().join(format!("omnibus_apart_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).expect("create temp dir");
        let db = handoff_db(&base).await;
        let (watched, unmatched) = (base.join("watched"), base.join("unmatched"));
        std::fs::create_dir_all(&watched).unwrap();
        std::fs::create_dir_all(&unmatched).unwrap();
        std::fs::write(watched.join("Batman 001.cbz"), b"no comicinfo").unwrap();

        let res = sweep_folders(db, watched.to_string_lossy().to_string(), unmatched.to_string_lossy().to_string()).await;

        if let Err(e) = &res {
            assert!(!e.to_string().contains("or inside it"), "a folder of its own is never refused: {}", e);
        }
        assert!(names_in(&unmatched).is_empty(), "the probe is removed");
        let _ = std::fs::remove_dir_all(&base);
    }

    // #271: a file whose only Annual sign is its <Format> but whose ComicInfo carries the issue id of
    // the run's same-number row is that run issue: it fills the run's row under the run's name. With
    // no run issue's id the Format still decides, as before.
    #[tokio::test]
    async fn a_format_only_annual_with_a_run_issues_id_fills_the_runs_row() {
        let base = std::env::temp_dir().join(format!("omnibus_ws271_{}", uuid::Uuid::new_v4()));
        let (watched, unmatched, lib) = (base.join("watched"), base.join("unmatched"), base.join("lib"));
        let series_dir = lib.join("DC Comics").join("Worlds Finest (2022)");
        for d in [&watched, &unmatched, &series_dir] {
            std::fs::create_dir_all(d).unwrap();
        }
        let db = handoff_db(&base).await;
        for ddl in [
            r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#,
            r#"CREATE TABLE "Library" (id TEXT PRIMARY KEY, name TEXT, path TEXT, "isDefault" BOOLEAN NOT NULL DEFAULT false, "isManga" BOOLEAN NOT NULL DEFAULT false)"#,
            r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, name TEXT, publisher TEXT, year INTEGER, "folderPath" TEXT, "metadataId" TEXT,
                "metadataSource" TEXT, "matchState" TEXT, "isManga" BOOLEAN NOT NULL DEFAULT false, "seriesGroup" TEXT, "libraryId" TEXT,
                imprint TEXT, "hasCustomMetadata" BOOLEAN NOT NULL DEFAULT false, "updatedAt" DATETIME)"#,
            r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, number TEXT, "isAnnual" BOOLEAN NOT NULL DEFAULT false, status TEXT,
                "filePath" TEXT, name TEXT, description TEXT, writers TEXT, artists TEXT, characters TEXT, "matchState" TEXT,
                "metadataId" TEXT, "metadataSource" TEXT, "pageCount" INTEGER NOT NULL DEFAULT 0, "releaseDate" TEXT,
                "attachedVolumeId" TEXT, "fileAddedAt" DATETIME, "createdAt" DATETIME)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.expect("create table");
        }
        sqlx::query(r#"INSERT INTO "Library" (id, name, path, "isDefault") VALUES ('lib', 'Comics', $1, true)"#)
            .bind(lib.to_string_lossy().to_string()).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Series" (id, name, publisher, year, "folderPath", "metadataId", "metadataSource", "matchState", "libraryId")
                       VALUES ('wf', 'Worlds Finest', 'DC Comics', 2022, $1, '141907', 'COMICVINE', 'MATCHED', 'lib')"#)
            .bind(series_dir.to_string_lossy().to_string()).execute(&db.pool).await.unwrap();
        // The run's #2 (WANTED); an annual row and a Special's lane row that hold ids too - neither is
        // the run, so a file carrying their ids proves nothing about the run.
        for (id, number, annual, lane, mid) in [
            ("run_2", "2", false, None, "911244"),
            ("ann_4", "4", true, None, "911246"),
            ("sp_5", "5", false, Some("av_special"), "911247"),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "Issue" (id, "seriesId", number, "isAnnual", "attachedVolumeId", status, "metadataId", "metadataSource", "matchState")
                   VALUES ($1, 'wf', $2, {}, $3, 'WANTED', $4, 'COMICVINE', 'MATCHED')"#,
                if annual { "true" } else { "false" }
            )))
            .bind(id).bind(number).bind(lane).bind(mid).execute(&db.pool).await.unwrap();
        }
        let drop_in = |name: &str, number: &str, issue_id: &str| {
            use std::io::Write as _;
            let mut zw = zip::ZipWriter::new(std::fs::File::create(watched.join(name)).unwrap());
            zw.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(format!(
                r#"<?xml version="1.0"?><ComicInfo><Series>Worlds Finest</Series><Number>{number}</Number><Year>2022</Year><Format>Annual</Format><Publisher>DC Comics</Publisher><ComicVineVolumeId>141907</ComicVineVolumeId><ComicVineIssueId>{issue_id}</ComicVineIssueId></ComicInfo>"#
            ).as_bytes()).unwrap();
            zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.finish().unwrap();
        };
        drop_in("Worlds Finest 002.cbz", "2", "911244");
        drop_in("Worlds Finest 003.cbz", "3", "555555");
        drop_in("Worlds Finest 004.cbz", "4", "911246");
        drop_in("Worlds Finest 005.cbz", "5", "911247");

        let (imported, _, _) = sweep_folders(db.clone(), watched.to_string_lossy().to_string(), unmatched.to_string_lossy().to_string())
            .await.expect("the sweep runs");
        assert_eq!(imported, 4);

        let rows: Vec<(String, String, i64, Option<String>)> = sqlx::query_as(
            r#"SELECT id, number, CAST("isAnnual" AS INTEGER), "filePath" FROM "Issue" ORDER BY number, id"#,
        ).fetch_all(&db.pool).await.unwrap();
        let file_of = |f: &Option<String>| f.clone().unwrap_or_default();
        let row = |id: &str| rows.iter().find(|r| r.0 == id).cloned().unwrap_or_else(|| panic!("no row {id}: {rows:?}"));
        let run2 = row("run_2");
        assert_eq!(run2.2, 0);
        assert!(run2.3.is_some() && !file_of(&run2.3).contains("Annual"), "the run's #2 takes the file, named as the run's issue: {rows:?}");
        let new3: Vec<_> = rows.iter().filter(|r| r.1 == "3").collect();
        assert_eq!(new3.len(), 1);
        assert!(new3[0].2 == 1 && file_of(&new3[0].3).contains("Annual"), "no run issue's id: the Format still decides");
        // An annual row's id is no run issue's: the file is that annual's.
        let ann4 = row("ann_4");
        assert!(ann4.2 == 1 && file_of(&ann4.3).contains("Annual"), "{rows:?}");
        // A lane row's id is no run issue's either: the file stays an annual of its own.
        assert!(row("sp_5").3.is_none(), "the Special's row is untouched: {rows:?}");
        let new5: Vec<_> = rows.iter().filter(|r| r.1 == "5" && r.0 != "sp_5").collect();
        assert!(new5.len() == 1 && new5[0].2 == 1, "{rows:?}");
        assert_eq!(rows.len(), 5, "{rows:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// #295: a library with one series ('wf', Worlds Finest) for the second-copy tests below.
    async fn second_copy_fixture(tag: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf, Db) {
        let base = std::env::temp_dir().join(format!("omnibus_ws295_{}_{}", tag, uuid::Uuid::new_v4()));
        let (watched, unmatched, lib) = (base.join("watched"), base.join("unmatched"), base.join("lib"));
        let series_dir = lib.join("DC Comics").join("Worlds Finest (2022)");
        for d in [&watched, &unmatched, &series_dir] {
            std::fs::create_dir_all(d).unwrap();
        }
        let db = handoff_db(&base).await;
        for ddl in [
            r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#,
            r#"CREATE TABLE "Library" (id TEXT PRIMARY KEY, name TEXT, path TEXT, "isDefault" BOOLEAN NOT NULL DEFAULT false, "isManga" BOOLEAN NOT NULL DEFAULT false)"#,
            r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, name TEXT, publisher TEXT, year INTEGER, "folderPath" TEXT, "metadataId" TEXT,
                "metadataSource" TEXT, "matchState" TEXT, "isManga" BOOLEAN NOT NULL DEFAULT false, "seriesGroup" TEXT, "libraryId" TEXT,
                imprint TEXT, "hasCustomMetadata" BOOLEAN NOT NULL DEFAULT false, "updatedAt" DATETIME)"#,
            r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, number TEXT, "isAnnual" BOOLEAN NOT NULL DEFAULT false, status TEXT,
                "filePath" TEXT, name TEXT, description TEXT, writers TEXT, artists TEXT, characters TEXT, "matchState" TEXT,
                "metadataId" TEXT, "metadataSource" TEXT, "pageCount" INTEGER NOT NULL DEFAULT 0, "releaseDate" TEXT,
                "attachedVolumeId" TEXT, "fileAddedAt" DATETIME, "createdAt" DATETIME)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.expect("create table");
        }
        sqlx::query(r#"INSERT INTO "Library" (id, name, path, "isDefault") VALUES ('lib', 'Comics', $1, true)"#)
            .bind(lib.to_string_lossy().to_string()).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Series" (id, name, publisher, year, "folderPath", "metadataId", "metadataSource", "matchState", "libraryId")
                       VALUES ('wf', 'Worlds Finest', 'DC Comics', 2022, $1, '141907', 'COMICVINE', 'MATCHED', 'lib')"#)
            .bind(series_dir.to_string_lossy().to_string()).execute(&db.pool).await.unwrap();
        (base, watched, unmatched, series_dir, db)
    }

    /// A comic for the watched folder, its ComicInfo naming Worlds Finest and the given number;
    /// `marker` (the Title) tells two copies of one issue apart.
    fn drop_comic(watched: &Path, name: &str, number: &str, marker: &str) {
        let mut zw = zip::ZipWriter::new(std::fs::File::create(watched.join(name)).unwrap());
        zw.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
        zw.write_all(format!(
            r#"<?xml version="1.0"?><ComicInfo><Series>Worlds Finest</Series><Number>{number}</Number><Year>2022</Year><Title>{marker}</Title><Publisher>DC Comics</Publisher><ComicVineVolumeId>141907</ComicVineVolumeId></ComicInfo>"#
        ).as_bytes()).unwrap();
        zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
        zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
        zw.finish().unwrap();
    }

    async fn sweep(db: &Db, watched: &Path, unmatched: &Path) -> (i32, i32) {
        let (imported, parked, _) = sweep_folders(db.clone(), watched.to_string_lossy().to_string(), unmatched.to_string_lossy().to_string())
            .await.expect("the sweep runs");
        (imported, parked)
    }

    async fn rows_for(db: &Db, number: &str) -> Vec<(String, Option<String>)> {
        sqlx::query_as(r#"SELECT id, "filePath" FROM "Issue" WHERE number = $1 ORDER BY id"#)
            .bind(number).fetch_all(&db.pool).await.unwrap()
    }

    // #295 (and #293's rule): a file dropped for an issue whose row already has its file on disk
    // is a second copy. It is parked in /unmatched; the row and the library's file stay as they
    // were. Another issue dropped beside it imports as usual.
    #[tokio::test]
    async fn a_dropped_copy_of_an_issue_the_library_has_is_parked_not_filed() {
        let (base, watched, unmatched, series_dir, db) = second_copy_fixture("copy").await;
        let held = series_dir.join("Worlds Finest #002 (an older name).cbz");
        std::fs::write(&held, b"the library's copy").unwrap();
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, status, "filePath", "metadataId", "metadataSource", "matchState")
                       VALUES ('run_2', 'wf', '2', 'DOWNLOADED', $1, '911244', 'COMICVINE', 'MATCHED')"#)
            .bind(held.to_string_lossy().to_string()).execute(&db.pool).await.unwrap();
        drop_comic(&watched, "Worlds Finest 002.cbz", "2", "a second copy");
        drop_comic(&watched, "Worlds Finest 003.cbz", "3", "a new issue");

        assert_eq!(sweep(&db, &watched, &unmatched).await, (1, 1));

        assert_eq!(rows_for(&db, "2").await, vec![("run_2".to_string(), Some(held.to_string_lossy().to_string()))]);
        assert_eq!(std::fs::read(&held).unwrap(), b"the library's copy");
        assert_eq!(names_in(&unmatched), vec!["Worlds Finest 002.cbz".to_string()], "the copy is parked for review");
        assert_eq!(names_in(&series_dir).iter().filter(|n| n.contains("002")).count(), 1, "{:?}", names_in(&series_dir));
        let new3 = rows_for(&db, "3").await;
        assert!(new3.len() == 1 && new3[0].1.as_deref().is_some_and(|f| Path::new(f).is_file()), "{new3:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    // #276: a .cbz that is really a 7z is converted like a .cb7 before its ComicInfo.xml is read, so
    // it files into its series as a real .cbz instead of being taken for a zip without one.
    #[tokio::test]
    async fn a_dropped_cbz_that_is_really_a_7z_files_as_a_real_cbz() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let (base, watched, unmatched, _series_dir, db) = second_copy_fixture("sevenz").await;
        crate::converter::test_support::make_7z(&watched, "Worlds Finest 004.cbz", &[
            ("01.jpg", &[0xFF, 0xD8, 0xFF, 0xE0]),
            ("ComicInfo.xml", br#"<?xml version="1.0"?><ComicInfo><Series>Worlds Finest</Series><Number>4</Number><Year>2022</Year><Publisher>DC Comics</Publisher><ComicVineVolumeId>141907</ComicVineVolumeId></ComicInfo>"#),
        ]);

        assert_eq!(sweep(&db, &watched, &unmatched).await, (1, 0));

        let rows = rows_for(&db, "4").await;
        let filed = rows.first().and_then(|r| r.1.clone()).unwrap_or_default();
        assert!(crate::converter::is_zip_archive(Path::new(&filed)), "filed as a real .cbz: {rows:?}");
        assert!(names_in(&unmatched).is_empty(), "{:?}", names_in(&unmatched));
        let _ = std::fs::remove_dir_all(&base);
    }

    // beta.062: an EPUB dropped in the watched folder is filed under its own extension, byte for byte -
    // Auto-Convert (on here, the default) never touches it - with its page count.
    #[tokio::test]
    async fn a_dropped_epub_is_filed_as_an_epub_and_left_as_it_is() {
        let (base, watched, unmatched, _series_dir, db) = second_copy_fixture("epub").await;
        let path = watched.join("Worlds Finest 006.epub");
        {
            let mut zw = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            let stored = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            zw.start_file("mimetype", stored).unwrap();
            zw.write_all(b"application/epub+zip").unwrap();
            zw.start_file("META-INF/container.xml", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#).unwrap();
            zw.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(br#"<?xml version="1.0"?><ComicInfo><Series>Worlds Finest</Series><Number>6</Number><Year>2022</Year><Publisher>DC Comics</Publisher><ComicVineVolumeId>141907</ComicVineVolumeId></ComicInfo>"#).unwrap();
            for (name, bytes) in [("OEBPS/images/01.jpg", [0xFF, 0xD8, 0xFF, 0xE0]), ("OEBPS/images/02.jpg", [0xFF, 0xD8, 0xFF, 0xE1])] {
                zw.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
                zw.write_all(&bytes).unwrap();
            }
            zw.finish().unwrap();
        }
        let bytes = std::fs::read(&path).unwrap();

        assert_eq!(sweep(&db, &watched, &unmatched).await, (1, 0));

        let (filed, pages) = filed_row(&db, "6").await;
        assert_eq!(file_name_of(&filed), "Worlds Finest #006.epub", "filed under its own extension");
        assert_eq!(std::fs::read(&filed).unwrap(), bytes, "the EPUB is untouched");
        assert_eq!(pages, 2);
        assert!(names_in(&unmatched).is_empty(), "{:?}", names_in(&unmatched));
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Auto-Convert CBR/RAR to CBZ turned off (Settings → Library & Files).
    async fn auto_convert_off(db: &Db) {
        sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('cbr_conversion_enabled', 'false')"#)
            .execute(&db.pool).await.unwrap();
    }

    /// A 7z comic for the watched folder: two pages and a ComicInfo.xml naming Worlds Finest and the
    /// given number. Returns the archive's bytes.
    fn drop_7z(watched: &Path, name: &str, number: &str) -> Vec<u8> {
        let xml = format!(
            r#"<?xml version="1.0"?><ComicInfo><Series>Worlds Finest</Series><Number>{number}</Number><Year>2022</Year><Publisher>DC Comics</Publisher><ComicVineVolumeId>141907</ComicVineVolumeId></ComicInfo>"#
        );
        let path = crate::converter::test_support::make_7z(watched, name, &[
            ("01.jpg", &[0xFF, 0xD8, 0xFF, 0xE0]),
            ("02.jpg", &[0xFF, 0xD8, 0xFF, 0xE1]),
            ("ComicInfo.xml", xml.as_bytes()),
        ]);
        std::fs::read(path).unwrap()
    }

    /// The file and page count of the issue row with this number.
    async fn filed_row(db: &Db, number: &str) -> (String, i64) {
        let (file, pages): (Option<String>, i64) =
            sqlx::query_as(r#"SELECT "filePath", CAST("pageCount" AS INTEGER) FROM "Issue" WHERE number = $1"#)
                .bind(number).fetch_one(&db.pool).await.unwrap();
        (file.unwrap_or_default(), pages)
    }

    fn file_name_of(file: &str) -> String {
        Path::new(file).file_name().unwrap_or_default().to_string_lossy().to_string()
    }

    // Auto-Convert off: the watched folder leaves a 7z as it is. Its ComicInfo.xml is read straight
    // from the archive, and it is filed under its own extension with its real page count.
    #[tokio::test]
    async fn with_auto_convert_off_a_dropped_cb7_is_filed_as_it_is() {
        let (base, watched, unmatched, _series_dir, db) = second_copy_fixture("off_cb7").await;
        auto_convert_off(&db).await;
        let bytes = drop_7z(&watched, "Worlds Finest 004.cb7", "4");

        assert_eq!(sweep(&db, &watched, &unmatched).await, (1, 0));

        let (filed, pages) = filed_row(&db, "4").await;
        assert_eq!(file_name_of(&filed), "Worlds Finest #004.cb7", "filed under its own extension");
        assert_eq!(std::fs::read(&filed).unwrap(), bytes, "the archive is untouched");
        assert_eq!(pages, 2);
        assert!(names_in(&unmatched).is_empty(), "{:?}", names_in(&unmatched));
        let _ = std::fs::remove_dir_all(&base);
    }

    // #276's disguise with Auto-Convert off: a 7z named .cbz is filed as the .cb7 it is - never under
    // a .cbz name, which every ComicInfo.xml write would fail on.
    #[tokio::test]
    async fn with_auto_convert_off_a_cbz_that_is_really_a_7z_is_filed_as_a_cb7() {
        let (base, watched, unmatched, _series_dir, db) = second_copy_fixture("off_disguised").await;
        auto_convert_off(&db).await;
        let bytes = drop_7z(&watched, "Worlds Finest 005.cbz", "5");

        assert_eq!(sweep(&db, &watched, &unmatched).await, (1, 0));

        let (filed, pages) = filed_row(&db, "5").await;
        assert_eq!(file_name_of(&filed), "Worlds Finest #005.cb7", "filed under its real extension");
        assert_eq!(std::fs::read(&filed).unwrap(), bytes, "the archive is untouched");
        assert_eq!(pages, 2);
        let _ = std::fs::remove_dir_all(&base);
    }

    // Auto-Convert on, but the conversion is refused (a .cbz of that name is already beside the .cb7):
    // the .cb7 is still read and filed as it is, instead of being parked for want of a ComicInfo.xml.
    #[tokio::test]
    async fn a_cb7_whose_conversion_is_refused_is_still_filed_as_it_is() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let (base, watched, unmatched, _series_dir, db) = second_copy_fixture("refused").await;
        let bytes = drop_7z(&watched, "Worlds Finest 006.cb7", "6");
        drop_comic(&watched, "Worlds Finest 006.cbz", "7", "the zip beside it");

        assert_eq!(sweep(&db, &watched, &unmatched).await, (2, 0));

        let (filed, pages) = filed_row(&db, "6").await;
        assert_eq!(file_name_of(&filed), "Worlds Finest #006.cb7");
        assert_eq!(std::fs::read(&filed).unwrap(), bytes);
        assert_eq!(pages, 2);
        assert!(names_in(&unmatched).is_empty(), "{:?}", names_in(&unmatched));
        let _ = std::fs::remove_dir_all(&base);
    }

    // Auto-Convert off with a RAR: the .cbr stays a RAR. The fixture's ComicInfo.xml has no volume id,
    // so the file is parked in /unmatched - as the .cbr it is, not a converted .cbz.
    #[tokio::test]
    async fn with_auto_convert_off_a_dropped_cbr_stays_a_rar() {
        if !crate::converter::test_support::unrar_or_skip() {
            return;
        }
        let (base, watched, unmatched, _series_dir, db) = second_copy_fixture("off_cbr").await;
        auto_convert_off(&db).await;
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/comicinfo_pack.cbr");
        std::fs::copy(&fixture, watched.join("Wolverine 003.cbr")).unwrap();

        assert_eq!(sweep(&db, &watched, &unmatched).await, (0, 1));

        assert_eq!(names_in(&unmatched), vec!["Wolverine 003.cbr".to_string()]);
        assert_eq!(std::fs::read(unmatched.join("Wolverine 003.cbr")).unwrap(), std::fs::read(&fixture).unwrap());
        let _ = std::fs::remove_dir_all(&base);
    }

    // The watched folder reads ComicInfo.xml from every archive the engine reads, not only a zip.
    // The fixtures hold the same ComicInfo.xml as a 7z and as a RAR.
    fn assert_wolverine(info: Option<ComicInfo>) {
        let info = info.expect("ComicInfo.xml is read");
        assert_eq!(info.series.as_deref(), Some("Wolverine"));
        assert_eq!(info.number.as_deref(), Some("3"));
        assert_eq!(info.web.as_deref(), Some("https://comicvine.gamespot.com/wolverine-3/4000-1071543/"));
    }

    #[test]
    fn comicinfo_is_read_from_a_7z() {
        assert_wolverine(extract_comicinfo(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/comicinfo_pack.cb7")));
    }

    #[test]
    fn comicinfo_is_read_from_a_rar() {
        if !crate::converter::test_support::unrar_or_skip() {
            return;
        }
        assert_wolverine(extract_comicinfo(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/comicinfo_pack.cbr")));
    }

    // The same copy under the name the library's file already has used to replace that file.
    #[tokio::test]
    async fn a_dropped_copy_never_overwrites_the_file_at_its_name() {
        let (base, watched, unmatched, _series_dir, db) = second_copy_fixture("same_name").await;
        drop_comic(&watched, "Worlds Finest 003.cbz", "3", "the first copy");
        assert_eq!(sweep(&db, &watched, &unmatched).await, (1, 0));
        let first = rows_for(&db, "3").await;
        let held = first[0].1.clone().expect("the first copy has the row");
        let held_bytes = std::fs::read(&held).unwrap();

        drop_comic(&watched, "Worlds Finest 003.cbz", "3", "a later copy");
        assert_eq!(sweep(&db, &watched, &unmatched).await, (0, 1));

        assert_eq!(rows_for(&db, "3").await, first);
        assert_eq!(std::fs::read(&held).unwrap(), held_bytes, "the library's file is untouched");
        assert_eq!(names_in(&unmatched), vec!["Worlds Finest 003.cbz".to_string()]);
        let _ = std::fs::remove_dir_all(&base);
    }

    // #286: a watched-folder file is filed into the folder its series had when the file was read. If
    // another import moved the series meanwhile, writing that folder back pointed the series at the
    // old folder again - a second folder. An existing series keeps the folder it has now; a new
    // series is created with the folder its first file went to.
    #[tokio::test]
    async fn the_watched_folder_never_writes_back_an_existing_series_folder() {
        let (base, _watched, _unmatched, series_dir, db) = second_copy_fixture("writeback").await;
        let read_before = series_dir.to_string_lossy().to_string();
        let moved = base.join("lib").join("DC Comics").join("Worlds Finest (2023)").to_string_lossy().to_string();
        sqlx::query(r#"UPDATE "Series" SET "folderPath" = $1 WHERE id = 'wf'"#).bind(&moved).execute(&db.pool).await.unwrap();

        upsert_series_row(&db, "wf", "Worlds Finest", "DC Comics", 2022, &read_before, "141907", "COMICVINE", false, None, "lib")
            .await.expect("upsert");
        upsert_series_row(&db, "new_series", "Batman", "DC Comics", 2016, "/lib/DC Comics/Batman (2016)", "796", "COMICVINE", false, None, "lib")
            .await.expect("insert");

        let folder_of = |id: &'static str| {
            let db = db.clone();
            async move {
                sqlx::query_scalar::<_, String>(r#"SELECT "folderPath" FROM "Series" WHERE id = $1"#).bind(id).fetch_one(&db.pool).await.unwrap()
            }
        };
        assert_eq!(folder_of("wf").await, moved, "the series keeps the folder it was moved to");
        assert_eq!(folder_of("new_series").await, "/lib/DC Comics/Batman (2016)");
        let _ = std::fs::remove_dir_all(&base);
    }

    // A row whose file is gone (renamed or deleted outside Omnibus) takes the dropped file, as before.
    #[tokio::test]
    async fn a_dropped_file_fills_a_row_whose_file_is_gone() {
        let (base, watched, unmatched, series_dir, db) = second_copy_fixture("gone").await;
        let gone = series_dir.join("Worlds Finest #002 (deleted).cbz").to_string_lossy().to_string();
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, status, "filePath", "metadataId", "metadataSource", "matchState")
                       VALUES ('run_2', 'wf', '2', 'DOWNLOADED', $1, '911244', 'COMICVINE', 'MATCHED')"#)
            .bind(&gone).execute(&db.pool).await.unwrap();
        drop_comic(&watched, "Worlds Finest 002.cbz", "2", "the replacement");

        assert_eq!(sweep(&db, &watched, &unmatched).await, (1, 0));

        let rows = rows_for(&db, "2").await;
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0].0, "run_2");
        assert!(rows[0].1.as_deref().is_some_and(|f| f != gone && Path::new(f).is_file()), "{rows:?}");
        let _ = std::fs::remove_dir_all(&base);
    }
}
