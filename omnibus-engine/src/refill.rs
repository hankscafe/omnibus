//! beta.031 (item 30): a series' Refill Blank Fields (admin).
//!
//! From v1.4.4 until v1.4.11-beta.039, a save made straight after a Metron issue's first view sent its
//! Inker, Editor, Translator, Tags and per-issue ComicInfo fields back blank (the reply the editor was
//! loaded from left them out). The stored values were wiped and the issue locked, so no sync brings
//! them back; with "Write metadata to ComicInfo.xml" on, the blanks went into the file too. Nothing
//! tells such a wipe from a deliberate clear, so this is a button, not a repair that runs on its own.
//!
//! It fills BLANK fields only and leaves every lock as it is. First each issue's own file: its
//! ComicInfo.xml, by the scan's fill-blank rule (scanner::bare_fill_query). Then Inker, Editor and
//! Translator from Metron, one request each, for the locked Metron issues still missing any of them -
//! the issues no sync fills, since a sync leaves a locked issue alone. The web app's ask counts the
//! same rows: src/lib/refill-blanks.ts.

use crate::db::Db;
use crate::metron_client::{MetronAuth, MetronRequest};
use reqwest::Client;
use sqlx::Row;
use std::path::Path;

/// The columns a file can fill (bare_issue_fill_sql's), read back as text to see what a fill changed.
const FILE_FILL_COLUMNS: [&str; 28] = [
    "name", "description", r#""releaseDate""#, "genres", "writers", "artists", r#""coverArtists""#,
    "colorists", "letterers", "characters", "teams", "locations", r#""storyArcs""#, "inker", "editor",
    "translator", "tags", r#""mainCharacterOrTeam""#, r#""alternateSeries""#, r#""alternateNumber""#,
    r#""alternateCount""#, r#""storyArcNumber""#, "gtin", "notes", r#""scanInformation""#, "review",
    r#""communityRating""#, r#""blackAndWhite""#,
];

/// The locked Metron issues of a series still missing Inker, Editor or Translator, with a real Metron
/// id. Twin of refillMetronCandidatesWhere (src/lib/refill-blanks.ts). $1 = seriesId.
const METRON_CANDIDATES: &str = r#"SELECT id, "metadataId" AS mid, inker, editor, translator FROM "Issue"
    WHERE "seriesId" = $1 AND "metadataSource" = 'METRON' AND "hasCustomMetadata" = true
      AND "metadataId" IS NOT NULL AND "metadataId" <> '' AND "metadataId" NOT LIKE 'unmatched%'
      AND (inker IS NULL OR inker = '' OR inker = '[]'
           OR editor IS NULL OR editor = '' OR editor = '[]'
           OR translator IS NULL OR translator = '' OR translator = '[]')
    ORDER BY id"#;

/// What a refill did; the button reports it.
#[derive(Debug, Default, PartialEq, serde::Serialize)]
pub(crate) struct RefillSummary {
    /// Files whose ComicInfo.xml was read.
    pub files_read: usize,
    pub issues_from_files: usize,
    pub fields_from_files: usize,
    /// Metron requests made (one per issue).
    pub metron_asked: usize,
    pub issues_from_metron: usize,
    pub fields_from_metron: usize,
    /// Locked Metron issues not asked: no Metron login, the daily budget nearly used, or a rate limit.
    pub metron_left: usize,
    /// No Metron login is set up.
    pub metron_unavailable: bool,
    /// Files rewritten afterwards with what Metron filled ("Write metadata to ComicInfo.xml" on).
    pub files_rewritten: usize,
    /// Issues that couldn't be read, asked or written (the log says why).
    pub failed: usize,
}

/// How to reach Metron.
pub(crate) struct MetronAccess<'a> {
    pub client: &'a Client,
    pub auth: &'a MetronAuth,
    /// "https://metron.cloud" (scanner::metron_base_url).
    pub base: &'a str,
}

