use anyhow::Result;
use crate::db::Db;
use sqlx::Row;
use std::path::Path;
use tokio::task::JoinSet;

/// One per-series row in the storage_deep_dive_cache JSON the dashboard reads (admin/storage/route.ts).
/// Field names must match the Node shape exactly (camelCase for isManga/issueCount/sizeBytes).
#[derive(serde::Serialize)]
struct StorageEntry {
    id: String,
    name: String,
    publisher: String,
    #[serde(rename = "isManga")]
    is_manga: bool,
    #[serde(rename = "issueCount")]
    issue_count: i64,
    path: String,
    #[serde(rename = "sizeBytes")]
    size_bytes: u64,
}

const CLEAR_STATUS_CHUNK_SIZE: usize = 1_000;

/// Restores DOWNLOADED only when the status and checked path still match.
/// Each statement binds one status plus two values per issue.
async fn clear_status(db: &Db, from: &str, checked_files: &[(String, String)]) -> Result<u64> {
    if checked_files.is_empty() {
        return Ok(0);
    }

    let mut tx = db.pool.begin().await?;
    let mut cleared = 0;
    for chunk in checked_files.chunks(CLEAR_STATUS_CHUNK_SIZE) {
        // IN (VALUES ...) supports composite matching on SQLite and Postgres.
        let pairs = (0..chunk.len())
            .map(|i| {
                let id_param = 2 + i * 2;
                let path_param = id_param + 1;
                format!("(${id_param}, ${path_param})")
            })
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            r#"UPDATE "Issue" SET status = 'DOWNLOADED'
               WHERE status = $1 AND (id, "filePath") IN (VALUES {pairs})"#
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql.as_str())).bind(from);
        for (id, file_path) in chunk {
            query = query.bind(id).bind(file_path);
        }
        cleared += query.execute(&mut *tx).await?.rows_affected();
    }
    tx.commit().await?;
    Ok(cleared)
}

pub async fn run_ghost_check(db: Db) -> Result<(i32, i32, String)> {
    // Drive-online guard (parity with the Node DIAGNOSTICS job's drivesOnline check): if ANY configured
    // library drive is offline, skip the whole pass. Otherwise an unmounted/disconnected volume makes
    // every Issue's file look missing and would flip the entire library to status='MISSING'. Self-heals
    // once the drive is back.
    let library_paths: Vec<String> = sqlx::query_scalar(r#"SELECT path FROM "Library""#)
        .fetch_all(&db.pool).await.unwrap_or_default();
    for lib_path in &library_paths {
        if !Path::new(lib_path).exists() {
            log::warn!("[Ghost Check] Drive offline ({}); skipping ghost check to avoid mass-marking issues MISSING.", lib_path);
            return Ok((0, 0, format!("Ghost check skipped: library drive offline ({}).", lib_path)));
        }
    }

    let issues = sqlx::query(r#"SELECT id, "filePath", status FROM "Issue" WHERE "filePath" IS NOT NULL"#)
        .fetch_all(&db.pool).await?;

    let cfg = crate::engine_config::EngineConfig::load(&db.pool).await;
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(cfg.scan_workers));
    let mut join_set = JoinSet::new();

    for row in issues {
        let id: String = row.get("id");
        let file_path: String = row.get("filePath");
        let was_missing = row.try_get::<Option<String>, _>("status").ok().flatten().as_deref() == Some("MISSING");
        let sem = sem.clone();
        join_set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            tokio::task::spawn_blocking(move || {
                let exists = Path::new(&file_path).exists();
                (id, file_path, exists, was_missing)
            })
                .await
                .unwrap_or((String::new(), String::new(), true, false))
        });
    }

    let mut total_checked = 0;
    let mut missing_ids: Vec<String> = Vec::new();
    let mut found_files = Vec::new();

    while let Some(res) = join_set.join_next().await {
        if let Ok((id, file_path, exists, was_missing)) = res {
            total_checked += 1;
            if !exists {
                log::debug!("[Ghost Check Debug] File is missing -> marking MISSING: {}", file_path);
                missing_ids.push(id);
            } else if was_missing {
                log::debug!("[Ghost Check Debug] File is back -> clearing MISSING: {}", file_path);
                found_files.push((id, file_path));
            }
        }
    }

    match clear_status(&db, "MISSING", &found_files).await {
        Ok(n) if n > 0 => log::info!("[Ghost Check] Cleared MISSING on {} issues whose file exists again.", n),
        Ok(_) => {}
        Err(e) => log::error!("[Ghost Check] Failed to clear MISSING on {} issues: {:?}", found_files.len(), e),
    }

    // One bulk UPDATE instead of one-per-missing-issue. Portable IN (...) list — `= ANY($1)`
    // array binds are Postgres-only (see src/db.rs).
    let missing_count = missing_ids.len() as i32;
    if !missing_ids.is_empty() {
        let sql = format!(r#"UPDATE "Issue" SET status = 'MISSING' WHERE id IN ({})"#, Db::in_placeholders(1, missing_ids.len()));
        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
        for id in &missing_ids {
            q = q.bind(id);
        }
        if let Err(e) = q.execute(&db.pool).await {
            log::error!("[Ghost Check] Failed to mark {} issues MISSING: {:?}", missing_count, e);
        }
    }

    Ok((total_checked, missing_count, format!("Ghost check complete. Scanned {} files. Found {} missing.", total_checked, missing_count)))
}

/// The bytes in every file under `folder` (hidden entries skipped); 0 when it doesn't exist. Each
/// series' walk already has a blocking thread of its own (up to scan_workers at once), so it walks
/// there rather than on rayon's shared pool, where the walks ran on top of each other (#282).
fn folder_size(folder: &str) -> u64 {
    if !Path::new(folder).exists() {
        return 0;
    }
    crate::walk::serial(Path::new(folder))
        .flatten()
        .filter(|e| e.file_type().is_file())
        .filter_map(|e| e.metadata().ok())
        .map(|m| m.len())
        .sum()
}