/// Refills a series' blank fields: files first, then Metron (`metron` None: no login, so not asked).
pub(crate) async fn refill_blank_fields(db: &Db, series_id: &str, metron: Option<MetronAccess<'_>>) -> anyhow::Result<RefillSummary> {
    let mut s = RefillSummary::default();
    refill_from_files(db, series_id, &mut s).await?;
    let from_metron = refill_from_metron(db, series_id, metron, &mut s).await?;
    if let Some(Ok((ok, _))) = crate::metadata_writer::embed_issues_when_writing(db, from_metron).await {
        s.files_rewritten = ok;
    }
    log::info!("[Refill] Series {}: {:?}", series_id, s);
    Ok(s)
}

fn snapshot_sql() -> String {
    let cols: Vec<String> = FILE_FILL_COLUMNS.iter().enumerate().map(|(i, c)| format!("CAST({c} AS TEXT) AS c{i}")).collect();
    format!(r#"SELECT {} FROM "Issue" WHERE id = $1"#, cols.join(", "))
}

async fn snapshot(conn: &mut sqlx::AnyConnection, sql: &str, id: &str) -> Result<Vec<Option<String>>, sqlx::Error> {
    let row = sqlx::query(sqlx::AssertSqlSafe(sql.to_string())).bind(id).fetch_one(&mut *conn).await?;
    Ok((0..FILE_FILL_COLUMNS.len()).map(|i| row.try_get::<Option<String>, _>(i).ok().flatten()).collect())
}

/// Every file-backed issue of the series: its ComicInfo.xml fills its blank fields. A fill that
/// fills nothing is rolled back, so the row's updatedAt stays as it was. Lock untouched.
async fn refill_from_files(db: &Db, series_id: &str, s: &mut RefillSummary) -> anyhow::Result<()> {
    let rows = sqlx::query(r#"SELECT id, "filePath" AS fp FROM "Issue" WHERE "seriesId" = $1 AND "filePath" IS NOT NULL AND "filePath" <> '' ORDER BY id"#)
        .bind(series_id)
        .fetch_all(&db.pool)
        .await?;
    let sql = snapshot_sql();
    for row in rows {
        let id: String = row.get("id");
        let fp: String = row.get("fp");
        let Some(fm) = tokio::task::spawn_blocking(move || crate::scanner::file_meta_of(Path::new(&fp))).await.ok().flatten() else {
            continue; // the file is gone or has no ComicInfo.xml
        };
        s.files_read += 1;
        if !crate::scanner::issue_file_meta_has_any(&fm) {
            continue;
        }
        let filled = async {
            let mut tx = db.pool.begin().await?;
            let before = snapshot(&mut tx, &sql, &id).await?;
            crate::scanner::bare_fill_query(db, &fm, &id).execute(&mut *tx).await?;
            let after = snapshot(&mut tx, &sql, &id).await?;
            // A blank that now holds a value. (A stored "[]" the file has nothing for turns NULL: blank either way.)
            let filled = before.iter().zip(&after).filter(|(b, a)| b != a && !blank(a)).count();
            if filled == 0 { tx.rollback().await? } else { tx.commit().await? }
            Ok::<usize, sqlx::Error>(filled)
        }
        .await;
        match filled {
            Ok(0) => {}
            Ok(n) => {
                s.issues_from_files += 1;
                s.fields_from_files += n;
            }
            Err(e) => {
                log::warn!("[Refill] Issue {}: its file's values couldn't be written: {:?}", id, e);
                s.failed += 1;
            }
        }
    }
    Ok(())
}

fn blank(v: &Option<String>) -> bool {
    v.as_deref().map(str::trim).is_none_or(|t| t.is_empty() || t == "[]")
}

/// The locked Metron issues still missing Inker, Editor or Translator: Metron's credits fill the blank
/// ones of the three. Returns the issues it filled.
async fn refill_from_metron(db: &Db, series_id: &str, metron: Option<MetronAccess<'_>>, s: &mut RefillSummary) -> anyhow::Result<Vec<String>> {
    let rows = sqlx::query(METRON_CANDIDATES).bind(series_id).fetch_all(&db.pool).await?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let Some(m) = metron else {
        s.metron_left = rows.len();
        s.metron_unavailable = true;
        return Ok(Vec::new());
    };
    let update = format!(
        r#"UPDATE "Issue" SET
           inker = CASE WHEN inker IS NULL OR inker = '' OR inker = '[]' THEN COALESCE($1, inker) ELSE inker END,
           editor = CASE WHEN editor IS NULL OR editor = '' OR editor = '[]' THEN COALESCE($2, editor) ELSE editor END,
           translator = CASE WHEN translator IS NULL OR translator = '' OR translator = '[]' THEN COALESCE($3, translator) ELSE translator END,
           "updatedAt" = {}
           WHERE id = $4"#,
        db.now_expr()
    );
    let mut filled = Vec::new();
    for (i, row) in rows.iter().enumerate() {
        if crate::metron_client::optional_budget_exhausted(db).await {
            s.metron_left = rows.len() - i;
            log::info!("[Refill] Metron's daily budget is nearly used: {} issue(s) of series {} left for later.", s.metron_left, series_id);
            break;
        }
        let id: String = row.get("id");
        let mid: String = row.get("mid");
        let url = format!("{}/api/issue/{}/", m.base.trim_end_matches('/'), mid);
        let req = MetronRequest { url: &url, timeout_secs: 15, max_attempts: 3, if_modified_since: None, use_cache: false };
        let (status, data) = match crate::metron_client::metron_get(db, m.client, m.auth, req).await {
            Ok(answer) => answer,
            Err(e) if e.to_string().contains("FATAL_RATE_LIMIT") => {
                s.metron_left = rows.len() - i;
                log::warn!("[Refill] Metron's rate limit stopped the refill: {} issue(s) of series {} left for later.", s.metron_left, series_id);
                break;
            }
            Err(e) => {
                log::warn!("[Refill] Issue {}: Metron couldn't be asked: {}", id, e);
                s.failed += 1;
                continue;
            }
        };
        s.metron_asked += 1;
        if status != 200 {
            continue; // gone from Metron (404)
        }
        let credits = crate::metadata::metron_issue_credits(&data);
        let pick = |col: &str, list: &[String]| -> Option<String> {
            let stored = row.try_get::<Option<String>, _>(col).ok().flatten();
            if blank(&stored) && !list.is_empty() { serde_json::to_string(list).ok() } else { None }
        };
        let values = [pick("inker", &credits.inkers), pick("editor", &credits.editors), pick("translator", &credits.translators)];
        let n = values.iter().filter(|v| v.is_some()).count();
        if n == 0 {
            continue;
        }
        let [inker, editor, translator] = values;
        match sqlx::query(sqlx::AssertSqlSafe(update.clone())).bind(inker).bind(editor).bind(translator).bind(&id).execute(&db.pool).await {
            Ok(_) => {
                s.issues_from_metron += 1;
                s.fields_from_metron += n;
                filled.push(id);
            }
            Err(e) => {
                log::warn!("[Refill] Issue {}: Metron's credits couldn't be written: {:?}", id, e);
                s.failed += 1;
            }
        }
    }
    Ok(filled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::io::Write as _;

    async fn fixture(tag: &str) -> (Db, std::path::PathBuf) {
        let base = std::env::temp_dir().join(format!("omnibus_refill_{}_{}", tag, uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let db_file = base.join("refill.db");
        File::create(&db_file).unwrap();
        let db = Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        for ddl in [
            r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#,
            r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, name TEXT, publisher TEXT, year INTEGER,
                "folderPath" TEXT, universe TEXT, "seriesGroup" TEXT, "isManga" INTEGER DEFAULT 0, "mangaType" TEXT,
                "metadataId" TEXT, "metadataSource" TEXT, genres TEXT,
                writers TEXT, artists TEXT, "coverArtists" TEXT, colorists TEXT, letterers TEXT,
                characters TEXT, teams TEXT, locations TEXT, "storyArcs" TEXT,
                inker TEXT, editor TEXT, translator TEXT, imprint TEXT, tags TEXT, format TEXT,
                "languageISO" TEXT, "ageRating" TEXT, "communityRating" REAL, "blackAndWhite" INTEGER,
                gtin TEXT, notes TEXT, "scanInformation" TEXT, review TEXT, "mainCharacterOrTeam" TEXT,
                "alternateSeries" TEXT, "alternateNumber" TEXT, "alternateCount" INTEGER, "storyArcNumber" TEXT)"#,
            r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "filePath" TEXT, number TEXT,
                "isAnnual" INTEGER DEFAULT 0, "hasCustomMetadata" BOOLEAN NOT NULL DEFAULT false,
                name TEXT, description TEXT, "releaseDate" TEXT, universe TEXT, genres TEXT, "storyArcs" TEXT,
                writers TEXT, artists TEXT, characters TEXT, "coverArtists" TEXT, colorists TEXT,
                letterers TEXT, teams TEXT, locations TEXT, inker TEXT, editor TEXT, translator TEXT,
                tags TEXT, "mainCharacterOrTeam" TEXT, "alternateSeries" TEXT, "alternateNumber" TEXT,
                "alternateCount" INTEGER, "storyArcNumber" TEXT, gtin TEXT, notes TEXT,
                "scanInformation" TEXT, review TEXT, "communityRating" REAL, "blackAndWhite" BOOLEAN,
                "metadataId" TEXT, "metadataSource" TEXT, "attachedVolumeId" TEXT, "updatedAt" TEXT)"#,
            r#"CREATE TABLE "AttachedVolume" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataSource" TEXT,
                "volumeId" TEXT, kind TEXT, name TEXT, "startYear" INTEGER, "issueCount" INTEGER DEFAULT 0,
                "lastSyncedAt" TEXT, "createdAt" TEXT, "updatedAt" TEXT)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.unwrap();
        }
        sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('export_series_json', 'false')"#).execute(&db.pool).await.unwrap();
        for (id, source) in [("dd", "METRON"), ("other", "METRON")] {
            sqlx::query(r#"INSERT INTO "Series" (id, name, publisher, year, "metadataId", "metadataSource") VALUES ($1, 'Daredevil', 'Marvel', 1986, '600', $2)"#)
                .bind(id).bind(source).execute(&db.pool).await.unwrap();
        }
        (db, base)
    }

    fn cbz(dir: &Path, name: &str, comic_info: Option<&str>) -> String {
        let p = dir.join(name);
        let mut zw = zip::ZipWriter::new(File::create(&p).unwrap());
        if let Some(xml) = comic_info {
            zw.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(xml.as_bytes()).unwrap();
        }
        zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
        zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
        zw.finish().unwrap();
        p.to_string_lossy().replace('\\', "/")
    }

    /// (id, series, source, metadataId, locked, file, writers, description, inker, editor, translator, tags, notes)
    type IssueRow<'a> = (&'a str, &'a str, &'a str, &'a str, bool, Option<&'a str>, Option<&'a str>, Option<&'a str>, Option<&'a str>, Option<&'a str>, Option<&'a str>, Option<&'a str>, Option<&'a str>);

    async fn insert(db: &Db, rows: &[IssueRow<'_>]) {
        for (id, series, source, mid, locked, file, writers, description, inker, editor, translator, tags, notes) in rows {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "Issue" (id, "seriesId", "metadataSource", "metadataId", "hasCustomMetadata", "filePath", number,
                       writers, description, inker, editor, translator, tags, notes, "updatedAt")
                   VALUES ($1, $2, $3, $4, {}, $5, '1', $6, $7, $8, $9, $10, $11, $12, 'before')"#,
                if *locked { "true" } else { "false" }
            )))
            .bind(id).bind(series).bind(source).bind(mid).bind(file).bind(writers).bind(description)
            .bind(inker).bind(editor).bind(translator).bind(tags).bind(notes)
            .execute(&db.pool).await.unwrap();
        }
    }

    async fn col(db: &Db, id: &str, c: &str) -> Option<String> {
        sqlx::query(sqlx::AssertSqlSafe(format!(r#"SELECT CAST({c} AS TEXT) AS v FROM "Issue" WHERE id = $1"#)))
            .bind(id).fetch_one(&db.pool).await.unwrap().try_get::<Option<String>, _>("v").unwrap()
    }

    // A locked issue's blanks come back from its own file; what it holds, its lock and every other
    // series stay as they are, and an issue its file has nothing new for keeps even its updatedAt.
    #[tokio::test]
    async fn the_files_fill_only_blank_fields_and_every_lock_stays() {
        let (db, base) = fixture("files").await;
        let wiped = cbz(&base, "Daredevil 227.cbz", Some("<?xml version=\"1.0\"?><ComicInfo><Writer>Frank Miller</Writer><Summary>From the file</Summary><Inker>Klaus Janson</Inker><Tags>Noir</Tags><Notes>Scanned by X</Notes></ComicInfo>"));
        let same = cbz(&base, "Daredevil 228.cbz", Some("<?xml version=\"1.0\"?><ComicInfo><Writer>Kept Writer</Writer></ComicInfo>"));
        let bare = cbz(&base, "Daredevil 229.cbz", None);
        let elsewhere = cbz(&base, "Elsewhere 1.cbz", Some("<?xml version=\"1.0\"?><ComicInfo><Inker>Someone</Inker></ComicInfo>"));
        let before = std::fs::read(&wiped).unwrap();
        insert(&db, &[
            ("wiped", "dd", "METRON", "227", true, Some(&wiped), Some(r#"["Someone Else"]"#), Some("Kept"), None, Some("[]"), None, Some("[]"), Some("")),
            ("same", "dd", "COMICVINE", "228", false, Some(&same), Some(r#"["Kept Writer"]"#), None, None, None, None, None, None),
            ("bare", "dd", "COMICVINE", "229", false, Some(&bare), None, None, None, None, None, None, None),
            ("nofile", "dd", "COMICVINE", "230", false, None, None, None, None, None, None, None, None),
            ("elsewhere", "other", "COMICVINE", "1", false, Some(&elsewhere), None, None, None, None, None, None, None),
        ]).await;

        let s = refill_blank_fields(&db, "dd", None).await.unwrap();

        assert_eq!(col(&db, "wiped", "inker").await.as_deref(), Some(r#"["Klaus Janson"]"#));
        assert_eq!(col(&db, "wiped", "tags").await.as_deref(), Some(r#"["Noir"]"#));
        assert_eq!(col(&db, "wiped", "notes").await.as_deref(), Some("Scanned by X"));
        assert_eq!(col(&db, "wiped", "writers").await.as_deref(), Some(r#"["Someone Else"]"#), "a stored value wins");
        assert_eq!(col(&db, "wiped", "description").await.as_deref(), Some("Kept"));
        assert_eq!(col(&db, "wiped", r#""hasCustomMetadata""#).await.as_deref(), Some("1"), "the lock stays");
        assert_ne!(col(&db, "wiped", r#""updatedAt""#).await.as_deref(), Some("before"));
        assert_eq!(col(&db, "same", r#""updatedAt""#).await.as_deref(), Some("before"), "nothing new: not even updatedAt moves");
        assert_eq!(col(&db, "elsewhere", "inker").await, None, "another series is left alone");
        assert_eq!(std::fs::read(&wiped).unwrap(), before, "the file pass writes no file");
        assert_eq!(
            s,
            RefillSummary {
                files_read: 2,
                issues_from_files: 1,
                fields_from_files: 3,
                // The wiped issue still misses its Editor and Translator, and there's no Metron login.
                metron_left: 1,
                metron_unavailable: true,
                ..Default::default()
            }
        );
        db.pool.close().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    async fn fake_metron(answers: Vec<(&'static str, u16, serde_json::Value)>) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use axum::{extract::State, http::{HeaderMap, StatusCode, Uri}, response::IntoResponse, Router};
        type Answers = std::sync::Arc<Vec<(&'static str, u16, serde_json::Value)>>;
        type Seen = std::sync::Arc<std::sync::Mutex<Vec<String>>>;
        async fn serve(State((answers, seen)): State<(Answers, Seen)>, uri: Uri) -> impl IntoResponse {
            seen.lock().unwrap().push(uri.path().to_string());
            let mut h = HeaderMap::new();
            h.insert("x-ratelimit-burst-limit", "600".parse().unwrap());
            match answers.iter().find(|(path, _, _)| *path == uri.path()) {
                Some((_, status, body)) => (StatusCode::from_u16(*status).unwrap(), h, body.to_string()),
                None => (StatusCode::NOT_FOUND, h, "{}".to_string()),
            }
        }
        let seen: Seen = Default::default();
        let app = Router::new().fallback(serve).with_state((std::sync::Arc::new(answers), seen.clone()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{}", addr), seen)
    }

    fn credits(roles: &[(&str, &str)]) -> serde_json::Value {
        serde_json::json!({ "credits": roles.iter().map(|(name, role)| serde_json::json!({"creator": {"name": name}, "role": [{"id": 1, "name": role}]})).collect::<Vec<_>>() })
    }

    // Metron is asked only for locked Metron issues with a real id still missing Inker, Editor or
    // Translator, and fills only the blank ones; with ComicInfo writing on the file gets them too.
    #[tokio::test]
    async fn metron_fills_inker_editor_and_translator_of_locked_issues_only() {
        for writing in [None, Some("false")] {
            let (db, base) = fixture("metron").await;
            if let Some(value) = writing {
                sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('metadata_write_comicinfo', $1)"#).bind(value).execute(&db.pool).await.unwrap();
            }
            let file = cbz(&base, "Daredevil 201.cbz", Some("<?xml version=\"1.0\"?><ComicInfo><Number>201</Number></ComicInfo>"));
            let untouched = std::fs::read(&file).unwrap();
            insert(&db, &[
                ("filled", "dd", "METRON", "201", true, Some(&file), None, None, None, Some("[]"), Some(r#"["Kept Translator"]"#), None, None),
                ("none", "dd", "METRON", "202", true, None, None, None, None, None, None, None, None),
                ("gone", "dd", "METRON", "203", true, None, None, None, None, None, None, None, None),
                ("unlocked", "dd", "METRON", "204", false, None, None, None, None, None, None, None, None),
                ("placeholder", "dd", "METRON", "unmatched_x", true, None, None, None, None, None, None, None, None),
                ("comicvine", "dd", "COMICVINE", "205", true, None, None, None, None, None, None, None, None),
                ("complete", "dd", "METRON", "206", true, None, None, None, Some(r#"["I"]"#), Some(r#"["E"]"#), Some(r#"["T"]"#), None, None),
            ]).await;
            let (url, seen) = fake_metron(vec![
                ("/api/issue/201/", 200, credits(&[("Ink One", "Inker"), ("Ed One", "Editor"), ("Tr One", "Translator")])),
                ("/api/issue/202/", 200, credits(&[("Only A Writer", "Writer")])),
            ])
            .await;
            let client = Client::new();
            let auth = MetronAuth::Token("t".into());

            let s = refill_blank_fields(&db, "dd", Some(MetronAccess { client: &client, auth: &auth, base: &url })).await.unwrap();

            let mut asked = seen.lock().unwrap().clone();
            asked.sort();
            assert_eq!(asked, ["/api/issue/201/", "/api/issue/202/", "/api/issue/203/"]);
            assert_eq!(col(&db, "filled", "inker").await.as_deref(), Some(r#"["Ink One"]"#));
            assert_eq!(col(&db, "filled", "editor").await.as_deref(), Some(r#"["Ed One"]"#));
            assert_eq!(col(&db, "filled", "translator").await.as_deref(), Some(r#"["Kept Translator"]"#), "a stored value wins");
            assert_eq!(col(&db, "filled", r#""hasCustomMetadata""#).await.as_deref(), Some("1"), "the lock stays");
            assert_eq!(col(&db, "none", "inker").await, None);
            assert_eq!(col(&db, "none", r#""updatedAt""#).await.as_deref(), Some("before"));
            assert_eq!(col(&db, "unlocked", "inker").await, None);
            let rewritten = writing.is_none();
            assert_eq!(
                s,
                RefillSummary {
                    metron_asked: 3,
                    issues_from_metron: 1,
                    fields_from_metron: 2,
                    files_read: 1,
                    files_rewritten: usize::from(rewritten),
                    ..Default::default()
                }
            );
            let xml = crate::metadata_writer::read_comicinfo_from_zip(Path::new(&file)).unwrap().unwrap_or_default();
            if rewritten {
                assert!(xml.contains("Ink One") && xml.contains("Ed One"), "the file carries Metron's credits:\n{xml}");
            } else {
                assert_eq!(std::fs::read(&file).unwrap(), untouched, "ComicInfo writing off: the file is left as it is");
            }
            db.pool.close().await;
            let _ = std::fs::remove_dir_all(&base);
        }
    }
}