pub async fn run_storage_scan(db: Db) -> Result<(i32, u64, String)> {
    // Pull the fields the dashboard needs (name/publisher/isManga/issueCount) in one grouped query.
    let series = sqlx::query(
        // isManga is CAST for the Any driver (no SQLite BOOLEAN mapping).
        r#"SELECT s.id, s.name, s.publisher, CAST(s."isManga" AS INTEGER) AS "isManga", s."folderPath",
                  COUNT(i.id) AS issue_count
           FROM "Series" s
           LEFT JOIN "Issue" i ON i."seriesId" = s.id
           WHERE s."folderPath" IS NOT NULL
           GROUP BY s.id"#
    )
    .fetch_all(&db.pool).await?;

    let cfg = crate::engine_config::EngineConfig::load(&db.pool).await;
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(cfg.scan_workers));
    let mut join_set = JoinSet::new();

    for row in series {
        let id: String = row.get("id");
        let name: String = row.try_get("name").unwrap_or_default();
        let publisher: String = row
            .try_get::<Option<String>, _>("publisher")
            .ok()
            .flatten()
            .unwrap_or_else(|| "Unknown".to_string());
        let is_manga: bool = row.try_get::<i64, _>("isManga").map(|v| v != 0).unwrap_or(false);
        let issue_count: i64 = row.try_get("issue_count").unwrap_or(0);
        let folder_path: String = row.get("folderPath");
        let sem = sem.clone();

        join_set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            let fp = folder_path.clone();
            let nm = name.clone();
            // Only the directory walk runs on the blocking pool; the StorageEntry is built out here so a
            // panicked walk still yields a valid (size 0) entry rather than losing the row.
            let size_bytes = tokio::task::spawn_blocking(move || {
                log::debug!("[Storage Scan Debug] Calculating size for \"{}\" at {}", nm, fp);
                folder_size(&fp)
            })
            .await
            .unwrap_or(0);
            StorageEntry { id, name, publisher, is_manga, issue_count, path: folder_path, size_bytes }
        });
    }

    let mut storage_data: Vec<StorageEntry> = Vec::new();
    let mut total_size_bytes: u64 = 0;
    let mut size_ids: Vec<String> = Vec::new();
    let mut size_vals: Vec<f64> = Vec::new();

    while let Some(res) = join_set.join_next().await {
        if let Ok(entry) = res {
            total_size_bytes += entry.size_bytes;
            size_ids.push(entry.id.clone());
            size_vals.push(entry.size_bytes as f64);
            storage_data.push(entry);
        }
    }

    // Persist per-series sizes as one UPDATE per series. The old Postgres-only bulk form
    // (unnest'd parallel arrays) cannot pass through the Any driver — it has no array binds on
    // either backend — and this is a scheduled job whose cost is the filesystem walk above, not
    // these writes (SQLite: local file; Postgres: ~1ms round-trips inside a minutes-long job).
    for (id, size) in size_ids.iter().zip(size_vals.iter()) {
        if let Err(e) = sqlx::query(r#"UPDATE "Series" SET "size" = $1 WHERE id = $2"#)
            .bind(size)
            .bind(id)
            .execute(&db.pool).await
        {
            log::error!("[Storage Scan] Failed to update size for series {}: {:?}", id, e);
        }
    }

    let processed_count = storage_data.len() as i32;

    // Largest-first, matching Node storageData.sort((a, b) => b.sizeBytes - a.sizeBytes).
    storage_data.sort_by_key(|e| std::cmp::Reverse(e.size_bytes));

    // Cache the per-series breakdown under the key the dashboard actually reads.
    let cache_json = serde_json::to_string(&storage_data).unwrap_or_else(|_| "[]".to_string());
    if let Err(e) = sqlx::query(
        r#"INSERT INTO "SystemSetting" (key, value) VALUES ('storage_deep_dive_cache', $1)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#
    ).bind(cache_json).execute(&db.pool).await {
        log::error!("[Storage Scan] Failed to write storage_deep_dive_cache: {:?}", e);
    }

    // Run timestamp as epoch-ms string. Node stores Date.now().toString() and LIBRARY_SCAN parseInt()s it
    // for the 24h re-scan throttle — an RFC3339 string would break that gate.
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis().to_string())
        .unwrap_or_default();
    for key in ["storage_deep_dive_last_run", "last_storage_scan"] {
        if let Err(e) = sqlx::query(
            r#"INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2)
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#
        ).bind(key).bind(&now_ms).execute(&db.pool).await {
            log::error!("[Storage Scan] Failed to write {}: {:?}", key, e);
        }
    }

    // Keep the aggregate total for any consumer that reads it.
    let total_mb = total_size_bytes / 1_048_576;
    if let Err(e) = sqlx::query(
        r#"INSERT INTO "SystemSetting" (key, value) VALUES ('total_library_size_mb', $1)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#
    ).bind(total_mb.to_string()).execute(&db.pool).await {
        log::error!("[Storage Scan] Failed to write total_library_size_mb: {:?}", e);
    }

    log::info!("[Storage Scan] Complete. Processed {} folders. Total Library Size: {} MB.", processed_count, total_mb);

    Ok((processed_count, total_size_bytes, format!("Storage scan complete. Processed {} folders. Total Library Size: {} MB.", processed_count, total_mb)))
}

/// Physical comic files (original-case, forward-slash paths) whose lowercased path is absent from the
/// DB path set. Split out for testing — the case-fold comparison is where orphan false-positives
/// historically crept in (e.g. a drive that reports a different filename case than the DB stored).
fn compute_orphans(
    physical: std::collections::HashSet<String>,
    db_lower: &std::collections::HashSet<String>,
) -> Vec<String> {
    physical.into_iter().filter(|p| !db_lower.contains(&p.to_lowercase())).collect()
}

/// The orphan-scan candidates under one library root, with forward slashes. Node's getPhysicalFiles
/// matches /\.(cbz|cbr|zip)$/i — .rar is excluded (it is tracked as .cbr or pending conversion, not an
/// orphan candidate).
/// beta.062: every comic format the library holds - the scanner and the watched folder file .rar,
/// .cb7 and .epub too, and the scanner's log sends a second copy of any of them here.
fn is_orphan_scanned_ext(ext: &str) -> bool {
    matches!(ext, "cbz" | "cbr" | "zip" | "rar" | "cb7" | "epub")
}

fn physical_comic_files(lib_path: &str) -> Vec<String> {
    if !Path::new(lib_path).exists() {
        return Vec::new();
    }
    crate::walk::parallel(Path::new(lib_path))
        .flatten()
        .filter(|e| e.file_type().is_file())
        .filter(|e| {
            let ext = e.path().extension().unwrap_or_default().to_string_lossy().to_lowercase();
            is_orphan_scanned_ext(&ext)
        })
        .map(|e| e.path().to_string_lossy().replace("\\", "/"))
        .collect()
}

pub async fn run_orphan_scan(db: Db) -> Result<Vec<String>> {
    let libs = sqlx::query(r#"SELECT path FROM "Library""#).fetch_all(&db.pool).await?;
    let mut all_physical_files = std::collections::HashSet::new();

    // 1. Walk the physical hard drives and collect all comic files
    for lib in libs {
        let lib_path: String = lib.get("path");
        all_physical_files.extend(physical_comic_files(&lib_path));
    }

    // 2. Get all DB file paths, normalized + lowercased for case-insensitive comparison (parity with
    //    Node's path.normalize(p).toLowerCase()).
    let issues = sqlx::query(r#"SELECT "filePath" FROM "Issue" WHERE "filePath" IS NOT NULL"#).fetch_all(&db.pool).await?;
    let mut db_files = std::collections::HashSet::new();
    for row in issues {
        let fp: String = row.get("filePath");
        db_files.insert(fp.replace("\\", "/").to_lowercase());
    }

    // 3. Physical files whose lowercased path is absent from the DB set are orphans. Compare
    //    case-insensitively but return the original-case path so the UI shows the real filename.
    Ok(compute_orphans(all_physical_files, &db_files))
}

#[derive(Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrphanOwner {
    id: String,
    name: String,
    folder_path: String,
    #[serde(skip)]
    lane: Option<String>,
    /// How this owner's files are read: an attached volume by its own name, and as manga when the series is.
    #[serde(skip)]
    reads_as: String,
    #[serde(skip)]
    manga: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrphanDetails {
    path: String,
    owner: Option<OrphanOwner>,
    has_other_copy: bool,
}

async fn volume_owner(db: &Db, source: &str, volume: &str) -> Result<Vec<OrphanOwner>> {
    let rows = sqlx::query(
        r#"SELECT id, name, "folderPath", CAST(CASE WHEN "isManga" THEN 1 ELSE 0 END AS BIGINT) AS manga FROM "Series"
           WHERE ("metadataSource" = $1 AND "metadataId" = $2)
              OR ($1 = 'COMICVINE' AND CAST("cvId" AS TEXT) = $2)
              OR ($1 = 'METRON' AND CAST("metronId" AS TEXT) = $2)"#,
    )
    .bind(source).bind(volume).fetch_all(&db.pool).await?;
    if !rows.is_empty() {
        return Ok(rows.into_iter().map(|row| OrphanOwner {
            id: row.get("id"), name: row.get("name"), folder_path: row.get("folderPath"), lane: None,
            reads_as: row.get("name"), manga: row.get::<i64, _>("manga") != 0,
        }).collect());
    }

    // A volume that is also a standalone series keeps its own folder (#239).
    let rows = sqlx::query(
        r#"SELECT s.id, s.name, s."folderPath", a.id AS lane, COALESCE(a.name, s.name) AS "readsAs", CAST(CASE WHEN s."isManga" THEN 1 ELSE 0 END AS BIGINT) AS manga
           FROM "AttachedVolume" a JOIN "Series" s ON s.id = a."seriesId"
           WHERE a."metadataSource" = $1 AND a."volumeId" = $2"#,
    )
    .bind(source).bind(volume).fetch_all(&db.pool).await?;
    Ok(rows.into_iter().map(|row| OrphanOwner {
        id: row.get("id"), name: row.get("name"), folder_path: row.get("folderPath"),
        lane: Some(row.get("lane")),
        reads_as: row.get("readsAs"), manga: row.get::<i64, _>("manga") != 0,
    }).collect())
}

fn orphan_candidate(path: &Path, roots: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    use std::path::Component;
    if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
        return None;
    }
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    if !is_orphan_scanned_ext(&extension) {
        return None;
    }
    let real = path.canonicalize().ok()?;
    // The candidate must be an ordinary file reached through its registered library path.
    // Disallow symlink components below the configured root, even when they point into a library.
    roots.iter().any(|root| {
        path.strip_prefix(root).ok().zip(root.canonicalize().ok())
            .is_some_and(|(relative, canonical_root)| canonical_root.join(relative) == real)
    }).then_some(real).filter(|file| file.is_file())
}

pub(crate) async fn inspect_orphans(db: &Db, paths: Vec<String>) -> Result<Vec<OrphanDetails>> {
    inspect_orphans_with(db, paths, crate::scanner::orphan_evidence).await
}

async fn inspect_orphans_with(
    db: &Db,
    paths: Vec<String>,
    read_evidence: impl Fn(&Path) -> crate::scanner::OrphanEvidence + Copy + Send + 'static,
) -> Result<Vec<OrphanDetails>> {
    use futures_util::{stream, StreamExt};
    use std::collections::{HashMap, HashSet};
    use std::path::PathBuf;

    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let roots: Vec<PathBuf> = sqlx::query_scalar::<_, String>(r#"SELECT path FROM "Library""#)
        .fetch_all(&db.pool).await?.into_iter().map(PathBuf::from).collect();
    let rows = sqlx::query(
        r#"SELECT "seriesId", number, "filePath", "attachedVolumeId", CAST(CASE WHEN "isAnnual" THEN 1 ELSE 0 END AS BIGINT) AS annual
           FROM "Issue" WHERE "filePath" IS NOT NULL"#,
    ).fetch_all(&db.pool).await?;
    let mut indexed = HashSet::new();
    let mut by_series: HashMap<String, Vec<_>> = HashMap::new();
    for row in rows {
        let file: String = row.get("filePath");
        indexed.insert(file.replace('\\', "/").to_lowercase());
        by_series.entry(row.get("seriesId")).or_default().push((
            row.get::<String, _>("number"),
            row.get::<Option<String>, _>("attachedVolumeId"),
            row.get::<i64, _>("annual") != 0,
            PathBuf::from(file),
        ));
    }
    let roots = std::sync::Arc::new(roots);
    // Overlap archive reads without flooding network storage with concurrent opens.
    const ARCHIVE_READ_CONCURRENCY: usize = 4;
    let candidates = stream::iter(paths.into_iter()
        .filter(|path| !indexed.contains(&path.replace('\\', "/").to_lowercase())))
        .map(|path| {
            let roots = roots.clone();
            tokio::task::spawn_blocking(move || {
                let candidate = PathBuf::from(&path);
                let real = orphan_candidate(&candidate, &roots)?;
                let evidence = read_evidence(&candidate);
                Some((path, real, evidence))
            })
        })
        .buffered(ARCHIVE_READ_CONCURRENCY);
    futures_util::pin_mut!(candidates);

    let mut owners: HashMap<(_, _), Vec<OrphanOwner>> = HashMap::new();
    let mut details = Vec::new();
    while let Some(result) = candidates.next().await {
        let (path, real, evidence) = match result {
            Ok(Some(candidate)) => candidate,
            Ok(None) => continue,
            Err(error) => {
                log::warn!("[Orphan Inspection] Archive read task failed: {error}");
                continue;
            }
        };
        if indexed.contains(&real.to_string_lossy().to_lowercase()) {
            continue;
        }
        let mut matches = Vec::new();
        for key in evidence.volumes.iter().cloned() {
            if let Some(cached) = owners.get(&key) {
                matches.extend_from_slice(cached);
            } else {
                let found = volume_owner(db, key.0, &key.1).await?;
                matches.extend_from_slice(&found);
                owners.insert(key, found);
            }
        }
        let owner = matches.first().filter(|first| matches.iter().all(|m| m == *first)).cloned();
        // beta.071: only when the file says which issue it is. One with no number used to count as #1, and Orphaned
        // Files said another copy of it was in the library: deleting it, then, asks for nothing more.
        let has_other_copy = owner.as_ref().is_some_and(|owner| {
            let (Some(number), annual) = evidence.number(&owner.reads_as, owner.manga) else { return false };
            by_series.get(&owner.id).is_some_and(|issues| issues.iter().any(|(n, issue_lane, issue_annual, file)| {
                *issue_lane == owner.lane && (owner.lane.is_some() || *issue_annual == annual)
                    && crate::metadata::is_same_issue(n, &number)
                    && file.canonicalize().is_ok_and(|copy| copy != real && copy.is_file())
            }))
        });
        details.push(OrphanDetails { path, owner, has_other_copy });
    }
    Ok(details)
}

pub async fn run_integrity_scan(db: Db) -> Result<(i32, i32, String)> {
    // Only test existing .cbz archives and EPUBs (beta.062: an EPUB is a zip too, and opens the same
    // way), case-insensitive. LOWER(...) LIKE replaces Postgres-only ILIKE (identical semantics for
    // these ASCII patterns).
    let issues = sqlx::query(r#"SELECT id, "filePath", status FROM "Issue" WHERE LOWER("filePath") LIKE '%.cbz' OR LOWER("filePath") LIKE '%.epub'"#).fetch_all(&db.pool).await?;
    let cfg = crate::engine_config::EngineConfig::load(&db.pool).await;
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(cfg.scan_workers));
    let mut join_set = JoinSet::new();

    for row in issues {
        let id: String = row.get("id");
        let file_path: String = row.get("filePath");
        let was_corrupted = row.try_get::<Option<String>, _>("status").ok().flatten().as_deref() == Some("CORRUPTED");
        let sem = sem.clone();
        // Bounded spawn_blocking: test ZIP headers natively without exhausting the blocking pool.
        join_set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            tokio::task::spawn_blocking(move || {
                // Skip files that don't exist — a missing file is the ghost scan's concern, not a
                // corrupt archive (Node only inspects files that exist). None = skipped, not counted.
                if !Path::new(&file_path).exists() {
                    return (id, file_path, None, was_corrupted);
                }
                let corrupted = match std::fs::File::open(&file_path) {
                    Ok(file) => zip::ZipArchive::new(file).is_err(),
                    Err(_) => true,
                };
                (id, file_path, Some(corrupted), was_corrupted)
            })
            .await
            .unwrap_or((String::new(), String::new(), None, false))
        });
    }

    let mut scanned = 0;
    let mut corrupted_ids: Vec<String> = Vec::new();
    let mut repaired_files = Vec::new();

    while let Some(res) = join_set.join_next().await {
        // Only count + act on files that were actually tested (Some); missing files (None) are skipped.
        if let Ok((id, file_path, Some(is_corrupted), was_corrupted)) = res {
            scanned += 1;
            if is_corrupted {
                log::debug!("[Integrity Scan Debug] Archive failed to open -> marking CORRUPTED: {}", file_path);
                corrupted_ids.push(id);
            } else if was_corrupted {
                log::debug!("[Integrity Scan Debug] Archive opens again -> clearing CORRUPTED: {}", file_path);
                repaired_files.push((id, file_path));
            }
        }
    }

    match clear_status(&db, "CORRUPTED", &repaired_files).await {
        Ok(n) if n > 0 => log::info!("[Integrity Scan] Cleared CORRUPTED on {} issues that pass the check again.", n),
        Ok(_) => {}
        Err(e) => log::error!("[Integrity Scan] Failed to clear CORRUPTED on {} issues: {:?}", repaired_files.len(), e),
    }

    // One bulk UPDATE instead of one-per-corrupted-issue.
    let corrupted_count = corrupted_ids.len() as i32;
    if !corrupted_ids.is_empty() {
        // Portable IN (...) list — see the ghost-check note on `= ANY($1)`.
        let sql = format!(r#"UPDATE "Issue" SET status = 'CORRUPTED' WHERE id IN ({})"#, Db::in_placeholders(1, corrupted_ids.len()));
        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
        for id in &corrupted_ids {
            q = q.bind(id);
        }
        if let Err(e) = q.execute(&db.pool).await {
            log::error!("[Integrity Scan] Failed to mark {} issues CORRUPTED: {:?}", corrupted_count, e);
        }
    }

    Ok((scanned, corrupted_count, format!("Integrity scan complete. Tested {} archives. Found {} corrupted files.", scanned, corrupted_count)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn orphan_detection_is_case_insensitive() {
        let physical: HashSet<String> = ["C:/Lib/Batman/A.cbz", "C:/Lib/Batman/B.cbz", "C:/Lib/Extra/C.cbz"]
            .iter().map(|s| s.to_string()).collect();
        // DB paths are stored lowercased (parity with the scan). A.cbz differs only in case → NOT an
        // orphan; B is present; C is genuinely absent from the DB → the only orphan.
        let db_lower: HashSet<String> = ["c:/lib/batman/a.cbz", "c:/lib/batman/b.cbz"]
            .iter().map(|s| s.to_string()).collect();
        let orphans = compute_orphans(physical, &db_lower);
        assert_eq!(orphans, vec!["C:/Lib/Extra/C.cbz".to_string()]);
    }

    #[tokio::test]
    async fn orphan_owner_requires_provider_volume_evidence_and_a_copy_must_exist() {
        check_orphan_inspection(false).await;
    }

    #[tokio::test]
    async fn orphan_inspection_preserves_order_after_an_archive_task_panics() {
        check_orphan_inspection(true).await;
    }

    async fn check_orphan_inspection(include_panicking_archive: bool) {
        use std::fs;
        use std::io::Write;

        fn write_comic(path: &Path, xml: &str) {
            let mut comic = zip::ZipWriter::new(fs::File::create(path).unwrap());
            comic.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
            comic.write_all(xml.as_bytes()).unwrap();
            comic.finish().unwrap();
        }

        let root = std::env::temp_dir().join(format!("omnibus_orphans_{}", uuid::Uuid::new_v4()));
        let lib = root.join("library");
        let alternate = lib.join("alternate");
        let sidecar = lib.join("sidecar");
        let series = lib.join("Nova");
        for dir in [&alternate, &sidecar, &series] {
            fs::create_dir_all(dir).unwrap();
        }
        let db_file = root.join("orphan.db");
        fs::File::create(&db_file).unwrap();
        let db = Db::connect(&format!("file:{}", db_file.display()), 2).await.unwrap();
        for ddl in [
            r#"CREATE TABLE "Library" (path TEXT)"#,
            r#"CREATE TABLE "Series" (id TEXT, name TEXT, "folderPath" TEXT, "metadataSource" TEXT,
                "metadataId" TEXT, "cvId" INTEGER, "metronId" INTEGER, "isManga" BOOLEAN NOT NULL DEFAULT false)"#,
            r#"CREATE TABLE "Issue" ("seriesId" TEXT, number TEXT, "filePath" TEXT,
                "attachedVolumeId" TEXT, "isAnnual" BOOLEAN)"#,
            r#"CREATE TABLE "AttachedVolume" (id TEXT, "seriesId" TEXT, "metadataSource" TEXT, "volumeId" TEXT, name TEXT)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.unwrap();
        }
        sqlx::query(r#"INSERT INTO "Library" VALUES ($1)"#).bind(lib.to_str())
            .execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Series" VALUES ('nova', 'Nova', $1, 'COMICVINE', '8421', NULL, NULL, false)"#)
            .bind(series.to_str()).execute(&db.pool).await.unwrap();
        let copy = series.join("Nova 1.cbz");
        fs::write(&copy, b"fixture").unwrap();
        sqlx::query(r#"INSERT INTO "Issue" VALUES ('nova', '1', $1, NULL, false)"#)
            .bind(copy.to_str()).execute(&db.pool).await.unwrap();
        let ghost = series.join("Nova 2.cbz");
        sqlx::query(r#"INSERT INTO "Issue" VALUES ('nova', '2', $1, NULL, false)"#)
            .bind(ghost.to_str()).execute(&db.pool).await.unwrap();

        let tagged = alternate.join("Nova #001.cbz");
        write_comic(&tagged, "<ComicInfo><ComicVineVolumeId>8421</ComicVineVolumeId><Number>001</Number></ComicInfo>");
        let wrong_provider = alternate.join("Nova #003.cbz");
        write_comic(&wrong_provider, "<ComicInfo><MetronId>8421</MetronId><Number>3</Number></ComicInfo>");
        let title_only = alternate.join("Nova #004.cbz");
        write_comic(&title_only, "<ComicInfo><Series>Nova</Series><Year>2024</Year><Number>4</Number></ComicInfo>");
        let from_sidecar = sidecar.join("Nova #002.cbz");
        fs::write(sidecar.join("series.json"), r#"{"metadata":{"comicid":"8421"}}"#).unwrap();
        write_comic(&from_sidecar, "<ComicInfo><Number>2</Number></ComicInfo>");
        let outside = root.join("Nova #005.cbz");
        write_comic(&outside, "<ComicInfo><ComicVineVolumeId>8421</ComicVineVolumeId></ComicInfo>");

        let expected = [&tagged, &wrong_provider, &title_only, &from_sidecar]
            .map(|path| path.to_str().unwrap().to_string());
        let mut paths = vec![tagged, wrong_provider, title_only, from_sidecar, outside, copy];
        if include_panicking_archive {
            let bad = alternate.join("bad.cbz");
            fs::write(&bad, b"invalid archive").unwrap();
            paths.insert(1, bad);
        }
        let paths = paths.into_iter().map(|p| p.to_str().unwrap().to_string()).collect();
        let details = if include_panicking_archive {
            inspect_orphans_with(&db, paths, |path| {
                assert_ne!(path.file_name().unwrap(), "bad.cbz", "simulated archive reader panic");
                crate::scanner::orphan_evidence(path)
            }).await
        } else {
            inspect_orphans(&db, paths).await
        }.unwrap();
        assert_eq!(details.iter().map(|row| row.path.as_str()).collect::<Vec<_>>(), expected);
        assert_eq!(details[0].owner.as_ref().map(|owner| owner.id.as_str()), Some("nova"));
        assert!(details[0].has_other_copy);
        assert!(details[1].owner.is_none());
        assert!(details[2].owner.is_none());
        assert_eq!(details[3].owner.as_ref().map(|owner| owner.id.as_str()), Some("nova"));
        assert!(!details[3].has_other_copy, "a missing issue file is not another copy");
        db.pool.close().await;
        // Best effort: on Windows the just-closed SQLite file can still be held for a moment, and a
        // failed cleanup of a temp folder isn't a failed inspection.
        let _ = fs::remove_dir_all(root);
    }

    // beta.071: "another copy is in the library" is said only of an issue the file itself names, read as its owner's
    // files are. A file with no number counted as #1, and a title's own digits as the issue: the only copy of an
    // issue was then offered for deletion as a spare one.
    #[tokio::test]
    async fn an_orphan_is_a_copy_only_of_the_issue_it_names() {
        use std::fs;
        let root = std::env::temp_dir().join(format!("omnibus_orphan_numbers_{}", uuid::Uuid::new_v4()));
        let lib = root.join("library");
        fs::create_dir_all(&lib).unwrap();
        let db_file = root.join("o.db");
        fs::File::create(&db_file).unwrap();
        let db = Db::connect(&format!("file:{}", db_file.display()), 2).await.unwrap();
        for ddl in [
            r#"CREATE TABLE "Library" (path TEXT)"#,
            r#"CREATE TABLE "Series" (id TEXT, name TEXT, "folderPath" TEXT, "metadataSource" TEXT,
                "metadataId" TEXT, "cvId" INTEGER, "metronId" INTEGER, "isManga" BOOLEAN NOT NULL DEFAULT false)"#,
            r#"CREATE TABLE "Issue" ("seriesId" TEXT, number TEXT, "filePath" TEXT,
                "attachedVolumeId" TEXT, "isAnnual" BOOLEAN)"#,
            r#"CREATE TABLE "AttachedVolume" (id TEXT, "seriesId" TEXT, "metadataSource" TEXT, "volumeId" TEXT, name TEXT)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.unwrap();
        }
        sqlx::query(r#"INSERT INTO "Library" VALUES ($1)"#).bind(lib.to_str()).execute(&db.pool).await.unwrap();
        // Each series, whether it is manga, and the issues it has files for.
        for (id, name, manga, numbers) in [
            ("1", "Nova", "false", vec!["1", "3"]),
            ("2", "Kaiju No. 8", "true", vec!["1", "3", "8"]),
            ("3", "Batman '66", "false", vec!["2", "66"]),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(format!(r#"INSERT INTO "Series" VALUES ($1, $2, $3, 'COMICVINE', $1, NULL, NULL, {manga})"#)))
                .bind(id).bind(name).bind(lib.to_str()).execute(&db.pool).await.unwrap();
            for n in numbers {
                let file = lib.join(format!("{id} filed {n}.cbz"));
                fs::write(&file, b"fixture").unwrap();
                sqlx::query(r#"INSERT INTO "Issue" VALUES ($1, $2, $3, NULL, false)"#).bind(id).bind(n).bind(file.to_str()).execute(&db.pool).await.unwrap();
            }
        }
        // An attached volume is read by its own name: its digits are the title's too.
        sqlx::query(r#"INSERT INTO "AttachedVolume" VALUES ('lane', '1', 'COMICVINE', '9', 'Nova Corps 52')"#).execute(&db.pool).await.unwrap();
        for n in ["2", "52"] {
            let file = lib.join(format!("lane filed {n}.cbz"));
            fs::write(&file, b"fixture").unwrap();
            sqlx::query(r#"INSERT INTO "Issue" VALUES ('1', $1, $2, 'lane', false)"#).bind(n).bind(file.to_str()).execute(&db.pool).await.unwrap();
        }
        for (volume, name, copy) in [
            ("1", "Nova.cbz", false),                 // no number: not #1
            ("1", "Nova 001.cbz", true),
            ("1", "Nova v2 003.cbz", true),           // a comic: #3, not volume 2
            ("1", "Nova 002.cbz", false),             // an issue with no file
            ("2", "Kaiju No. 8 (2020).cbz", false),   // the title's 8
            ("2", "Kaiju No. 8 v03 c017-025.cbz", true), // a manga volume, not its chapters
            ("3", "Batman '66 (2013).cbz", false),    // the title's 66
            ("3", "Batman '66 002.cbz", true),
            ("9", "Nova Corps 52 002.cbz", true),
            ("9", "Nova Corps 52.cbz", false),
        ] {
            use std::io::Write;
            let path = lib.join(name);
            let mut comic = zip::ZipWriter::new(fs::File::create(&path).unwrap());
            comic.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
            comic.write_all(format!("<ComicInfo><ComicVineVolumeId>{volume}</ComicVineVolumeId></ComicInfo>").as_bytes()).unwrap();
            comic.finish().unwrap();
            let details = inspect_orphans(&db, vec![path.to_str().unwrap().to_string()]).await.unwrap();
            assert_eq!(details.len(), 1, "{name}");
            assert!(details[0].owner.is_some(), "{name}");
            assert_eq!(details[0].has_other_copy, copy, "{name}");
        }
        db.pool.close().await;
        let _ = fs::remove_dir_all(root);
    }

    // #282: while rayon's shared pool was busy, a walk came back empty: the Deep Storage Scan wrote
    // a size of 0 for the series and the orphan scan found nothing.

    #[test]
    fn a_series_folder_is_measured_while_the_pool_is_busy() {
        use crate::walk::test_support::{busy_pool, walk_tree};
        let root = walk_tree();
        let path = root.to_string_lossy().to_string();
        assert_eq!(busy_pool(|| folder_size(&path)), 3 + 5 + 7 + 11, "every file but the hidden one");
        assert_eq!(folder_size(&path), 26);
        assert_eq!(folder_size(&root.join("missing").to_string_lossy()), 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_series_folder_is_measured_without_waiting_for_a_busy_pool() {
        // Each series walks on its own blocking thread, not on the shared pool: a walk that went to a
        // busy pool would wait jwalk's full second before walking here anyway - per series folder.
        use crate::walk::test_support::{busy_pool, walk_tree};
        let root = walk_tree();
        let path = root.to_string_lossy().to_string();
        let started = std::time::Instant::now();
        assert_eq!(busy_pool(|| folder_size(&path)), 26);
        assert!(started.elapsed() < std::time::Duration::from_millis(900), "took {:?}", started.elapsed());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_orphan_scan_lists_a_library_while_the_pool_is_busy() {
        use crate::walk::test_support::{busy_pool, walk_tree};
        let root = walk_tree();
        let path = root.to_string_lossy().to_string();
        let mut found = busy_pool(|| physical_comic_files(&path));
        found.sort();
        let base = path.replace('\\', "/");
        assert_eq!(found, vec![format!("{base}/a.cbz"), format!("{base}/sub/b.cbr"), format!("{base}/sub/deeper/c.zip")]);
        let _ = std::fs::remove_dir_all(&root);
    }

    // ==== Issue #294: a passing file leaves CORRUPTED / MISSING; nothing else changes. ====

    async fn status_db() -> Db {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(sqlx::any::install_default_drivers);
        let pool = sqlx::any::AnyPoolOptions::new()
            .max_connections(1) // each :memory: connection is its own DB — keep exactly one
            .connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "filePath" TEXT, status TEXT NOT NULL)"#)
            .execute(&pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Library" (path TEXT)"#).execute(&pool).await.unwrap();
        Db { pool, dialect: crate::db::Dialect::Sqlite }
    }

    async fn add_issue(db: &Db, id: &str, path: &std::path::Path, status: &str) {
        sqlx::query(r#"INSERT INTO "Issue" (id, "filePath", status) VALUES ($1, $2, $3)"#)
            .bind(id).bind(path.to_string_lossy().to_string()).bind(status)
            .execute(&db.pool).await.unwrap();
    }

    async fn status_of(db: &Db, id: &str) -> String {
        sqlx::query_scalar(r#"SELECT status FROM "Issue" WHERE id = $1"#)
            .bind(id).fetch_one(&db.pool).await.unwrap()
    }

    fn scratch_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("omnibus_diag_{}_{}", tag, uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn write_valid_cbz(path: &std::path::Path) {
        let mut zw = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        zw.start_file("001.jpg", zip::write::SimpleFileOptions::default()).unwrap();
        std::io::Write::write_all(&mut zw, b"page").unwrap();
        zw.finish().unwrap();
    }

    #[tokio::test]
    async fn integrity_scan_clears_corrupted_only_on_a_repaired_file() {
        let db = status_db().await;
        let dir = scratch_dir("integrity");
        let repaired = dir.join("repaired.cbz");
        let broken = dir.join("broken.cbz");
        let other = dir.join("other.cbz");
        write_valid_cbz(&repaired);
        std::fs::write(&broken, b"not a zip").unwrap();
        write_valid_cbz(&other);
        add_issue(&db, "repaired", &repaired, "CORRUPTED").await;
        add_issue(&db, "broken", &broken, "CORRUPTED").await;
        add_issue(&db, "other", &other, "WANTED").await;

        let (scanned, corrupted, _) = run_integrity_scan(db.clone()).await.unwrap();

        assert_eq!((scanned, corrupted), (3, 1));
        assert_eq!(status_of(&db, "repaired").await, "DOWNLOADED");
        assert_eq!(status_of(&db, "broken").await, "CORRUPTED");
        assert_eq!(status_of(&db, "other").await, "WANTED", "a row that isn't CORRUPTED is never changed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn integrity_scan_checks_epubs_too() {
        let db = status_db().await;
        let dir = scratch_dir("integrity_epub");
        let good = dir.join("good.EPUB");
        let broken = dir.join("broken.epub");
        let rar = dir.join("kept.cbr");
        write_valid_cbz(&good);
        std::fs::write(&broken, b"not a zip").unwrap();
        std::fs::write(&rar, b"Rar!\x1a\x07\x00").unwrap();
        add_issue(&db, "good", &good, "CORRUPTED").await;
        add_issue(&db, "broken", &broken, "DOWNLOADED").await;
        add_issue(&db, "rar", &rar, "DOWNLOADED").await;

        let (scanned, corrupted, _) = run_integrity_scan(db.clone()).await.unwrap();

        assert_eq!((scanned, corrupted), (2, 1), "both EPUBs are tested; a RAR still isn't");
        assert_eq!(status_of(&db, "good").await, "DOWNLOADED");
        assert_eq!(status_of(&db, "broken").await, "CORRUPTED");
        assert_eq!(status_of(&db, "rar").await, "DOWNLOADED");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_orphan_scan_lists_every_comic_format() {
        let dir = scratch_dir("orphan_formats");
        for name in ["a.cbz", "b.cbr", "c.zip", "d.rar", "e.cb7", "f.epub", "g.EPUB", "notes.txt", "cover.jpg"] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        let base = dir.to_string_lossy().replace('\\', "/");
        let mut found = physical_comic_files(&dir.to_string_lossy());
        found.sort();
        let expected: Vec<String> = ["a.cbz", "b.cbr", "c.zip", "d.rar", "e.cb7", "f.epub", "g.EPUB"]
            .iter().map(|n| format!("{base}/{n}")).collect();
        assert_eq!(found, expected);

        let roots = vec![dir.clone()];
        for name in ["d.rar", "e.cb7", "f.epub", "g.EPUB"] {
            assert!(orphan_candidate(&dir.join(name), &roots).is_some(), "{name}");
        }
        assert!(orphan_candidate(&dir.join("notes.txt"), &roots).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ghost_check_clears_missing_only_when_the_file_is_back() {
        let db = status_db().await;
        let dir = scratch_dir("ghost");
        sqlx::query(r#"INSERT INTO "Library" (path) VALUES ($1)"#)
            .bind(dir.to_string_lossy().to_string()).execute(&db.pool).await.unwrap();
        let back = dir.join("back.cbz");
        let gone = dir.join("gone.cbz");
        let other = dir.join("other.cbz");
        std::fs::write(&back, b"x").unwrap();
        std::fs::write(&other, b"x").unwrap();
        add_issue(&db, "back", &back, "MISSING").await;
        add_issue(&db, "gone", &gone, "MISSING").await;
        add_issue(&db, "other", &other, "CORRUPTED").await;

        let (checked, missing, _) = run_ghost_check(db.clone()).await.unwrap();

        assert_eq!((checked, missing), (3, 1));
        assert_eq!(status_of(&db, "back").await, "DOWNLOADED");
        assert_eq!(status_of(&db, "gone").await, "MISSING");
        assert_eq!(status_of(&db, "other").await, "CORRUPTED", "a row that isn't MISSING is never changed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn clear_status_skips_a_row_whose_status_changed_since_the_read() {
        let db = status_db().await;
        let p = std::path::Path::new("/nonexistent/a.cbz");
        add_issue(&db, "a", p, "CORRUPTED").await;
        add_issue(&db, "b", p, "DOWNLOADING").await;

        let checked_files = ["a", "b"].map(|id| (id.to_owned(), p.to_str().unwrap().to_owned()));
        let n = clear_status(&db, "CORRUPTED", &checked_files).await.unwrap();

        assert_eq!(n, 1);
        assert_eq!(status_of(&db, "a").await, "DOWNLOADED");
        assert_eq!(status_of(&db, "b").await, "DOWNLOADING");
        assert_eq!(clear_status(&db, "CORRUPTED", &[]).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn clear_status_updates_every_chunk() {
        let db = status_db().await;
        let mut checked_files = Vec::new();
        for i in 0..=CLEAR_STATUS_CHUNK_SIZE {
            let id = i.to_string();
            let path = format!("/library/{id}.cbz");
            add_issue(&db, &id, Path::new(&path), "MISSING").await;
            checked_files.push((id, path));
        }

        let cleared = clear_status(&db, "MISSING", &checked_files).await.unwrap();
        let downloaded: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "Issue" WHERE status = 'DOWNLOADED'"#)
            .fetch_one(&db.pool)
            .await
            .unwrap();

        assert_eq!(cleared, checked_files.len() as u64);
        assert_eq!(downloaded, checked_files.len() as i64);
    }

    #[tokio::test]
    async fn clear_status_skips_a_row_relinked_since_the_check() {
        let db = status_db().await;
        let old_path = "/library/old.cbz";
        let new_path = "/library/new.cbz";
        add_issue(&db, "relinked", Path::new(old_path), "CORRUPTED").await;
        add_issue(&db, "unchanged", Path::new(new_path), "CORRUPTED").await;
        let checked_files = [
            ("relinked".to_owned(), old_path.to_owned()),
            ("unchanged".to_owned(), new_path.to_owned()),
        ];
        sqlx::query(r#"UPDATE "Issue" SET "filePath" = $1 WHERE id = 'relinked'"#)
            .bind(new_path)
            .execute(&db.pool)
            .await
            .unwrap();

        let cleared = clear_status(&db, "CORRUPTED", &checked_files).await.unwrap();

        assert_eq!(cleared, 1);
        assert_eq!(status_of(&db, "relinked").await, "CORRUPTED");
        assert_eq!(status_of(&db, "unchanged").await, "DOWNLOADED");
    }
}
