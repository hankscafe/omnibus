use crate::db::Db;
use sqlx::Row;
use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::OnceLock;
use regex::Regex;
use serde::Deserialize;
use tokio::task::JoinSet;
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

#[derive(Deserialize, Debug)]
pub struct EmbedRequest {
    pub series_id: Option<String>,
    pub issue_ids: Option<Vec<String>>,
}

/// #251: whether a sync writes ComicInfo.xml into a series' files. "Write metadata to ComicInfo.xml"
/// (`setting` = metadata_write_comicinfo; an absent row is on) covers every automatic write, and an
/// edit's own write-to-file choice (`asked`, the Smart Matcher's toggle) is the only override. Node
/// twin: src/lib/comicinfo-writes.ts.
pub(crate) fn writes_comicinfo(setting: Option<&str>, asked: Option<bool>) -> bool {
    asked.unwrap_or(setting != Some("false"))
}

/// Rewrites these issues' ComicInfo.xml through the usual embed when "Write metadata to ComicInfo.xml"
/// is on (no setting = on), like every automatic write: (written, failed). None when it is off or
/// there are none. Used by the #271 repair (scanner.rs) and Refill Blank Fields (refill.rs).
pub(crate) async fn embed_issues_when_writing(db: &Db, issue_ids: Vec<String>) -> Option<anyhow::Result<(usize, usize)>> {
    if issue_ids.is_empty() {
        return None;
    }
    let setting: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'metadata_write_comicinfo'"#)
        .fetch_optional(&db.pool)
        .await
        .ok()
        .flatten();
    if !writes_comicinfo(setting.as_deref(), None) {
        return None;
    }
    let job = process_embed_job(db.clone(), EmbedRequest { series_id: None, issue_ids: Some(issue_ids) }).await;
    Some(job.map(|(ok, fail, _)| (ok.max(0) as usize, fail.max(0) as usize)))
}

/// #251: what a metadata sync does to a series' files once its rows are refreshed - the full
/// ComicInfo.xml embed (which writes series.json too), or, with ComicInfo writing off, series.json
/// alone: it is its own setting, and it used to ride only inside the embed loop. Returns the embed
/// job's (embedded, failed, series.json files written). Node twin: queueFilesAfterSync.
pub(crate) async fn refresh_files_after_sync(db: &Db, series_id: &str, write_comicinfo: bool) -> anyhow::Result<(i32, i32, i32)> {
    if write_comicinfo {
        return process_embed_job(db.clone(), EmbedRequest { series_id: Some(series_id.to_string()), issue_ids: None }).await;
    }
    log::debug!("[Writer] ComicInfo.xml writing is off: series {} keeps its files as they are (series.json only).", series_id);
    Ok((0, 0, i32::from(write_series_json(db, series_id).await)))
}

struct EmbedTask {
    file_path: String,
    xml_content: String,
    series_id: String,
}

fn escape_xml(input: &str) -> String {
    input.replace('&', "&amp;")
         .replace('<', "&lt;")
         .replace('>', "&gt;")
         .replace('"', "&quot;")
         .replace('\'', "&apos;")
}

/// Strips HTML tags (parity with the Node `.replace(/<[^>]*>?/gm, '')`).
fn strip_html(s: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"<[^>]*>?").unwrap());
    re.replace_all(s, "").trim().to_string()
}

/// Parses a JSON string array, returning [] on any failure.
fn parse_json_array(raw: Option<&str>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(s).ok()).unwrap_or_default()
}

/// Joins a JSON string array with ", " (parity with `JSON.parse(x).join(', ')`).
fn clean_json_array(raw: Option<&str>) -> String {
    parse_json_array(raw).join(", ")
}

pub async fn process_embed_job(db: Db, payload: EmbedRequest) -> anyhow::Result<(i32, i32, i32)> {
    // isManga is CAST for the Any driver — SQLite's BOOLEAN decltype has no Any mapping.
    // #199 ComicInfo defaults: the s.* mirror columns (series_writers, …) are the Smart Matcher's
    // series-wide values — build_comic_info_xml uses them only when the issue's own column is empty.
    // CASTs follow the Any-driver rules (src/db.rs): BOOLEAN → INTEGER read as i64, and the numeric
    // Float/Int defaults → TEXT so both backends deliver one portable type.
    let base = r#"SELECT i.id, i."filePath", i.number, i.name as issue_name, i.description as issue_desc,
               i.writers, i.artists, i.characters, i."coverArtists", i.colorists, i.letterers, i.teams, i.locations,
               i.inker, i.editor, i.translator,
               i.tags as issue_tags, i."mainCharacterOrTeam" as issue_main_character, i."alternateSeries" as issue_alt_series,
               i."alternateNumber" as issue_alt_number, CAST(i."alternateCount" AS TEXT) as issue_alt_count_text,
               i."storyArcNumber" as issue_story_arc_number, i.gtin as issue_gtin, i.notes as issue_notes,
               i."scanInformation" as issue_scan_information, i.review as issue_review,
               CAST(i."communityRating" AS TEXT) as issue_community_rating_text,
               CAST(i."blackAndWhite" AS INTEGER) as issue_black_and_white_int,
               CAST(i."isAnnual" AS INTEGER) as issue_is_annual,
               i."releaseDate", i.universe as issue_universe,
               i.genres, i."storyArcs", i."metadataId" as issue_meta_id, i."metadataSource" as issue_meta_source,
               s.id as series_id, s.name as series_name, s.publisher, s.year, s."folderPath",
               s.universe as series_universe, s."seriesGroup" as series_group, CAST(s."isManga" AS INTEGER) AS "isManga", s."mangaType" as series_manga_type, s."metadataId" as series_meta_id, s."metadataSource" as series_meta_source,
               s.genres as series_genres,
               s.writers as series_writers, s.artists as series_artists, s."coverArtists" as series_cover_artists,
               s.colorists as series_colorists, s.letterers as series_letterers, s.characters as series_characters,
               s.teams as series_teams, s.locations as series_locations, s."storyArcs" as series_story_arcs,
               s.inker as series_inker, s.editor as series_editor, s.translator as series_translator,
               s.imprint, s.tags as series_tags, s.format, s."languageISO", s."ageRating",
               CAST(s."communityRating" AS TEXT) AS "communityRatingText",
               CAST(s."blackAndWhite" AS INTEGER) AS "blackAndWhiteInt",
               s.gtin, s.notes, s."scanInformation", s.review,
               s."mainCharacterOrTeam", s."alternateSeries", s."alternateNumber",
               CAST(s."alternateCount" AS TEXT) AS "alternateCountText", s."storyArcNumber",
               av."volumeId" as attached_volume_id, av."metadataSource" as attached_source, av.kind as attached_kind, av.name as attached_name
        FROM "Issue" i
        JOIN "Series" s ON i."seriesId" = s.id
        LEFT JOIN "AttachedVolume" av ON i."attachedVolumeId" = av.id
        WHERE LOWER(i."filePath") LIKE '%.cbz'"#;
    // LOWER(): SQLite LIKE is case-insensitive but Postgres LIKE is not — without it, files with
    // an uppercase .CBZ extension were silently skipped on the Postgres profile.

    // User-controlled ids are bound (NOT interpolated); only the fixed WHERE clause is appended.
    let rows = if let Some(s_id) = payload.series_id {
        sqlx::query(sqlx::AssertSqlSafe(format!("{} AND s.id = $1", base))).bind(s_id).fetch_all(&db.pool).await?
    } else if let Some(i_ids) = payload.issue_ids {
        if i_ids.is_empty() {
            Vec::new()
        } else {
            // Portable IN (...) list — `= ANY($1)` array binds are Postgres-only (see src/db.rs).
            let sql = format!("{} AND i.id IN ({})", base, Db::in_placeholders(1, i_ids.len()));
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
            for id in &i_ids {
                q = q.bind(id);
            }
            q.fetch_all(&db.pool).await?
        }
    } else {
        sqlx::query(sqlx::AssertSqlSafe(format!("{} AND s.\"metadataSource\" IN ('COMICVINE', 'METRON')", base))).fetch_all(&db.pool).await?
    };

    // Embed guard (issue #194 (c3)): an issue id shared by rows with DIFFERENT numbers in the same
    // series is provably wrong for at least one of them — never write such an id into a file, where
    // it would outlive the DB and re-poison future scans. Detected offline from the series' rows.
    let involved_series: Vec<String> = rows.iter()
        .map(|r| r.get::<String, _>("series_id"))
        .collect::<std::collections::HashSet<_>>().into_iter().collect();
    let mut conflicted_ids: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();
    if !involved_series.is_empty() {
        let sql = format!(
            // #203 Phase 1: isAnnual joins the comparison. Annual rows now carry REAL provider ids
            // (from their attached volume), so "same id, different number" is no longer the only
            // way an id can be provably wrong — "same id on both an annual and a main-run row" is
            // wrong too, and the domain-blind compare would have called those two a match.
            r#"SELECT "seriesId", "metadataId", number, CAST("isAnnual" AS INTEGER) AS is_annual FROM "Issue" WHERE "seriesId" IN ({}) AND "metadataId" IS NOT NULL AND "metadataId" <> '' AND "metadataId" NOT LIKE 'unmatched%'"#,
            Db::in_placeholders(1, involved_series.len())
        );
        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
        for sid in &involved_series { q = q.bind(sid); }
        let id_rows = q.fetch_all(&db.pool).await.unwrap_or_default();
        let mut first_num: std::collections::HashMap<(String, String), (String, bool)> = std::collections::HashMap::new();
        for r in id_rows {
            let key = (r.get::<String, _>("seriesId"), r.get::<String, _>("metadataId"));
            let num = r.get::<String, _>("number");
            let annual = r.try_get::<i64, _>("is_annual").map(|v| v != 0).unwrap_or(false);
            match first_num.get(&key) {
                Some((seen, seen_annual))
                    if !crate::metadata::is_same_issue(seen, &num) || *seen_annual != annual =>
                {
                    conflicted_ids.insert(key);
                }
                Some(_) => {}
                None => { first_num.insert(key, (num, annual)); }
            }
        }
    }

    // beta.050: what each manga series' MangaUpdates link says, for the fields its issues and the series left blank.
    let manga_infos = crate::manga_info::load(&db, &involved_series).await;

    // 1. Build the full ComicInfo XML for each issue (in the async context, where we have the data).
    let mut tasks = Vec::new();
    for row in &rows {
        let file_path: String = row.get("filePath");
        let series_id: String = row.get("series_id");
        let series_name: String = row.try_get("series_name").unwrap_or_default();
        let number: String = row.try_get("number").unwrap_or_default();

        let issue_meta_id: Option<String> = row.try_get("issue_meta_id").unwrap_or(None);
        let omit_issue_id = issue_meta_id
            .as_ref()
            .is_some_and(|mid| conflicted_ids.contains(&(series_id.clone(), mid.clone())));
        if omit_issue_id {
            log::warn!("[Writer] Issue id on {} #{} is duplicated across different numbers in the series — omitting it from ComicInfo.xml (issue #194 guard).", series_name, number);
        }

        let xml_content = build_comic_info_xml(row, omit_issue_id, manga_infos.get(&series_id));
        log::debug!("[Metadata Writer Debug] Generated XML content for: {} #{}", series_name, number);

        tasks.push(EmbedTask { file_path, xml_content, series_id });
    }

    // 2. Inject concurrently, BOUNDED so a full-library embed can't fan out hundreds of concurrent
    //    full-archive ZIP rewrites and thrash the disk / exhaust the blocking pool.
    let cfg = crate::engine_config::EngineConfig::load(&db.pool).await;
    // #276: a .cbz that is really a RAR or 7z is converted first when Auto-Convert is on.
    let convert = crate::converter::auto_convert_settings(&db.pool).await;
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(cfg.convert_workers));
    let mut join_set = JoinSet::new();
    for task in tasks {
        let sem = sem.clone();
        join_set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            tokio::task::spawn_blocking(move || {
                let ok = embed_into_archive(&task.file_path, &task.xml_content, convert);
                (ok, task.series_id)
            })
            .await
            .unwrap_or((false, String::new()))
        });
    }

    let mut success_count = 0;
    let mut fail_count = 0;
    let mut series_json_count = 0;
    let mut seen_series: HashSet<String> = HashSet::new();

    while let Some(res) = join_set.join_next().await {
        if let Ok((ok, series_id)) = res {
            if ok { success_count += 1; } else { fail_count += 1; }

            // Write series.json once per series (gated by the export flag).
            if seen_series.insert(series_id.clone())
                && write_series_json(&db, &series_id).await {
                    series_json_count += 1;
                }
        }
    }

    Ok((success_count, fail_count, series_json_count))
}

/// Builds the full ComicInfo.xml (parity with metadata-writer.ts writeComicInfo — all ~21 tags).
/// `omit_issue_id` blanks the issue-level provider id (issue #194 (c3)): a suspect id must never
/// be embedded into a file, where it would outlive the DB and re-poison future scans.
fn build_comic_info_xml(row: &sqlx::any::AnyRow, omit_issue_id: bool, manga: Option<&crate::manga_info::MangaInfo>) -> String {
    let g = |c: &str| -> Option<String> { row.try_get::<Option<String>, _>(c).unwrap_or(None) };

    let series_name = g("series_name").unwrap_or_default();
    let issue_name = g("issue_name").unwrap_or_default();
    let number = g("number").unwrap_or_default();
    let year: i32 = row.try_get("year").unwrap_or(0);
    let publisher = g("publisher").unwrap_or_default();
    // CAST to INTEGER in the SELECT (Any driver); != 0 recovers the bool.
    let is_manga: bool = row.try_get::<i64, _>("isManga").map(|v| v != 0).unwrap_or(false);

    let universe = g("issue_universe").filter(|s| !s.is_empty())
        .or_else(|| g("series_universe").filter(|s| !s.is_empty()))
        .unwrap_or_default();

    // #199: the issue's own value wins when non-empty; otherwise the Smart Matcher's series-wide
    // default fills in (same contract as `universe` above) — the admin's default applies until an
    // issue gains its own provider/manual credits.
    let paired = |issue_col: &str, series_col: &str| -> String {
        let iv = clean_json_array(g(issue_col).as_deref());
        if !iv.is_empty() { iv } else { clean_json_array(g(series_col).as_deref()) }
    };
    // beta.050: a manga series' MangaUpdates link is a third tier, under the issue and the series (manga only).
    let third = |own: String, names: Option<&Vec<String>>| if own.is_empty() { names.map(|n| n.join(", ")).unwrap_or_default() } else { own };
    let writers = third(paired("writers", "series_writers"), manga.map(|m| &m.authors));
    let artists = third(paired("artists", "series_artists"), manga.map(|m| &m.artists));
    let characters = paired("characters", "series_characters");
    let cover_artists = paired("coverArtists", "series_cover_artists");
    let colorists = paired("colorists", "series_colorists");
    let letterers = paired("letterers", "series_letterers");
    let teams = paired("teams", "series_teams");
    let locations = paired("locations", "series_locations");
    let summary = strip_html(&g("issue_desc").unwrap_or_default());

    let mut genre_list = parse_json_array(g("genres").as_deref());
    if genre_list.is_empty() {
        genre_list = parse_json_array(g("series_genres").as_deref());
    }
    if genre_list.is_empty() {
        if let Some(m) = manga {
            genre_list = m.genres.clone();
        }
    }
    if is_manga && !genre_list.iter().any(|x| x == "Manga") {
        genre_list.push("Manga".to_string());
    }
    let genres = genre_list.join(", ");

    let mut story_arc_list = parse_json_array(g("storyArcs").as_deref());
    if story_arc_list.is_empty() {
        story_arc_list = parse_json_array(g("series_story_arcs").as_deref());
    }
    let story_arcs = story_arc_list.into_iter().filter(|a| a != "NONE").collect::<Vec<_>>().join(", ");

    let series_group = g("series_group").unwrap_or_default();

    // #199 Call-3 Beta A: inker/editor/translator gained per-issue columns — same issue-wins
    // pairing as the other credits (the Series value stays as the fill-blanks default).
    let inker = paired("inker", "series_inker");
    let editor = paired("editor", "series_editor");
    let translator = paired("translator", "series_translator");
    // Series-only ComicInfo defaults (#199): uniform-per-run fields, always taken straight from
    // Series, like Publisher. Everything else below pairs issue-wins since Call-3 Beta B.
    let imprint = g("imprint").unwrap_or_default();
    // #203: an annual row's <Format> is its domain — "Annual" wins over the series default so the
    // flag survives the ComicInfo round-trip (scan reads Format back) even for files whose NAME
    // lacks the token. #257: a book on a COLLECTED shelf is a collected edition, not one of the
    // run's issues — its edition's kind (TPB / HC / Omnibus / GN, read from the edition's name) wins
    // the same way. Other rows keep the series value exactly as before.
    let issue_is_annual = row.try_get::<i64, _>("issue_is_annual").map(|v| v != 0).unwrap_or(false);
    let format = collected_or_series_format(issue_is_annual, g("attached_kind").as_deref(), g("attached_name").as_deref(), &series_name, g("format"));
    let language_iso = g("languageISO").unwrap_or_default();
    let age_rating = g("ageRating").unwrap_or_default();
    // #199 Call-3 Beta B: the genuinely-per-issue fields flip to the same issue-wins pairing as
    // the credits — the issue's own non-empty value beats the series default.
    let scalar_paired = |issue_key: &str, series_key: &str| -> String {
        g(issue_key).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
            .or_else(|| g(series_key))
            .unwrap_or_default()
    };
    let tags = {
        let iv = clean_json_array(g("issue_tags").as_deref());
        if !iv.is_empty() { iv } else { clean_json_array(g("series_tags").as_deref()) }
    };
    let community_rating = scalar_paired("issue_community_rating_text", "communityRatingText");
    let gtin = scalar_paired("issue_gtin", "gtin");
    let notes = scalar_paired("issue_notes", "notes");
    let scan_information = scalar_paired("issue_scan_information", "scanInformation");
    let review = scalar_paired("issue_review", "review");
    let main_character_or_team = scalar_paired("issue_main_character", "mainCharacterOrTeam");
    let alternate_series = scalar_paired("issue_alt_series", "alternateSeries");
    let alternate_number = scalar_paired("issue_alt_number", "alternateNumber");
    let alternate_count = scalar_paired("issue_alt_count_text", "alternateCountText");
    let story_arc_number = scalar_paired("issue_story_arc_number", "storyArcNumber");
    // CAST to INTEGER in the SELECT (Any driver, the isManga trick); a NULL (never set) reads as
    // None → "Unknown". Beta B: the issue's own stored claim (Yes OR No) beats the series default —
    // a B&W backup issue in a color series emits its own truth.
    let black_and_white = row.try_get::<Option<i64>, _>("issue_black_and_white_int").unwrap_or(None)
        .or_else(|| row.try_get::<Option<i64>, _>("blackAndWhiteInt").unwrap_or(None));
    let black_and_white_tag = match black_and_white {
        Some(v) if v != 0 => "Yes",
        Some(_) => "No",
        None => "Unknown",
    };

    // <Volume> = series start year (blank when unknown/0). <Year>/<Month>/<Day> from releaseDate, year falling back to Volume.
    let volume = if year != 0 { year.to_string() } else { String::new() };
    let mut y = volume.clone();
    let mut m = String::new();
    let mut d = String::new();
    if let Some(rd) = g("releaseDate") {
        // Only accept a well-formed date; a hand-entered slash/text date would otherwise corrupt <Year>.
        // Full ISO (YYYY-MM-DD, optional trailing time) -> Y/M/D; bare year (YYYY) -> Year; anything else
        // keeps the series-year fallback above. Mirrors the Node writeComicInfo guard (#35).
        let rd = rd.trim();
        let b = rd.as_bytes();
        let is_iso_full = rd.len() >= 10
            && b[..4].iter().all(u8::is_ascii_digit)
            && b[4] == b'-'
            && b[5..7].iter().all(u8::is_ascii_digit)
            && b[7] == b'-'
            && b[8..10].iter().all(u8::is_ascii_digit);
        let is_year_only = rd.len() == 4 && b.iter().all(u8::is_ascii_digit);
        if is_iso_full {
            y = rd[0..4].to_string();
            m = rd[5..7].to_string();
            d = rd[8..10].to_string();
        } else if is_year_only {
            y = rd.to_string();
        }
    }

    let issue_meta_id = g("issue_meta_id");
    let issue_meta_source = g("issue_meta_source").unwrap_or_default();
    // #203 Phase 1 — THE ZERO-API RESTORE MECHANISM. An annual belongs to its ATTACHED volume, not
    // to the parent series' volume, so its file must carry the attached volume's id. series.json
    // restores the attachment LIST after a wipe; these embedded ids are what re-link each FILE to
    // the right attachment on the next scan — a full rebuild with zero provider calls (#182's
    // invariant). Rows with no attachment are unchanged: the series' own volume id, as always.
    let (series_meta_id, series_meta_source) = match (g("attached_volume_id"), g("attached_source")) {
        (Some(vol), Some(src)) if !vol.is_empty() => (Some(vol), src),
        _ => (g("series_meta_id"), g("series_meta_source").unwrap_or_default()),
    };

    // Never emit placeholder unmatched_* ids, and never emit a suspect (omitted) id — an id baked
    // into a file outlives the DB and would re-poison future scans (issue #194 (c3)).
    let issue_id_ok = issue_meta_id.as_deref()
        .filter(|s| !s.is_empty() && !s.starts_with("unmatched") && !omit_issue_id);
    let series_id_ok = series_meta_id.as_deref().filter(|s| !s.is_empty());

    let is_cv_series = series_meta_source == "COMICVINE";
    let is_metron_series = series_meta_source == "METRON";
    let is_cv_issue = issue_meta_source == "COMICVINE";
    let is_metron_issue = issue_meta_source == "METRON";

    // Priority order preserved: metron-issue → metron-series → cv-issue → cv-series → none.
    let web_url = match (issue_id_ok, series_id_ok) {
        (Some(id), _) if is_metron_issue => format!("https://metron.cloud/issue/{}/", id),
        (_, Some(id)) if is_metron_series => format!("https://metron.cloud/series/{}/", id),
        (Some(id), _) if is_cv_issue => format!("https://comicvine.gamespot.com/issue/4000-{}/", id),
        (_, Some(id)) if is_cv_series => format!("https://comicvine.gamespot.com/volume/4050-{}/", id),
        // beta.050: a manga with no ComicVine or Metron link points at its MangaUpdates entry.
        _ => manga.and_then(|m| m.url.clone()).unwrap_or_default(),
    };

    let cv_vol_id = if is_cv_series { series_id_ok.unwrap_or("") } else { "" };
    let cv_issue_id = if is_cv_issue { issue_id_ok.unwrap_or("") } else { "" };
    let metron_id = if is_metron_series { series_id_ok.unwrap_or("") } else { "" };
    let metron_issue_id = if is_metron_issue { issue_id_ok.unwrap_or("") } else { "" };

    // beta.036: a manhwa, manhua or OEL series reads left-to-right (manga_type.rs); a manga with no type
    // stays right-to-left as before.
    let manga_type: Option<String> = row.try_get::<Option<String>, _>("series_manga_type").unwrap_or(None);
    let manga_tag = crate::manga_type::comic_info_manga_value(is_manga, manga_type.as_deref());

    // Tag order follows the anansi-project ComicInfo schema listing (#199 widened the set from ~21
    // to the full complement). Consumers match by name, so the order is cosmetic — but keeping the
    // schema's order makes diffs against other tools' output readable.
    format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <Series>{}</Series>
  <Title>{}</Title>
  <Number>{}</Number>
  <Volume>{}</Volume>
  <AlternateSeries>{}</AlternateSeries>
  <AlternateNumber>{}</AlternateNumber>
  <AlternateCount>{}</AlternateCount>
  <Summary>{}</Summary>
  <Notes>{}</Notes>
  <Year>{}</Year>
  <Month>{}</Month>
  <Day>{}</Day>
  <Writer>{}</Writer>
  <Penciller>{}</Penciller>
  <Inker>{}</Inker>
  <Colorist>{}</Colorist>
  <Letterer>{}</Letterer>
  <CoverArtist>{}</CoverArtist>
  <Editor>{}</Editor>
  <Translator>{}</Translator>
  <Publisher>{}</Publisher>
  <Imprint>{}</Imprint>
  <Universe>{}</Universe>
  <Genre>{}</Genre>
  <Tags>{}</Tags>
  <Web>{}</Web>
  <LanguageISO>{}</LanguageISO>
  <Format>{}</Format>
  <BlackAndWhite>{}</BlackAndWhite>
  <Manga>{}</Manga>
  <Characters>{}</Characters>
  <Teams>{}</Teams>
  <Locations>{}</Locations>
  <MainCharacterOrTeam>{}</MainCharacterOrTeam>
  <ScanInformation>{}</ScanInformation>
  <StoryArc>{}</StoryArc>
  <StoryArcNumber>{}</StoryArcNumber>
  <SeriesGroup>{}</SeriesGroup>
  <AgeRating>{}</AgeRating>
  <CommunityRating>{}</CommunityRating>
  <Review>{}</Review>
  <GTIN>{}</GTIN>
  <ComicVineVolumeId>{}</ComicVineVolumeId>
  <ComicVineIssueId>{}</ComicVineIssueId>
  <MetronId>{}</MetronId>
  <MetronIssueId>{}</MetronIssueId>
</ComicInfo>"#,
        escape_xml(&series_name),
        escape_xml(&issue_name),
        escape_xml(&number),
        volume,
        escape_xml(&alternate_series),
        escape_xml(&alternate_number),
        escape_xml(&alternate_count),
        escape_xml(&summary),
        escape_xml(&notes),
        y, m, d,
        escape_xml(&writers),
        escape_xml(&artists),
        escape_xml(&inker),
        escape_xml(&colorists),
        escape_xml(&letterers),
        escape_xml(&cover_artists),
        escape_xml(&editor),
        escape_xml(&translator),
        escape_xml(&publisher),
        escape_xml(&imprint),
        escape_xml(&universe),
        escape_xml(&genres),
        escape_xml(&tags),
        escape_xml(&web_url),
        escape_xml(&language_iso),
        escape_xml(&format),
        black_and_white_tag,
        manga_tag,
        escape_xml(&characters),
        escape_xml(&teams),
        escape_xml(&locations),
        escape_xml(&main_character_or_team),
        escape_xml(&scan_information),
        escape_xml(&story_arcs),
        escape_xml(&story_arc_number),
        escape_xml(&series_group),
        escape_xml(&age_rating),
        escape_xml(&community_rating),
        escape_xml(&review),
        escape_xml(&gtin),
        cv_vol_id,
        cv_issue_id,
        metron_id,
        metron_issue_id,
    )
}

const MONTH_NAMES: [&str; 12] = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
];

/// Formats a "YYYY-MM-DD" release date as "Month YYYY" (e.g. "March 1999").
fn format_month_year(date_str: &str) -> String {
    let mut parts = date_str.split('-');
    let year = parts.next().unwrap_or("").to_string();
    match parts.next().and_then(|m| m.parse::<usize>().ok()) {
        Some(m) if (1..=12).contains(&m) => format!("{} {}", MONTH_NAMES[m - 1], year),
        _ => year,
    }
}

/// A collected edition's kind as its name says it (#257): "Omnibus", "HC" (hardcover, deluxe,
/// absolute), "GN" (graphic novel), else "TPB". Read from the NAME — the one thing about a local
/// edition that series.json restores — so a rebuilt library writes the same Format. Only the part
/// the edition adds to its series' name counts ("Absolute Batman TPB" is a TPB, not an Absolute
/// HC). Whole words, case-insensitive. EXACT twin of collectedFormatFromName (collected-edition.ts).
pub(crate) fn collected_format_from_name(name: &str, series: &str) -> &'static str {
    let own = crate::scanner::strip_series_prefix(name, series).unwrap_or_else(|| name.to_string());
    let name = own.as_str();
    static OMNIBUS: OnceLock<Regex> = OnceLock::new();
    static HC: OnceLock<Regex> = OnceLock::new();
    static GN: OnceLock<Regex> = OnceLock::new();
    let omnibus = OMNIBUS.get_or_init(|| Regex::new(r"(?i)\bomnibus\b").unwrap());
    let hc = HC.get_or_init(|| Regex::new(r"(?i)\b(?:hc|hard\s?cover|deluxe|absolute)\b").unwrap());
    let gn = GN.get_or_init(|| Regex::new(r"(?i)\b(?:graphic novel|ogn|gn)\b").unwrap());
    if omnibus.is_match(name) {
        "Omnibus"
    } else if hc.is_match(name) {
        "HC"
    } else if gn.is_match(name) {
        "GN"
    } else {
        "TPB"
    }
}

/// A file's ComicInfo <Format>: "Annual" for an annual (#203), the edition's kind for a book on a
/// COLLECTED shelf (#257), else the series' own value (blank when it has none). #271: a series value
/// naming Annual is never stamped on one of the run's issues — the scanner reads <Format> Annual
/// back as an annual, so every rescan would turn the run into annual twins.
fn collected_or_series_format(is_annual: bool, attached_kind: Option<&str>, attached_name: Option<&str>, series_name: &str, series_format: Option<String>) -> String {
    if is_annual {
        "Annual".to_string()
    } else if attached_kind == Some("COLLECTED") {
        collected_format_from_name(attached_name.unwrap_or(""), series_name).to_string()
    } else {
        series_format.filter(|f| crate::scanner::find_annual_token(f).is_none()).unwrap_or_default()
    }
}

/// Writes a Mylar-spec (v1.0.2) series.json — the format Komga, Kavita, and Mylar consume.
/// Gated on `export_series_json` + DB-tracked file ownership. Parity with writeSeriesJson
/// (metadata-writer.ts, beta.032-034).
pub(crate) async fn write_series_json(db: &Db, series_id: &str) -> bool {
    // Default ON since discussion #182 (local-first ingest): the export is what makes a wipe/
    // rebuild or a Komga/Kavita share round-trip without re-paying provider calls, and the
    // ownership guard below already protects curated Mylar libraries. Only an explicit admin
    // opt-out ("false") disables it; an absent row is the new default.
    let enabled = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'export_series_json'"#)
        .fetch_optional(&db.pool).await.ok().flatten();
    if enabled.as_deref() == Some("false") {
        return false;
    }

    let series = match sqlx::query(
        // seriesJsonWritten is CAST for the Any driver — SQLite's BOOLEAN decltype has no mapping.
        r#"SELECT name, publisher, status, description, year, "cvId", "metadataSource", "metadataId",
                  "folderPath", "bookType", "remoteCoverUrl", "coverUrl", imprint, "ageRating", "mangaType",
                  CAST("isManga" AS INTEGER) AS "isManga",
                  CAST("seriesJsonWritten" AS INTEGER) AS "seriesJsonWritten"
           FROM "Series" WHERE id = $1"#,
    )
    .bind(series_id)
    .fetch_optional(&db.pool)
    .await
    {
        Ok(Some(r)) => r,
        _ => return false,
    };

    let folder: String = series.try_get::<Option<String>, _>("folderPath").unwrap_or(None).unwrap_or_default();
    if folder.is_empty() || !Path::new(&folder).exists() {
        return false;
    }
    let json_path = Path::new(&folder).join("series.json");

    let name: String = series.try_get("name").unwrap_or_default();
    let json_written: bool = series.try_get::<i64, _>("seriesJsonWritten").map(|v| v != 0).unwrap_or(false);

    // Never clobber a series.json Omnibus didn't create (e.g. a curated Mylar library).
    // Ownership is tracked in the DB; the one exception is our own legacy Komga-style format
    // from before ownership tracking existed, which is recognizable (no version key,
    // Komga-only fields) and safe to upgrade.
    if !json_written && json_path.exists() {
        let is_legacy_omnibus_file = std::fs::read_to_string(&json_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .map(|existing| existing["version"].is_null() && !existing["metadata"]["readingDirection"].is_null())
            .unwrap_or(false); // unreadable or not JSON — treat as foreign

        if !is_legacy_omnibus_file {
            log::warn!("[Writer] Skipping series.json for {}: the existing file was not created by Omnibus.", name);
            return false;
        }
    }

    // comicid is the ComicVine volume ID per the Mylar spec; never substitute a Metron ID.
    let meta_source: String = series.try_get("metadataSource").unwrap_or_default();
    let meta_id: Option<String> = series.try_get("metadataId").unwrap_or(None);
    let mut comicid: Option<i64> = series.try_get::<Option<i32>, _>("cvId").unwrap_or(None).map(|v| v as i64);
    if comicid.is_none() && meta_source == "COMICVINE" {
        comicid = meta_id.as_deref().and_then(|s| s.trim().parse::<i64>().ok());
    }

    let status: Option<String> = series.try_get("status").unwrap_or(None);
    let is_ended = status.as_deref() == Some("Ended");

    let mut release_dates: Vec<String> = sqlx::query(r#"SELECT "releaseDate" FROM "Issue" WHERE "seriesId" = $1"#)
        .bind(series_id)
        .fetch_all(&db.pool)
        .await
        .unwrap_or_default()
        .iter()
        .filter_map(|r| r.try_get::<Option<String>, _>("releaseDate").unwrap_or(None))
        .filter(|d| !d.is_empty())
        .collect();
    release_dates.sort();
    // #203 COLLECTED: annuals count (each is a distinct comic — Mylar counts them too), but a
    // collected edition reprints issues already in this count, so including it would report a
    // 31-issue run as 35 and poison every consumer's missing-issue math.
    let total_issues = sqlx::query_scalar::<_, i64>(
        r#"SELECT COUNT(*) FROM "Issue" i
           WHERE i."seriesId" = $1
             AND NOT EXISTS (
                 SELECT 1 FROM "AttachedVolume" av
                 WHERE av.id = i."attachedVolumeId" AND av.kind = 'COLLECTED'
             )"#,
    )
        .bind(series_id)
        .fetch_one(&db.pool)
        .await
        .unwrap_or(0);

    let year: Option<i32> = series.try_get::<Option<i32>, _>("year").unwrap_or(None);
    let publication_run = if let (Some(first), Some(last)) = (release_dates.first(), release_dates.last()) {
        let start = format_month_year(first);
        let end = if is_ended { format_month_year(last) } else { "Present".to_string() };
        format!("{} - {}", start, end)
    } else if let Some(y) = year.filter(|y| *y != 0) {
        if is_ended { y.to_string() } else { format!("{} - Present", y) }
    } else {
        String::new()
    };

    let raw_desc: String = series.try_get::<Option<String>, _>("description").unwrap_or(None).unwrap_or_default();
    let description_text = strip_html(&raw_desc);
    let description_formatted = {
        static RE_BR: OnceLock<Regex> = OnceLock::new();
        let re_br = RE_BR.get_or_init(|| Regex::new(r"(?i)<br\s*/?>").unwrap());
        strip_html(&re_br.replace_all(&raw_desc, "\n"))
    };

    // comic_image prefers the remote ComicVine/Metron cover URL. When that isn't known, fall
    // back to the locally cached cover served through Omnibus (made absolute via NEXTAUTH_URL)
    // so the field is never empty when a cover exists.
    let remote_cover: Option<String> = series.try_get("remoteCoverUrl").unwrap_or(None);
    let cover_url: Option<String> = series.try_get("coverUrl").unwrap_or(None);
    let comic_image: Option<String> = remote_cover.filter(|s| !s.is_empty()).or_else(|| {
        cover_url.filter(|s| !s.is_empty()).map(|c| {
            if c.starts_with("http") {
                c
            } else {
                let base = std::env::var("NEXTAUTH_URL").unwrap_or_else(|_| "http://localhost:3000".to_string());
                let base = base.trim_end_matches('/');
                if c.starts_with('/') {
                    format!("{}{}", base, c)
                } else {
                    format!("{}/api/library/cover?path={}", base, urlencoding::encode(&c))
                }
            }
        })
    });

    let publisher: Option<String> = series.try_get::<Option<String>, _>("publisher").unwrap_or(None).filter(|s| !s.is_empty());
    // Komga's MylarMetadata declares `booktype` a non-null String — a null makes it reject the whole
    // file — so an unclassified series still exports "Print". That value is our guess, not a fact:
    // `omnibus.booktype_guessed` marks it so the scanner doesn't read it back in as a real bookType.
    let book_type: Option<String> = series.try_get::<Option<String>, _>("bookType").unwrap_or(None).filter(|s| !s.is_empty());
    let booktype_guessed = book_type.is_none();
    // #199: the Mylar 1.0.2 spec has always had these slots; now the Series columns can fill them.
    let imprint: Option<String> = series.try_get::<Option<String>, _>("imprint").unwrap_or(None).filter(|s| !s.is_empty());
    let age_rating: Option<String> = series.try_get::<Option<String>, _>("ageRating").unwrap_or(None).filter(|s| !s.is_empty());

    // #203 Phase 1: the attachment LIST, namespaced under our own key so the file stays a valid
    // Mylar series.json (consumers ignore keys they don't know) and we never imitate a
    // Mylar-internal structure. This is half of the zero-API restore: series.json says WHICH
    // volumes are attached, the annual files' own ComicInfo says which one each file came from.
    let attachment_rows = sqlx::query(
        r#"SELECT id, "metadataSource", "volumeId", kind, name, "startYear", CAST(retained AS INTEGER) AS retained FROM "AttachedVolume" WHERE "seriesId" = $1 ORDER BY "createdAt" ASC"#,
    )
    .bind(series_id)
    .fetch_all(&db.pool)
    .await
    .unwrap_or_default();
    let mut attached_volumes: Vec<serde_json::Value> = Vec::with_capacity(attachment_rows.len());
    for r in &attachment_rows {
        let attachment_id: String = r.try_get("id").unwrap_or_default();
        let kind: String = r.try_get::<String, _>("kind").unwrap_or_else(|_| "ANNUAL".to_string());
        let source: String = r.try_get::<String, _>("metadataSource").unwrap_or_else(|_| "COMICVINE".to_string());
        // #203 LOCAL: a local edition's books have no provider id — they are recorded by NUMBER,
        // which is how the local sync finds them again after a wipe.
        let is_local = source == "LOCAL";
        let mut entry = serde_json::json!({
            "source": source,
            "volume_id": r.try_get::<String, _>("volumeId").unwrap_or_default(),
            "kind": kind,
            "name": r.try_get::<Option<String>, _>("name").unwrap_or(None),
            "start_year": r.try_get::<Option<i32>, _>("startYear").unwrap_or(None),
        });
        // #239: "Leave it as its own series" survives a wipe → rebuild, or the restored library asks
        // again and recreates the parent's skeletons. Only written when set, so every other entry
        // stays byte-identical. A flag, so nothing needs resolving on the way back in.
        if r.try_get::<i64, _>("retained").map(|v| v != 0).unwrap_or(false) {
            entry["retained"] = serde_json::Value::Bool(true);
        }
        // #203 COLLECTED coverage: which run issues each book reprints — curation, so it rides in
        // series.json and comes back with the zero-API restore. Only books that carry it.
        if kind == "COLLECTED" {
            let books: Vec<serde_json::Value> = sqlx::query(
                r#"SELECT "metadataId", number, "coversIssues" FROM "Issue"
                   WHERE "attachedVolumeId" = $1 AND "coversIssues" IS NOT NULL AND "coversIssues" <> ''
                     AND "metadataId" IS NOT NULL AND "metadataId" NOT LIKE 'unmatched!_%' ESCAPE '!'
                   ORDER BY number ASC"#,
            )
            .bind(&attachment_id)
            .fetch_all(&db.pool)
            .await
            .unwrap_or_default()
            .iter()
            .map(|b| {
                let number: String = b.try_get::<String, _>("number").unwrap_or_default();
                let issue_id = if is_local { format!("local:{}", number) } else { b.try_get::<String, _>("metadataId").unwrap_or_default() };
                serde_json::json!({
                    "issue_id": issue_id,
                    "number": number,
                    "covers": b.try_get::<String, _>("coversIssues").unwrap_or_default(),
                })
            })
            .collect();
            if !books.is_empty() {
                entry["books"] = serde_json::Value::Array(books);
            }
        }
        attached_volumes.push(entry);
    }

    // Mylar series.json schema v1.0.2. Unknown values are null, never "": Komga ignores nulls
    // but chokes on blanks. https://github.com/mylar3/mylar3/wiki/series.json-schema-(version-1.0.2)
    let mut series_json = serde_json::json!({
        "version": "1.0.2",
        "metadata": {
            "type": "comicSeries",
            "publisher": publisher,
            "imprint": imprint,
            "name": name,
            "comicid": comicid,
            "year": year,
            "description_text": Some(description_text).filter(|s| !s.is_empty()),
            "description_formatted": Some(description_formatted).filter(|s| !s.is_empty()),
            "volume": serde_json::Value::Null,
            "booktype": book_type.unwrap_or_else(|| "Print".to_string()),
            "age_rating": age_rating,
            "collects": serde_json::Value::Null,
            "comic_image": comic_image,
            "total_issues": total_issues,
            "publication_run": Some(publication_run.clone()).filter(|s| !s.is_empty()),
            "status": if is_ended { "Ended" } else { "Continuing" }
        }
    });
    // Only present when there IS something to record — an unattached, classified series' file is
    // byte-identical to what it was before Phase 1.
    let mut omnibus_block = serde_json::Map::new();
    if !attached_volumes.is_empty() {
        omnibus_block.insert("attached_volumes".to_string(), serde_json::Value::Array(attached_volumes));
    }
    if booktype_guessed {
        omnibus_block.insert("booktype_guessed".to_string(), serde_json::Value::Bool(true));
    }
    // beta.036: the manga type, when the series has one (a file for a series without one is unchanged).
    // beta.038: and only while the series is manga - a series switched back to a comic keeps its stored
    // type (it returns if Manga is ticked again) but its series.json says nothing about it.
    let series_is_manga = series.try_get::<i64, _>("isManga").is_ok_and(|v| v != 0);
    if let Some(manga_type) = series.try_get::<Option<String>, _>("mangaType").unwrap_or(None).filter(|s| series_is_manga && !s.is_empty()) {
        omnibus_block.insert("manga_type".to_string(), serde_json::Value::String(manga_type));
    }
    // beta.050: the MangaUpdates link (and who set it), while the series is manga, so a rebuilt database can
    // keep an admin's pick or "none". Read on its own: a database without the columns has none.
    if series_is_manga {
        let link = sqlx::query(r#"SELECT "mangaLinkSource", "mangaLinkId", "mangaLinkBy" FROM "Series" WHERE id = $1"#)
            .bind(series_id).fetch_optional(&db.pool).await.ok().flatten();
        if let Some(link) = link {
            let by: Option<String> = link.try_get("mangaLinkBy").ok().flatten();
            if let Some(by) = by.filter(|b| matches!(b.as_str(), "AUTO" | "ADMIN" | "NONE")) {
                let mut entry = serde_json::Map::new();
                if by != "NONE" {
                    if let Some(source) = link.try_get::<Option<String>, _>("mangaLinkSource").ok().flatten() { entry.insert("source".into(), serde_json::Value::String(source)); }
                    if let Some(id) = link.try_get::<Option<String>, _>("mangaLinkId").ok().flatten() { entry.insert("id".into(), serde_json::Value::String(id)); }
                }
                entry.insert("by".into(), serde_json::Value::String(by));
                omnibus_block.insert("manga_link".to_string(), serde_json::Value::Object(entry));
            }
        }
    }
    if !omnibus_block.is_empty() {
        series_json["omnibus"] = serde_json::Value::Object(omnibus_block);
    }

    log::debug!("[Metadata Writer Debug] Exporting Mylar-spec series.json to: {:?}", json_path);
    match std::fs::write(&json_path, serde_json::to_string_pretty(&series_json).unwrap_or_default()) {
        Ok(_) => {
            // Claim ownership so future runs keep this file updated.
            if !json_written {
                let _ = sqlx::query(r#"UPDATE "Series" SET "seriesJsonWritten" = true WHERE id = $1"#)
                    .bind(series_id)
                    .execute(&db.pool)
                    .await;
            }
            true
        }
        Err(e) => {
            log::error!("[Writer] Failed to write series.json for '{}': {:?}", name, e);
            false
        }
    }
}

/// Standalone series.json export over all (or selected) provider-matched series — the Node
/// EXPORT_SERIES_JSON job forwards here. Returns (exported, total considered).
pub async fn run_series_json_export(db: &Db, series_ids: Option<Vec<String>>) -> (i64, i64) {
    let rows = match &series_ids {
        // An explicit (even empty) id list filters, matching the Node `id: { in: [...] }` behavior.
        // Empty list → zero rows without touching the DB (`IN ()` is invalid SQL; Postgres's old
        // `= ANY('{}')` behavior returned nothing).
        Some(ids) if ids.is_empty() => Ok(Vec::new()),
        Some(ids) => {
            let sql = format!(
                r#"SELECT id FROM "Series" WHERE "metadataSource" IN ('COMICVINE','METRON') AND id IN ({})"#,
                Db::in_placeholders(1, ids.len())
            );
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
            for id in ids {
                q = q.bind(id);
            }
            q.fetch_all(&db.pool).await
        }
        None => {
            sqlx::query(r#"SELECT id FROM "Series" WHERE "metadataSource" IN ('COMICVINE','METRON')"#)
                .fetch_all(&db.pool)
                .await
        }
    }
    .unwrap_or_default();

    let total = rows.len() as i64;
    let mut exported = 0i64;
    for row in &rows {
        let id: String = row.get("id");
        if write_series_json(db, &id).await {
            exported += 1;
        }
    }
    (exported, total)
}

/// Reads the archive's ComicInfo.xml entry, if present. Cheap (only the small XML entry is read).
pub(crate) fn read_comicinfo_from_zip(path: &Path) -> anyhow::Result<Option<String>> {
    let file = File::open(path)?;
    let mut archive = ZipArchive::new(file)?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        if entry.name()?.eq_ignore_ascii_case("comicinfo.xml") {
            let mut s = String::new();
            entry.read_to_string(&mut s)?;
            return Ok(Some(s));
        }
    }
    Ok(None)
}

/// Top-level children of the <ComicInfo> root as (tag name, raw element text, has content).
/// The raw text is kept verbatim so nested blocks such as <Pages> survive byte-for-byte.
fn top_level_elements(xml: &str) -> Vec<(String, String, bool)> {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut out = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    let mut name = String::new();
    loop {
        let before = reader.buffer_position() as usize;
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                if depth == 1 {
                    start = before;
                    let qn = e.name();
                    let n: &str = qn.as_ref();
                    name = n.to_string();
                }
                depth += 1;
            }
            Ok(Event::Empty(e)) => {
                if depth == 1 {
                    let after = reader.buffer_position() as usize;
                    let qn = e.name();
                    let n: &str = qn.as_ref();
                    out.push((n.to_string(), xml[before..after].to_string(), false));
                }
            }
            Ok(Event::End(_)) => {
                depth = depth.saturating_sub(1);
                if depth == 1 {
                    let end = reader.buffer_position() as usize;
                    let raw = &xml[start..end];
                    let open_end = raw.find('>').map(|i| i + 1).unwrap_or(0);
                    let close_start = raw.rfind("</").unwrap_or(raw.len());
                    let has_content = open_end <= close_start && !raw[open_end..close_start].trim().is_empty();
                    out.push((name.clone(), raw.to_string(), has_content));
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    out
}

/// Non-destructive embed. `generated` is what Omnibus builds from its DB; `existing` is the file's
/// current ComicInfo.xml. Rebuilding from the DB alone silently discards whatever the DB has no
/// column for at all (<Count>, <PageCount>, ComicRack's <Pages> table, any other custom tag) --
/// that loss is real regardless of file_metadata_priority, so it's fixed unconditionally: every
/// tag `generated` doesn't model is carried over from `existing` verbatim. Every tag `generated`
/// DOES model always takes the generated value -- with file_metadata_priority on, the DB already
/// holds the file's own values for those (the scan fills them in, and a sync only fills blanks),
/// so the embed doesn't need to independently defend them against the DB a second time; doing so
/// previously froze bad provider values in permanently and blocked legitimate admin/provider
/// updates from ever reaching an already-tagged file. An unparseable/missing existing ComicInfo
/// falls back to `generated` unchanged, and so does a merge whose output isn't well-formed XML, so
/// a bad merge can never reach a file.
pub(crate) fn merge_comicinfo(generated: &str, existing: &str, file_path: &str) -> String {
    // The same clean-up the scanner applies on read: .NET taggers (ComicRack) write a byte-order
    // mark, which quick-xml skips without counting it in buffer_position(), so every slice below
    // would start 3 bytes early; and a bare `&` (`<Notes>Tom & Jerry</Notes>`) stops the parse,
    // silently dropping every carried tag after it.
    let existing = crate::scanner::sanitize_xml_ampersands(existing.trim_start_matches('\u{feff}'));
    let gen_elems = top_level_elements(generated);
    let old_elems = top_level_elements(&existing);
    if gen_elems.is_empty() || old_elems.is_empty() {
        return generated.to_string();
    }
    let (root_open, root_close) = match (generated.find("<ComicInfo"), generated.rfind("</ComicInfo>")) {
        (Some(o), Some(c)) => match generated[o..].find('>') {
            Some(gt) => (o + gt + 1, c),
            None => return generated.to_string(),
        },
        _ => return generated.to_string(),
    };

    let mut body: Vec<String> = Vec::with_capacity(gen_elems.len() + 4);
    for (_, raw, _) in &gen_elems {
        body.push(raw.clone());
    }
    for (name, raw, has) in &old_elems {
        if *has && !gen_elems.iter().any(|(n, _, _)| n == name) {
            body.push(raw.clone());
        }
    }
    let mut out = String::with_capacity(generated.len() + 512);
    out.push_str(&generated[..root_open]);
    for b in &body {
        out.push_str("\n  ");
        out.push_str(b);
    }
    out.push('\n');
    out.push_str(&generated[root_close..]);
    if !is_well_formed_xml(&out) {
        log::warn!(
            "[Writer] Merged ComicInfo.xml for {} was not well-formed; writing Omnibus's own XML, so tags it doesn't model (<Pages>, <Count>, ...) were not carried over.",
            file_path
        );
        return generated.to_string();
    }
    out
}

/// True when `xml` parses start to end with every element closed. The merge's last line of defence.
fn is_well_formed_xml(xml: &str) -> bool {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut depth = 0usize;
    let mut saw_root = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(_)) => {
                depth += 1;
                saw_root = true;
            }
            Ok(Event::Empty(_)) => saw_root = true,
            Ok(Event::End(_)) => {
                if depth == 0 {
                    return false;
                }
                depth -= 1;
            }
            Ok(Event::Eof) => return saw_root && depth == 0,
            Err(_) => return false,
            _ => {}
        }
    }
}

/// Writes the ComicInfo.xml into a .cbz. #276: a .cbz that is really a RAR or 7z can't take it as
/// it is (opening it as a zip failed with "invalid Zip archive"). With Auto-Convert on (`convert` =
/// its WebP settings) it becomes a real .cbz under the same name first; with Auto-Convert off it's
/// left as it is, and the log says what it really is.
fn embed_into_archive(file_path: &str, generated_xml: &str, convert: Option<(bool, f32)>) -> bool {
    let path = Path::new(file_path);
    if let Some(kind) = crate::converter::disguised_archive_kind(path) {
        let Some((convert_to_webp, webp_quality)) = convert else {
            log::warn!("[Writer] {} is a {} archive with a .cbz name, so ComicInfo.xml can't be written into it; it was left as it is. Turn on Auto-Convert CBR/RAR to CBZ, or run the CBR Auto-Converter job, to make it a real .cbz.", file_path, kind);
            return false;
        };
        log::info!("[Writer] {} is a {} archive with a .cbz name - converting it to a real .cbz before writing its ComicInfo.xml", file_path, kind);
        if let Err(e) = crate::converter::process_archive(path, convert_to_webp, webp_quality) {
            log::error!("[Writer] Couldn't convert {} (a {} archive with a .cbz name), so its ComicInfo.xml wasn't written: {}", file_path, kind, e);
            return false;
        }
    }
    inject_xml_into_zip(file_path, generated_xml)
}

/// beta.030 (#237): a zip whose index (the central directory at its end) is damaged though its entries
/// are whole can't be opened the usual way - "Invalid Central Directory header" on nine of a reporter's
/// files - so its ComicInfo.xml failed on every sync. Here its entries are read in order from their
/// own headers instead and written into `tmp_path` with the ComicInfo.xml (merged with the file's own,
/// like any embed), which repairs the index too. Nothing is written unless the read reaches the index
/// (every entry read whole, its checksum checked) and the new archive opens; a size the headers don't
/// carry (a streamed zip) or a name used twice fails it. Returns the entries kept.
fn rebuild_from_local_headers(path: &Path, tmp_path: &Path, generated_xml: &str, file_path: &str) -> anyhow::Result<usize> {
    let mut reader = std::io::BufReader::new(File::open(path)?);
    let mut writer = ZipWriter::new(File::create(tmp_path)?);
    let mut existing_xml: Option<String> = None;
    let mut entries = 0usize;
    while let Some(mut entry) = zip::read::read_zipfile_from_stream(&mut reader)? {
        let name = entry.name()?.to_string();
        if name.eq_ignore_ascii_case("comicinfo.xml") {
            let mut xml = String::new();
            entry.read_to_string(&mut xml)?;
            existing_xml = Some(xml);
            continue;
        }
        let options = SimpleFileOptions::default().compression_method(entry.compression());
        if entry.is_dir() {
            writer.add_directory(name, options)?;
        } else {
            writer.start_file(name, options)?;
            std::io::copy(&mut entry, &mut writer)?;
        }
        entries += 1;
    }
    let xml = match existing_xml.as_deref() {
        Some(existing) => merge_comicinfo(generated_xml, existing, file_path),
        None => generated_xml.to_string(),
    };
    writer.start_file("ComicInfo.xml", SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated))?;
    writer.write_all(xml.as_bytes())?;
    writer.finish()?;
    ZipArchive::new(File::open(tmp_path)?)?;
    Ok(entries)
}

/// Rewrites the ZIP to include the new ComicInfo.xml, preserving the source compression of every entry.
fn inject_xml_into_zip(file_path: &str, generated_xml: &str) -> bool {
    let path = Path::new(file_path);
    if !path.exists() {
        // FIX (comicinfo-embed-logging): this used to be a silent `return false` -- a stale DB
        // filePath (e.g. from a folder relocate that didn't update every Issue row) hit this branch
        // for every affected file with zero trace anywhere, making the failure invisible short of
        // RUST_LOG=debug plus manual DB/disk cross-checking. Always worth a log line: it's cheap and
        // this path should be rare in normal operation.
        log::warn!("[Writer] Embed skipped -- file does not exist at recorded path: {}", file_path);
        return false;
    }

    // Skip the full repack when the archive already holds byte-identical ComicInfo.xml. A metadata
    // sync re-embeds unchanged data every run; rewriting every page entry just to write the same XML
    // is pure disk churn that scales with total library size. On any read error we fall through and
    // rewrite (safe default). build_comic_info_xml is deterministic, so unchanged data → identical XML.
    let existing_xml = read_comicinfo_from_zip(path).ok().flatten();
    let merged;
    let xml_content: &str = match existing_xml.as_deref() {
        Some(existing) => {
            merged = merge_comicinfo(generated_xml, existing, file_path);
            &merged
        }
        None => generated_xml,
    };
    if let Some(existing) = existing_xml.as_deref() {
        if existing == xml_content {
            log::debug!("[Embed Debug] ComicInfo.xml unchanged for {} — skipping repack.", file_path);
            return true;
        }
    }

    let tmp_path = crate::converter::temp_sibling(path, "embed");

    let result = (|| -> anyhow::Result<crate::converter::FileStamp> {
        let file = File::open(path)?;
        let opened = crate::converter::FileStamp::of(&file.metadata()?);
        let mut archive = match ZipArchive::new(file) {
            Ok(archive) => archive,
            // beta.030 (#237): a damaged index (central directory) over whole entries.
            Err(zip::result::ZipError::InvalidArchive(why)) => {
                let entries = rebuild_from_local_headers(path, &tmp_path, generated_xml, file_path)
                    .map_err(|e| anyhow::anyhow!("its zip index is damaged ({why}) and it couldn't be rebuilt from its entries, so it was left as it is: {e}"))?;
                log::warn!("[Writer] {}'s zip index (central directory) is damaged ({}); its ComicInfo.xml was written into a copy rebuilt from its {} entries, which repairs the index.", file_path, why, entries);
                return Ok(opened);
            }
            Err(e) => return Err(e.into()),
        };

        let tmp_file = File::create(&tmp_path)?;
        let mut zip_writer = ZipWriter::new(tmp_file);

        for i in 0..archive.len() {
            let mut inner_file = archive.by_index(i)?;
            if inner_file.name()?.eq_ignore_ascii_case("comicinfo.xml") { continue; }

            // Preserve the original entry's compression method instead of forcing Stored.
            let options = SimpleFileOptions::default().compression_method(inner_file.compression());
            zip_writer.start_file(inner_file.name()?, options)?;
            std::io::copy(&mut inner_file, &mut zip_writer)?;
        }

        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        zip_writer.start_file("ComicInfo.xml", options)?;
        zip_writer.write_all(xml_content.as_bytes())?;
        zip_writer.finish()?;

        Ok(opened)
    })();

    match result {
        Ok(opened) => {
            // FIX (comicinfo-embed-logging): the rename result was silently discarded via .is_ok() --
            // a failure here (e.g. cross-device rename, permissions) left the .tmp file orphaned on
            // disk with no trace in any log.
            match crate::converter::replace_if_unchanged(&tmp_path, path, opened) {
                Ok(true) => true,
                // #301: Standardize renamed the file (or another writer replaced it) while this
                // rewrite ran. Renaming over the old name would leave a second copy there.
                Ok(false) => {
                    log::warn!("[Writer] {} was moved or changed while its ComicInfo.xml was being written, so it was left as it is; the next metadata sync writes it", file_path);
                    false
                }
                Err(e) => {
                    log::error!("[Writer] Failed to rename {} into place over {}: {}", tmp_path.display(), file_path, e);
                    false
                }
            }
        }
        Err(e) => {
            log::error!("[Writer] Failed to inject XML into {}: {}", file_path, e);
            let _ = std::fs::remove_file(&tmp_path);
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comicinfo_format_marks_annuals_and_collected_books() {
        assert_eq!(collected_or_series_format(true, Some("COLLECTED"), Some("Saga Omnibus"), "Saga", Some("Digital".into())), "Annual");
        assert_eq!(collected_or_series_format(true, None, None, "Saga", None), "Annual");
        assert_eq!(collected_or_series_format(false, Some("COLLECTED"), Some("Power Rangers Prime TPB"), "Power Rangers Prime", Some("Digital".into())), "TPB");
        assert_eq!(collected_or_series_format(false, Some("COLLECTED"), Some("Captain America Omnibus"), "Captain America", None), "Omnibus");
        assert_eq!(collected_or_series_format(false, Some("COLLECTED"), Some("Absolute Batman TPB"), "Absolute Batman", None), "TPB");
        assert_eq!(collected_or_series_format(false, Some("COLLECTED"), None, "Saga", None), "TPB");
        assert_eq!(collected_or_series_format(false, Some("ANNUAL"), Some("Batman Annual"), "Batman", Some("Digital".into())), "Digital");
        assert_eq!(collected_or_series_format(false, None, None, "Saga", Some("Digital".into())), "Digital");
        assert_eq!(collected_or_series_format(false, None, None, "Saga", None), "");
    }

    // #271 guard B: a series format naming Annual is never stamped onto one of the run's issues —
    // every rescan would read the run back as annuals. An annual row still says "Annual", and any
    // other series format is written as it is.
    #[test]
    fn comicinfo_format_never_stamps_a_series_annual_onto_the_run() {
        assert_eq!(collected_or_series_format(false, None, None, "Worlds Finest", Some("Annual".into())), "");
        assert_eq!(collected_or_series_format(false, None, None, "Worlds Finest", Some("Annual Series".into())), "");
        assert_eq!(collected_or_series_format(false, Some("ANNUAL"), Some("Worlds Finest 2024 Annual"), "Worlds Finest", Some("annual".into())), "");
        assert_eq!(collected_or_series_format(true, None, None, "Worlds Finest", Some("Annual".into())), "Annual");
        assert_eq!(collected_or_series_format(false, None, None, "Worlds Finest", Some("Annualized Edition".into())), "Annualized Edition", "word-bounded");
    }

    // Twin of the collectedFormatFromName cases in __tests__/lib/utils/collected-edition.test.ts.
    #[test]
    fn collected_format_reads_the_editions_kind_from_its_name() {
        for (name, series, kind) in [
            ("Captain America Omnibus", "Captain America", "Omnibus"),
            ("Absolute Batman Omnibus", "Absolute Batman", "Omnibus"),
            ("Absolute Batman TPB", "Absolute Batman", "TPB"),
            ("Batman - The Dark Knight Returns - Deluxe Edition", "Batman", "HC"),
            ("Saga HC", "Saga", "HC"),
            ("Saga Hardcover", "Saga", "HC"),
            ("Absolute Sandman", "The Sandman", "HC"),
            ("Maus Graphic Novel", "Maus", "GN"),
            ("Power Rangers Prime TPB", "Power Rangers Prime", "TPB"),
            ("Ghost Rider Epic Collection", "Ghost Rider", "TPB"),
            ("Omnibusman", "Batman", "TPB"),
            ("Saga", "Saga", "TPB"),
            ("", "Saga", "TPB"),
        ] {
            assert_eq!(collected_format_from_name(name, series), kind, "{name} / {series}");
        }
    }

    #[test]
    fn inject_xml_skips_repack_when_unchanged() {
        use std::io::{Cursor, Write as _};
        // Build a cbz with a page + an existing ComicInfo.xml, written to a temp file.
        let build = |xml: &str| -> Vec<u8> {
            let mut buf = Vec::new();
            {
                let mut zw = ZipWriter::new(Cursor::new(&mut buf));
                let opts: SimpleFileOptions = SimpleFileOptions::default();
                zw.start_file("page1.jpg", opts).unwrap();
                zw.write_all(b"not-a-real-image").unwrap();
                zw.start_file("ComicInfo.xml", opts).unwrap();
                zw.write_all(xml.as_bytes()).unwrap();
                zw.finish().unwrap();
            }
            buf
        };
        let dir = std::env::temp_dir();
        let path = dir.join(format!("omni_inject_test_{}.cbz", std::process::id()));
        std::fs::write(&path, build("<ComicInfo>OLD</ComicInfo>")).unwrap();
        let before = std::fs::read(&path).unwrap();

        // Same XML → skipped: the file bytes are untouched (no repack).
        assert!(inject_xml_into_zip(path.to_str().unwrap(), "<ComicInfo>OLD</ComicInfo>"));
        assert_eq!(std::fs::read(&path).unwrap(), before, "unchanged XML must not rewrite the archive");

        // Different XML → repacked: the embedded ComicInfo.xml now reflects the new content.
        assert!(inject_xml_into_zip(path.to_str().unwrap(), "<ComicInfo>NEW</ComicInfo>"));
        assert_eq!(
            read_comicinfo_from_zip(&path).unwrap().as_deref(),
            Some("<ComicInfo>NEW</ComicInfo>")
        );

        let _ = std::fs::remove_file(&path);
    }

    // #276: a .cbz that is really a 7z (or RAR). The embed opened it as a zip and failed with
    // "invalid Zip archive". With Auto-Convert on, it becomes a real .cbz under the same name first,
    // then gets its ComicInfo.xml; with Auto-Convert off, it's left exactly as it is.
    fn names_in_276(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string()).collect();
        names.sort();
        names
    }

    fn disguised_276(tag: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = std::env::temp_dir().join(format!("omnibus_embed_276_{}_{}", tag, uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let cbz = crate::converter::test_support::make_7z(&dir, "X-Factor Forever #004 (2010).cbz", &[("01.jpg", b"one"), ("02.jpg", b"two")]);
        (dir, cbz)
    }

    const XML_276: &str = "<ComicInfo><Series>X-Factor Forever</Series><Number>4</Number></ComicInfo>";

    #[test]
    fn an_embed_converts_a_cbz_that_is_really_a_7z_first_when_auto_convert_is_on() {
        let (dir, cbz) = disguised_276("on");

        assert!(embed_into_archive(cbz.to_str().unwrap(), XML_276, Some((false, 80.0))));

        assert!(crate::converter::is_zip_archive(&cbz), "a real .cbz now");
        assert_eq!(read_comicinfo_from_zip(&cbz).unwrap().as_deref(), Some(XML_276));
        assert_eq!(crate::converter::list_image_entries(&cbz).unwrap().len(), 2);
        assert_eq!(names_in_276(&dir), vec!["X-Factor Forever #004 (2010).cbz"], "one file, no temp file left");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_embed_leaves_a_cbz_that_is_really_a_7z_alone_when_auto_convert_is_off() {
        let (dir, cbz) = disguised_276("off");
        let before = std::fs::read(&cbz).unwrap();

        assert!(!embed_into_archive(cbz.to_str().unwrap(), XML_276, None));

        assert_eq!(std::fs::read(&cbz).unwrap(), before, "left as it is");
        assert_eq!(names_in_276(&dir), vec!["X-Factor Forever #004 (2010).cbz"], "no temp file left");
        std::fs::remove_dir_all(&dir).ok();
    }

    // The embed job reads Auto-Convert (cbr_conversion_enabled, on unless "false") and hands it down.
    #[tokio::test]
    async fn the_embed_job_follows_the_auto_convert_setting_for_a_cbz_that_is_really_a_7z() {
        for setting in [Some("false"), None] {
            let (dir, cbz) = disguised_276("job");
            let before = std::fs::read(&cbz).unwrap();
            let db_file = dir.join("ci.db");
            File::create(&db_file).unwrap();
            let db_url = format!("file:{}", db_file.to_string_lossy().replace('\\', "/"));
            let db = crate::db::Db::connect(&db_url, 2).await.expect("connect file-backed sqlite");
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
                    "isAnnual" INTEGER DEFAULT 0, "hasCustomMetadata" INTEGER DEFAULT 0,
                    name TEXT, description TEXT, "releaseDate" TEXT, universe TEXT, genres TEXT, "storyArcs" TEXT,
                    writers TEXT, artists TEXT, characters TEXT, "coverArtists" TEXT, colorists TEXT,
                    letterers TEXT, teams TEXT, locations TEXT, inker TEXT, editor TEXT, translator TEXT,
                    tags TEXT, "mainCharacterOrTeam" TEXT, "alternateSeries" TEXT, "alternateNumber" TEXT,
                    "alternateCount" INTEGER, "storyArcNumber" TEXT, gtin TEXT, notes TEXT,
                    "scanInformation" TEXT, review TEXT, "communityRating" REAL, "blackAndWhite" INTEGER,
                    "metadataId" TEXT, "metadataSource" TEXT, "attachedVolumeId" TEXT)"#,
                r#"CREATE TABLE "AttachedVolume" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataSource" TEXT,
                    "volumeId" TEXT, kind TEXT, name TEXT, "startYear" INTEGER, "issueCount" INTEGER DEFAULT 0,
                    "lastSyncedAt" TEXT, "createdAt" TEXT, "updatedAt" TEXT)"#,
            ] {
                sqlx::query(ddl).execute(&db.pool).await.expect("create schema");
            }
            sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('export_series_json', 'false')"#)
                .execute(&db.pool).await.unwrap();
            if let Some(value) = setting {
                sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('cbr_conversion_enabled', $1)"#)
                    .bind(value).execute(&db.pool).await.unwrap();
            }
            sqlx::query(r#"INSERT INTO "Series" (id, name, publisher, year, "metadataId", "metadataSource") VALUES ('xf', 'X-Factor Forever', 'Marvel', 2010, '33062', 'COMICVINE')"#)
                .execute(&db.pool).await.unwrap();
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number, "metadataId", "metadataSource") VALUES ('xf4', 'xf', $1, '4', '225118', 'COMICVINE')"#)
                .bind(cbz.to_string_lossy().to_string()).execute(&db.pool).await.unwrap();

            let (ok, fail, _) = process_embed_job(db.clone(), EmbedRequest { series_id: Some("xf".to_string()), issue_ids: None }).await.expect("embed job");

            if setting == Some("false") {
                assert_eq!((ok, fail), (0, 1), "Auto-Convert off");
                assert_eq!(std::fs::read(&cbz).unwrap(), before, "Auto-Convert off: left as it is");
            } else {
                assert_eq!((ok, fail), (1, 0), "Auto-Convert on (the default)");
                let xml = read_comicinfo_from_zip(&cbz).unwrap().expect("ComicInfo.xml embedded");
                assert!(xml.contains("<Series>X-Factor Forever</Series>"), "{xml}");
            }
            db.pool.close().await;
            std::fs::remove_dir_all(&dir).ok();
        }
    }

    // Unique temp files: every embed of "X.cbz" used to build its new archive at the one shared
    // "X.cbz.tmp" - two embeds of the same file (a sync's embed and a standalone one, or a convert
    // of "X.cbr", which targets the same name) truncated and renamed each other's half-built archive.
    #[test]
    fn embed_never_touches_another_writers_temp_file() {
        let dir = std::env::temp_dir().join(format!("omnibus_embed_tmp_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cbz = dir.join("Batman 001.cbz");
        {
            let mut zw = ZipWriter::new(File::create(&cbz).unwrap());
            zw.start_file("01.jpg", SimpleFileOptions::default()).unwrap();
            zw.write_all(b"page").unwrap();
            zw.finish().unwrap();
        }
        // Another writer of the same file is mid-build under the name every writer used to share.
        let theirs = dir.join("Batman 001.cbz.tmp");
        std::fs::write(&theirs, b"another writer's half-built archive").unwrap();

        assert!(inject_xml_into_zip(cbz.to_str().unwrap(), "<ComicInfo>NEW</ComicInfo>"));

        assert_eq!(read_comicinfo_from_zip(&cbz).unwrap().as_deref(), Some("<ComicInfo>NEW</ComicInfo>"));
        assert_eq!(std::fs::read(&theirs).unwrap(), b"another writer's half-built archive", "the other writer's temp file is untouched");
        let mut left: Vec<String> = std::fs::read_dir(&dir).unwrap().filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string()).collect();
        left.sort();
        assert_eq!(left, vec!["Batman 001.cbz", "Batman 001.cbz.tmp"], "no temp file of ours left behind");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // #301: Standardize renamed a big trade while its ComicInfo.xml was being written. The rewrite
    // was then renamed over the old name anyway, which left a second, full copy there.
    #[test]
    fn an_embed_never_leaves_a_copy_at_the_name_standardize_moved_the_file_from() {
        let dir = std::env::temp_dir().join(format!("omnibus_embed_moved_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("Absolute Batman v02 - Abomination (2026).cbz");
        let renamed = dir.join("Absolute Batman #002.cbz");
        std::fs::write(&old, crate::converter::stored_zip(&[("01.jpg", b"page")])).unwrap();
        let before = std::fs::read(&old).unwrap();
        let to = renamed.clone();

        let ok = crate::converter::test_support::changing_mid_rewrite(move |path| std::fs::rename(path, &to).unwrap(),
            || inject_xml_into_zip(old.to_str().unwrap(), "<ComicInfo>NEW</ComicInfo>"));

        assert!(!ok, "the embed reports that it wrote nothing");
        let mut left: Vec<String> = std::fs::read_dir(&dir).unwrap().filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string()).collect();
        left.sort();
        assert_eq!(left, vec!["Absolute Batman #002.cbz"], "one file: no copy at the old name, no temp file");
        assert_eq!(std::fs::read(&renamed).unwrap(), before, "the renamed original is untouched");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Some archives from the wild name two entries alike. zip's writer refuses to write a name twice
    // (since 2.x) and the embed copies every entry, so this proves the copy sees each name once - the
    // last copy, which by_name always served - and the embed still goes through.
    // ==== beta.030 (#237): "invalid Zip archive: Invalid Central Directory header" on write. The
    // reporter's files aren't here, so the tests make that error: a whole archive whose index (central
    // directory) is damaged. ZipArchive refuses it with exactly that message; the embed rebuilds it
    // from its entries' own headers. A file that can't be read whole that way is left as it is.

    /// A cbz with two pages and a ComicInfo.xml carrying a tag Omnibus doesn't model; `streamed` writes
    /// it the way a streaming tool does (sizes after the data, not in the entry headers).
    fn cbz_237(dir: &Path, name: &str, streamed: bool) -> std::path::PathBuf {
        let p = dir.join(name);
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        let add = |zw: &mut dyn FnMut(&str, &[u8])| {
            zw("ComicInfo.xml", b"<?xml version=\"1.0\"?><ComicInfo><Series>Old</Series><Count>70</Count></ComicInfo>");
            zw("page_0001.jpg", &[0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 5, 6, 7, 8]);
            zw("page_0002.jpg", &[0xFF, 0xD8, 0xFF, 0xE0, 9, 9, 9, 9, 9, 9, 9, 9]);
        };
        if streamed {
            let mut zw = ZipWriter::new_stream(File::create(&p).unwrap());
            add(&mut |n, b| { zw.start_file(n, opts).unwrap(); zw.write_all(b).unwrap(); });
            zw.finish().unwrap();
        } else {
            let mut zw = ZipWriter::new(File::create(&p).unwrap());
            add(&mut |n, b| { zw.start_file(n, opts).unwrap(); zw.write_all(b).unwrap(); });
            zw.finish().unwrap();
        }
        p
    }

    /// Breaks the signature of the archive's second central-directory record (the first left whole,
    /// so the reader finds the index and fails inside it).
    fn damage_index(p: &Path) {
        let mut bytes = std::fs::read(p).unwrap();
        let at = bytes.windows(4).enumerate().filter(|(_, w)| *w == [0x50, 0x4B, 0x01, 0x02]).nth(1).expect("a second central-directory record").0;
        bytes[at + 3] = 0x00;
        std::fs::write(p, bytes).unwrap();
    }

    fn entry_bytes(p: &Path, name: &str) -> Vec<u8> {
        let mut za = ZipArchive::new(File::open(p).unwrap()).unwrap();
        let mut out = Vec::new();
        za.by_name(name).unwrap().read_to_end(&mut out).unwrap();
        out
    }

    #[test]
    fn a_damaged_zip_index_is_the_reported_error_and_the_embed_rebuilds_the_archive() {
        let dir = std::env::temp_dir().join(format!("omnibus_cd237_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cbz = cbz_237(&dir, "The Amazing Spider-Man #057 (2024).cbz", false);
        let intact = dir.join("intact.cbz");
        std::fs::copy(&cbz, &intact).unwrap();
        damage_index(&cbz);
        let err = ZipArchive::new(File::open(&cbz).unwrap()).expect_err("the damaged index refuses to open").to_string();
        assert_eq!(err, "invalid Zip archive: Invalid Central Directory header", "the reported error");

        let generated = "<?xml version=\"1.0\"?>\n<ComicInfo>\n  <Series>The Amazing Spider-Man</Series>\n  <Number>57</Number>\n</ComicInfo>";
        assert!(inject_xml_into_zip(cbz.to_str().unwrap(), generated), "the embed succeeds");

        let mut za = ZipArchive::new(File::open(&cbz).unwrap()).expect("the index is whole again");
        let mut names: Vec<String> = (0..za.len()).map(|i| za.by_index(i).unwrap().name().unwrap().to_string()).collect();
        names.sort();
        assert_eq!(names, ["ComicInfo.xml", "page_0001.jpg", "page_0002.jpg"]);
        for page in ["page_0001.jpg", "page_0002.jpg"] {
            assert_eq!(entry_bytes(&cbz, page), entry_bytes(&intact, page), "{page} byte for byte");
        }
        let xml = read_comicinfo_from_zip(&cbz).unwrap().unwrap();
        assert!(xml.contains("<Series>The Amazing Spider-Man</Series>") && xml.contains("<Number>57</Number>"), "{xml}");
        assert!(xml.contains("<Count>70</Count>"), "the file's own tags are carried over, as in any embed:\n{xml}");
        let left: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
        assert_eq!(left.len(), 2, "no temp file left: {left:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_damaged_zip_that_cannot_be_read_whole_is_left_as_it_is() {
        let dir = std::env::temp_dir().join(format!("omnibus_cd237x_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        // A streamed zip: its entry headers carry no sizes, so its entries can't be read without the index.
        let streamed = cbz_237(&dir, "Streamed #001.cbz", true);
        damage_index(&streamed);
        // Cut short inside a page's data. (Cut inside the index instead, every entry is still whole
        // and the rebuild rightly keeps them all.)
        let cut = cbz_237(&dir, "Cut #001.cbz", false);
        let bytes = std::fs::read(&cut).unwrap();
        let page2 = bytes.windows(13).position(|w| w == b"page_0002.jpg").unwrap();
        std::fs::write(&cut, &bytes[..page2 + 13 + 2]).unwrap();
        // A whole archive with one page's bytes changed: its checksum fails.
        let flipped = cbz_237(&dir, "Flipped #001.cbz", false);
        let mut bytes = std::fs::read(&flipped).unwrap();
        let name_at = bytes.windows(13).position(|w| w == b"page_0002.jpg").unwrap();
        bytes[name_at + 13 + 2] ^= 0xFF;
        std::fs::write(&flipped, &bytes).unwrap();
        damage_index(&flipped);
        // A name used twice: the usual embed keeps the later copy (the index says which); without
        // the index nothing says which copy is the one, so it is left as it is.
        let twice = dir.join("Twice #001.cbz");
        std::fs::write(&twice, crate::converter::stored_zip(&[("01.jpg", b"FIRST"), ("02.jpg", b"TWO"), ("01.jpg", b"SECOND")])).unwrap();
        damage_index(&twice);

        for p in [&streamed, &cut, &flipped, &twice] {
            let before = std::fs::read(p).unwrap();
            assert!(!inject_xml_into_zip(p.to_str().unwrap(), "<?xml version=\"1.0\"?>\n<ComicInfo>\n  <Number>1</Number>\n</ComicInfo>"), "{p:?}");
            assert_eq!(std::fs::read(p).unwrap(), before, "{p:?} left as it is");
        }
        let left: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
        assert_eq!(left.len(), 4, "no temp file left: {left:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn embed_rewrites_an_archive_with_a_repeated_entry_name() {
        let dir = std::env::temp_dir().join(format!("omnibus_embed_dup_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cbz = dir.join("Batman 001.cbz");
        std::fs::write(&cbz, crate::converter::stored_zip(&[("01.jpg", b"FIRST"), ("02.jpg", b"TWO"), ("01.jpg", b"SECOND")])).unwrap();

        assert!(inject_xml_into_zip(cbz.to_str().unwrap(), "<ComicInfo>NEW</ComicInfo>"));

        let mut za = ZipArchive::new(File::open(&cbz).unwrap()).unwrap();
        let names: Vec<String> = (0..za.len()).map(|i| za.by_index(i).unwrap().name().unwrap().to_string()).collect();
        assert_eq!(names, vec!["01.jpg", "02.jpg", "ComicInfo.xml"]);
        let mut page = String::new();
        za.by_name("01.jpg").unwrap().read_to_string(&mut page).unwrap();
        assert_eq!(page, "SECOND");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // zip dates a new entry 1980-01-01 unless its "time" feature is on (Cargo.toml).
    #[test]
    fn an_embedded_comicinfo_carries_the_date_it_was_written() {
        let dir = std::env::temp_dir().join(format!("omnibus_embed_date_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cbz = dir.join("Batman 001.cbz");
        std::fs::write(&cbz, crate::converter::stored_zip(&[("01.jpg", b"page")])).unwrap();

        assert!(inject_xml_into_zip(cbz.to_str().unwrap(), "<ComicInfo>NEW</ComicInfo>"));

        let mut za = ZipArchive::new(File::open(&cbz).unwrap()).unwrap();
        let written = za.by_name("ComicInfo.xml").unwrap().last_modified().expect("a timestamp");
        assert!(written.year() >= 2026, "dated {written:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Some archives compress their pages with bzip2 (zip's "bzip2" feature, Cargo.toml). The embed
    // keeps every page's compression method, so it has to read and write that one too.
    #[test]
    fn embed_keeps_a_bzip2_page_readable_and_bzip2() {
        let dir = std::env::temp_dir().join(format!("omnibus_embed_bz2_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cbz = dir.join("Batman 001.cbz");
        {
            let mut zw = ZipWriter::new(File::create(&cbz).unwrap());
            zw.start_file("01.jpg", SimpleFileOptions::default().compression_method(zip::CompressionMethod::Bzip2)).unwrap();
            zw.write_all(b"a bzip2 page").unwrap();
            zw.finish().unwrap();
        }

        assert!(inject_xml_into_zip(cbz.to_str().unwrap(), "<ComicInfo>NEW</ComicInfo>"));

        let mut za = ZipArchive::new(File::open(&cbz).unwrap()).unwrap();
        let mut page = za.by_name("01.jpg").unwrap();
        assert_eq!(page.compression(), zip::CompressionMethod::Bzip2);
        let mut bytes = String::new();
        page.read_to_string(&mut bytes).unwrap();
        assert_eq!(bytes, "a bzip2 page");
        drop(page);
        assert_eq!(read_comicinfo_from_zip(&cbz).unwrap().as_deref(), Some("<ComicInfo>NEW</ComicInfo>"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // #199: the full ComicInfo default set — issue-wins pairing, series-only tags, and the B&W
    // tri-state — proven end-to-end through the real embed job against a file-backed SQLite +
    // real cbz (the round-trip test's fixture pattern).
    #[tokio::test]
    async fn embed_emits_full_comicinfo_defaults_with_issue_wins_pairing() {
        let base = std::env::temp_dir().join(format!("omnibus_ci199_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let cbz = base.join("Caravan 001.cbz");
        {
            let f = File::create(&cbz).unwrap();
            let mut zw = ZipWriter::new(f);
            zw.start_file("01.jpg", SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.finish().unwrap();
        }

        let db_file = base.join("ci.db");
        File::create(&db_file).unwrap();
        let db_url = format!("file:{}", db_file.to_string_lossy().replace('\\', "/"));
        let db = crate::db::Db::connect(&db_url, 2).await.expect("connect file-backed sqlite");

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
                "isAnnual" INTEGER DEFAULT 0, "hasCustomMetadata" INTEGER DEFAULT 0,
                name TEXT, description TEXT, "releaseDate" TEXT, universe TEXT, genres TEXT, "storyArcs" TEXT,
                writers TEXT, artists TEXT, characters TEXT, "coverArtists" TEXT, colorists TEXT,
                letterers TEXT, teams TEXT, locations TEXT, inker TEXT, editor TEXT, translator TEXT,
                tags TEXT, "mainCharacterOrTeam" TEXT, "alternateSeries" TEXT, "alternateNumber" TEXT,
                "alternateCount" INTEGER, "storyArcNumber" TEXT, gtin TEXT, notes TEXT,
                "scanInformation" TEXT, review TEXT, "communityRating" REAL, "blackAndWhite" INTEGER,
                "metadataId" TEXT, "metadataSource" TEXT, "attachedVolumeId" TEXT)"#,
            // #203 Phase 1: the embed SELECT LEFT JOINs this for an annual's attached volume id.
            r#"CREATE TABLE "AttachedVolume" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataSource" TEXT,
                "volumeId" TEXT, kind TEXT, name TEXT, "startYear" INTEGER, "issueCount" INTEGER DEFAULT 0,
                "retained" BOOLEAN NOT NULL DEFAULT false, "lastSyncedAt" TEXT, "createdAt" TEXT, "updatedAt" TEXT)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.expect("create schema");
        }

        // series.json export off — this test is about the ComicInfo.xml alone.
        sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('export_series_json', 'false')"#)
            .execute(&db.pool).await.unwrap();

        sqlx::query(
            r#"INSERT INTO "Series" (id, name, publisher, year, "metadataId", "metadataSource",
                   writers, artists, inker, editor, translator, imprint, tags, format, "languageISO",
                   "ageRating", "communityRating", "blackAndWhite", gtin, notes, "scanInformation",
                   review, "mainCharacterOrTeam", "alternateSeries", "alternateNumber", "alternateCount",
                   "storyArcNumber", genres, "storyArcs")
               VALUES ('s199', 'Caravan', 'Sergio Bonelli Editore', 2009, '111', 'COMICVINE',
                   '["Series Writer"]', '["Series Artist"]', '["Ink Person"]', '["Ed Itor"]', '["Trans Lator"]',
                   'Vertigo', '["ninja","school life"]', 'TPB', 'it',
                   'Mature 17+', 4.5, 1, '9781234567890', 'Some notes', 'Scanned by X',
                   'A review', 'Batman', 'Alt Series', '7A', 6,
                   '2', '["Sci-Fi"]', '["Big Arc"]')"#,
        ).execute(&db.pool).await.unwrap();

        let cbz_str = cbz.to_string_lossy().replace('\\', "/");
        // The issue has its OWN writers/inker (Beta A) and notes/alternateNumber (Beta B) — all
        // must win; blank artists/editor/translator/tags/etc. fall back to the series defaults.
        sqlx::query(
            r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number, writers, inker, notes, "alternateNumber", "metadataId", "metadataSource")
               VALUES ('i199', 's199', $1, '1', '["Issue Writer"]', '["Issue Inker"]', 'Tagged by CT 2024', '19B', '900', 'COMICVINE')"#,
        ).bind(&cbz_str).execute(&db.pool).await.unwrap();

        let (ok, fail, sj) = process_embed_job(
            db.clone(),
            EmbedRequest { series_id: Some("s199".to_string()), issue_ids: None },
        ).await.expect("embed job");
        assert_eq!((ok, fail, sj), (1, 0, 0), "one embed, series.json export disabled");

        let xml = read_comicinfo_from_zip(&cbz).unwrap().expect("ComicInfo.xml embedded");
        // Pairing: the issue's writers win; the blank artists fall back to the series default.
        assert!(xml.contains("<Writer>Issue Writer</Writer>"), "issue value must win:\n{xml}");
        assert!(xml.contains("<Penciller>Series Artist</Penciller>"), "series default must fill:\n{xml}");
        // Issue-empty genre/arc fall back to the series values too.
        assert!(xml.contains("<Genre>Sci-Fi</Genre>"));
        assert!(xml.contains("<StoryArc>Big Arc</StoryArc>"));
        // Paired credits (Call-3 Beta A): the issue's own inker wins; blank editor/translator
        // fall back to the series defaults.
        assert!(xml.contains("<Inker>Issue Inker</Inker>"), "issue inker must win:\n{xml}");
        assert!(!xml.contains("Ink Person"), "series inker default must NOT override the issue's own:\n{xml}");
        assert!(xml.contains("<Editor>Ed Itor</Editor>"));
        assert!(xml.contains("<Translator>Trans Lator</Translator>"));
        assert!(xml.contains("<Imprint>Vertigo</Imprint>"));
        assert!(xml.contains("<Tags>ninja, school life</Tags>"));
        assert!(xml.contains("<Format>TPB</Format>"));
        assert!(xml.contains("<LanguageISO>it</LanguageISO>"));
        assert!(xml.contains("<AgeRating>Mature 17+</AgeRating>"));
        assert!(xml.contains("<CommunityRating>4.5</CommunityRating>"));
        assert!(xml.contains("<BlackAndWhite>Yes</BlackAndWhite>"));
        assert!(xml.contains("<GTIN>9781234567890</GTIN>"));
        // Beta B pairing: the issue's own notes/alternateNumber win over the series defaults…
        assert!(xml.contains("<Notes>Tagged by CT 2024</Notes>"), "issue notes must win:\n{xml}");
        assert!(!xml.contains("Some notes"), "series notes default must not override:\n{xml}");
        assert!(xml.contains("<AlternateNumber>19B</AlternateNumber>"), "issue alt-number must win:\n{xml}");
        assert!(!xml.contains("7A"));
        // …while blank issue fields still fall back to the series defaults.
        assert!(xml.contains("<ScanInformation>Scanned by X</ScanInformation>"));
        assert!(xml.contains("<Review>A review</Review>"));
        assert!(xml.contains("<MainCharacterOrTeam>Batman</MainCharacterOrTeam>"));
        assert!(xml.contains("<AlternateSeries>Alt Series</AlternateSeries>"));
        assert!(xml.contains("<AlternateCount>6</AlternateCount>"));
        assert!(xml.contains("<StoryArcNumber>2</StoryArcNumber>"));

        // Unset B&W reads back as Unknown — never a false "No" claim.
        sqlx::query(r#"UPDATE "Series" SET "blackAndWhite" = NULL WHERE id = 's199'"#)
            .execute(&db.pool).await.unwrap();
        let (ok2, _, _) = process_embed_job(
            db.clone(),
            EmbedRequest { series_id: Some("s199".to_string()), issue_ids: None },
        ).await.expect("embed job 2");
        assert_eq!(ok2, 1);
        let xml2 = read_comicinfo_from_zip(&cbz).unwrap().unwrap();
        assert!(xml2.contains("<BlackAndWhite>Unknown</BlackAndWhite>"), "unset must read Unknown:\n{xml2}");

        // Beta B: the issue's OWN B&W claim (an explicit No) beats even a series-level Yes — a
        // color series' one B&W backup issue emits its own truth.
        sqlx::query(r#"UPDATE "Series" SET "blackAndWhite" = 1 WHERE id = 's199'"#)
            .execute(&db.pool).await.unwrap();
        sqlx::query(r#"UPDATE "Issue" SET "blackAndWhite" = 0 WHERE id = 'i199'"#)
            .execute(&db.pool).await.unwrap();
        let (ok3, _, _) = process_embed_job(
            db.clone(),
            EmbedRequest { series_id: Some("s199".to_string()), issue_ids: None },
        ).await.expect("embed job 3");
        assert_eq!(ok3, 1);
        let xml3 = read_comicinfo_from_zip(&cbz).unwrap().unwrap();
        assert!(xml3.contains("<BlackAndWhite>No</BlackAndWhite>"), "issue's explicit No must beat series Yes:\n{xml3}");

        // beta.036: <Manga> - a comic says No; a manga with no type or MANGA right-to-left as before, and
        // the left-to-right types "Yes" (never "No", which a rescan would read as "not manga").
        assert!(xml3.contains("<Manga>No</Manga>"), "a comic says No:\n{xml3}");
        for (manga_type, want) in [(None, "YesAndRightToLeft"), (Some("MANGA"), "YesAndRightToLeft"),
                                   (Some("MANHWA"), "Yes"), (Some("MANHUA"), "Yes"), (Some("OEL"), "Yes")] {
            sqlx::query(r#"UPDATE "Series" SET "isManga" = 1, "mangaType" = $1 WHERE id = 's199'"#)
                .bind(manga_type.map(|t: &str| t.to_string())).execute(&db.pool).await.unwrap();
            let (ok, _, _) = process_embed_job(
                db.clone(),
                EmbedRequest { series_id: Some("s199".to_string()), issue_ids: None },
            ).await.expect("embed job");
            assert_eq!(ok, 1);
            let xml = read_comicinfo_from_zip(&cbz).unwrap().unwrap();
            assert!(xml.contains(&format!("<Manga>{want}</Manga>")), "{manga_type:?} must write {want}:\n{xml}");
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    /// Review of #232: through the REAL embed job (not the pure merge_comicinfo unit test), a cbz
    /// whose existing ComicInfo.xml carries ComicRack's <Count>/<PageCount>/<Pages> table keeps
    /// them, in both file_metadata_priority settings -- that loss was real regardless of the flag,
    /// and the fix for it is unconditional. A modeled tag (<Summary>) takes the DB's value either
    /// way too; the embed no longer "defends" DB-modeled tags against the file a second time.
    #[tokio::test]
    async fn embed_job_preserves_unmodeled_tags_through_a_real_archive_in_both_priority_modes() {
        let build_cbz = |path: &std::path::Path| {
            let f = File::create(path).unwrap();
            let mut zw = ZipWriter::new(f);
            zw.start_file("01.jpg", SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.start_file("ComicInfo.xml", SimpleFileOptions::default()).unwrap();
            zw.write_all(br#"<?xml version="1.0"?><ComicInfo><Series>Old Name</Series><Title>Old file title</Title><Summary>file summary</Summary><Count>6</Count><PageCount>17</PageCount><Pages><Page Image="0" Type="FrontCover" /><Page Image="1" /></Pages></ComicInfo>"#).unwrap();
            zw.finish().unwrap();
        };

        for file_priority in ["true", "false"] {
            let base = std::env::temp_dir().join(format!("omnibus_embed_preserve_{}_{}", file_priority, std::process::id()));
            let _ = std::fs::remove_dir_all(&base);
            std::fs::create_dir_all(&base).unwrap();
            let cbz = base.join("Nick Fury 001.cbz");
            build_cbz(&cbz);

            let db_file = base.join("ci.db");
            File::create(&db_file).unwrap();
            let db_url = format!("file:{}", db_file.to_string_lossy().replace('\\', "/"));
            let db = crate::db::Db::connect(&db_url, 2).await.expect("connect file-backed sqlite");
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
                    "isAnnual" INTEGER DEFAULT 0, "hasCustomMetadata" INTEGER DEFAULT 0,
                    name TEXT, description TEXT, "releaseDate" TEXT, universe TEXT, genres TEXT, "storyArcs" TEXT,
                    writers TEXT, artists TEXT, characters TEXT, "coverArtists" TEXT, colorists TEXT,
                    letterers TEXT, teams TEXT, locations TEXT, inker TEXT, editor TEXT, translator TEXT,
                    tags TEXT, "mainCharacterOrTeam" TEXT, "alternateSeries" TEXT, "alternateNumber" TEXT,
                    "alternateCount" INTEGER, "storyArcNumber" TEXT, gtin TEXT, notes TEXT,
                    "scanInformation" TEXT, review TEXT, "communityRating" REAL, "blackAndWhite" INTEGER,
                    "metadataId" TEXT, "metadataSource" TEXT, "attachedVolumeId" TEXT)"#,
                r#"CREATE TABLE "AttachedVolume" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataSource" TEXT,
                    "volumeId" TEXT, kind TEXT, name TEXT, "startYear" INTEGER, "issueCount" INTEGER DEFAULT 0,
                    "lastSyncedAt" TEXT, "createdAt" TEXT, "updatedAt" TEXT)"#,
            ] {
                sqlx::query(ddl).execute(&db.pool).await.expect("create schema");
            }
            sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('export_series_json', 'false')"#)
                .execute(&db.pool).await.unwrap();
            sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('file_metadata_priority', $1)"#)
                .bind(file_priority)
                .execute(&db.pool).await.unwrap();
            sqlx::query(r#"INSERT INTO "Series" (id, name, publisher, year, "metadataId", "metadataSource") VALUES ('s232', 'Nick Fury', 'Marvel', 2017, '100830', 'COMICVINE')"#)
                .execute(&db.pool).await.unwrap();
            let cbz_str = cbz.to_string_lossy().replace('\\', "/");
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number, description, "metadataId", "metadataSource") VALUES ('i232', 's232', $1, '1', 'provider summary', '592604', 'COMICVINE')"#)
                .bind(&cbz_str).execute(&db.pool).await.unwrap();

            let (ok, fail, _) = process_embed_job(db.clone(), EmbedRequest { series_id: Some("s232".to_string()), issue_ids: None }).await.expect("embed job");
            assert_eq!((ok, fail), (1, 0), "file_metadata_priority={file_priority}");

            let xml = read_comicinfo_from_zip(&cbz).unwrap().expect("ComicInfo.xml embedded");
            assert!(xml.contains("<Count>6</Count>"), "file_metadata_priority={file_priority}:\n{xml}");
            assert!(xml.contains("<PageCount>17</PageCount>"), "file_metadata_priority={file_priority}:\n{xml}");
            assert!(xml.contains(r#"<Page Image="1" />"#), "Pages block survives, file_metadata_priority={file_priority}:\n{xml}");
            assert!(xml.contains("<Series>Nick Fury</Series>"), "an Omnibus-modeled tag always takes the DB value, file_metadata_priority={file_priority}:\n{xml}");
            assert!(xml.contains("<Summary>provider summary</Summary>"), "a modeled tag is never defended against the DB, file_metadata_priority={file_priority}:\n{xml}");
            // A modeled field that's blank in the DB clears the file's old value instead of reviving
            // it: the builder writes every tag it models, empty ones included, so the merge never
            // carries the file's <Title> over.
            assert!(!xml.contains("Old file title"), "a blank DB title clears the file's, file_metadata_priority={file_priority}:\n{xml}");
            assert!(xml.contains("<Title></Title>"), "file_metadata_priority={file_priority}:\n{xml}");

            let _ = std::fs::remove_dir_all(&base);
        }
    }

    // #203 Phase 1 — the two halves of the zero-API restore, proven together through the real embed
    // job: series.json records WHICH volumes are attached, and each annual FILE records which one it
    // belongs to. A wipe → rescan can rebuild the whole lane from these two facts alone.
    #[tokio::test]
    async fn annual_files_carry_their_attached_volume_id_and_series_json_lists_it() {
        let base = std::env::temp_dir().join(format!("omnibus_av_writer_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let folder = base.join("Batman (2011)");
        std::fs::create_dir_all(&folder).unwrap();
        let make_cbz = |name: &str| {
            let p = folder.join(name);
            let f = File::create(&p).unwrap();
            let mut zw = ZipWriter::new(f);
            zw.start_file("01.jpg", SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.finish().unwrap();
            p
        };
        let main_cbz = make_cbz("Batman 001.cbz");
        let annual_cbz = make_cbz("Batman Annual 001.cbz");

        let db_file = base.join("av.db");
        File::create(&db_file).unwrap();
        let db_url = format!("file:{}", db_file.to_string_lossy().replace('\\', "/"));
        let db = crate::db::Db::connect(&db_url, 2).await.expect("connect file-backed sqlite");
        for ddl in [
            r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#,
            r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, name TEXT, publisher TEXT, year INTEGER,
                "folderPath" TEXT, universe TEXT, "seriesGroup" TEXT, "isManga" INTEGER DEFAULT 0, "mangaType" TEXT,
                "metadataId" TEXT, "metadataSource" TEXT, genres TEXT, description TEXT, status TEXT,
                "bookType" TEXT, "cvId" INTEGER, "remoteCoverUrl" TEXT, "coverUrl" TEXT, imprint TEXT,
                "ageRating" TEXT, "seriesJsonWritten" INTEGER DEFAULT 0,
                writers TEXT, artists TEXT, "coverArtists" TEXT, colorists TEXT, letterers TEXT,
                characters TEXT, teams TEXT, locations TEXT, "storyArcs" TEXT,
                inker TEXT, editor TEXT, translator TEXT, tags TEXT, format TEXT,
                "languageISO" TEXT, "communityRating" REAL, "blackAndWhite" INTEGER,
                gtin TEXT, notes TEXT, "scanInformation" TEXT, review TEXT, "mainCharacterOrTeam" TEXT,
                "alternateSeries" TEXT, "alternateNumber" TEXT, "alternateCount" INTEGER, "storyArcNumber" TEXT)"#,
            r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "filePath" TEXT, number TEXT,
                "isAnnual" INTEGER DEFAULT 0, "hasCustomMetadata" INTEGER DEFAULT 0, "attachedVolumeId" TEXT, "coversIssues" TEXT, name TEXT, description TEXT,
                "releaseDate" TEXT, universe TEXT, genres TEXT, "storyArcs" TEXT,
                writers TEXT, artists TEXT, characters TEXT, "coverArtists" TEXT, colorists TEXT,
                letterers TEXT, teams TEXT, locations TEXT, inker TEXT, editor TEXT, translator TEXT,
                tags TEXT, "mainCharacterOrTeam" TEXT, "alternateSeries" TEXT, "alternateNumber" TEXT,
                "alternateCount" INTEGER, "storyArcNumber" TEXT, gtin TEXT, notes TEXT,
                "scanInformation" TEXT, review TEXT, "communityRating" REAL, "blackAndWhite" INTEGER,
                "metadataId" TEXT, "metadataSource" TEXT)"#,
            r#"CREATE TABLE "AttachedVolume" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataSource" TEXT,
                "volumeId" TEXT, kind TEXT, name TEXT, "startYear" INTEGER, "issueCount" INTEGER DEFAULT 0,
                "retained" BOOLEAN NOT NULL DEFAULT false, "lastSyncedAt" TEXT, "createdAt" TEXT, "updatedAt" TEXT)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.expect("create schema");
        }

        let folder_str = folder.to_string_lossy().replace('\\', "/");
        sqlx::query(
            r#"INSERT INTO "Series" (id, name, publisher, year, "folderPath", "metadataId", "metadataSource", status)
               VALUES ('s203', 'Batman', 'DC Comics', 2011, $1, '42821', 'COMICVINE', 'Ongoing')"#,
        ).bind(&folder_str).execute(&db.pool).await.unwrap();
        sqlx::query(
            r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name, "startYear")
               VALUES ('att1', 's203', 'COMICVINE', '49197', 'ANNUAL', 'Batman Annual', 2012)"#,
        ).execute(&db.pool).await.unwrap();
        sqlx::query(
            r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number, "isAnnual", "metadataId", "metadataSource")
               VALUES ('i_main', 's203', $1, '1', 0, '300001', 'COMICVINE')"#,
        ).bind(main_cbz.to_string_lossy().replace('\\', "/")).execute(&db.pool).await.unwrap();
        sqlx::query(
            r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number, "isAnnual", "attachedVolumeId", "metadataId", "metadataSource")
               VALUES ('i_annual', 's203', $1, '1', 1, 'att1', '400001', 'COMICVINE')"#,
        ).bind(annual_cbz.to_string_lossy().replace('\\', "/")).execute(&db.pool).await.unwrap();

        let (ok, fail, sj) = process_embed_job(
            db.clone(),
            EmbedRequest { series_id: Some("s203".to_string()), issue_ids: None },
        ).await.expect("embed job");
        assert_eq!((ok, fail, sj), (2, 0, 1), "both files embedded, one series.json written");

        // The annual's file names the ATTACHED volume — this is what re-links it after a wipe.
        let annual_xml = read_comicinfo_from_zip(&annual_cbz).unwrap().expect("annual ComicInfo");
        assert!(annual_xml.contains("<ComicVineVolumeId>49197</ComicVineVolumeId>"), "annual must carry its attached volume id:\n{annual_xml}");
        assert!(annual_xml.contains("<Format>Annual</Format>"), "Phase 0's domain marker still rides along:\n{annual_xml}");
        // The main run is untouched by any of this — it still names the series' own volume.
        let main_xml = read_comicinfo_from_zip(&main_cbz).unwrap().expect("main ComicInfo");
        assert!(main_xml.contains("<ComicVineVolumeId>42821</ComicVineVolumeId>"), "a main-run file keeps the series volume:\n{main_xml}");

        // #203 COLLECTED: a trade attached to the same series must NOT join the run's count — it
        // reprints issues already counted, so including it would report this 2-issue series as 3
        // and hand every consumer a wrong missing-issue calculation. Annuals DO count: an annual
        // is a distinct comic, and Mylar counts them too.
        sqlx::query(
            r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name, "startYear")
               VALUES ('att_tpb', 's203', 'COMICVINE', '77', 'COLLECTED', 'The Court of Owls', 2012)"#,
        ).execute(&db.pool).await.unwrap();
        sqlx::query(
            r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number, "isAnnual", "attachedVolumeId", "metadataId", "metadataSource")
               VALUES ('i_tpb', 's203', NULL, '1', 0, 'att_tpb', '500001', 'COMICVINE')"#,
        ).execute(&db.pool).await.unwrap();

        let (ok_c, _, sj_c) = process_embed_job(
            db.clone(),
            EmbedRequest { series_id: Some("s203".to_string()), issue_ids: None },
        ).await.expect("embed job with a collection attached");
        assert_eq!((ok_c, sj_c), (2, 1), "the file-less trade adds no embed, and series.json rewrites");

        let raw_c = std::fs::read_to_string(folder.join("series.json")).expect("series.json");
        let parsed_c: serde_json::Value = serde_json::from_str(&raw_c).expect("valid json");
        assert_eq!(parsed_c["metadata"]["total_issues"], 2, "a collected edition must not swell the run count");
        // It IS recorded as an attachment, so the zero-API restore rebuilds the link.
        let kinds: Vec<&str> = parsed_c["omnibus"]["attached_volumes"].as_array().unwrap()
            .iter().map(|a| a["kind"].as_str().unwrap()).collect();
        assert!(kinds.contains(&"COLLECTED") && kinds.contains(&"ANNUAL"), "both kinds recorded: {kinds:?}");

        // series.json carries the attachment list under OUR namespace, leaving the Mylar spec intact.
        let raw = std::fs::read_to_string(folder.join("series.json")).expect("series.json written");
        let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid json");
        assert_eq!(parsed["version"], "1.0.2");
        assert_eq!(parsed["metadata"]["name"], "Batman");
        // Mylar counts annuals in total_issues, and so do we — observable behavior, not internals.
        assert_eq!(parsed["metadata"]["total_issues"], 2);
        // Found by id rather than by index: the series carries more than one attachment by now,
        // and their order is the writer's business, not this assertion's.
        let attached = parsed["omnibus"]["attached_volumes"].as_array().expect("attachment list");
        let annual = attached.iter().find(|a| a["volume_id"] == "49197").expect("the annual volume");
        assert_eq!(annual["source"], "COMICVINE");
        assert_eq!(annual["kind"], "ANNUAL");
        assert_eq!(annual["start_year"], 2012);

        // No bookType on the row: Komga needs a non-null booktype, so "Print" goes out — marked as
        // our guess so the next scan doesn't read it back in as a real classification.
        assert_eq!(parsed["metadata"]["booktype"], "Print");
        assert_eq!(parsed["omnibus"]["booktype_guessed"], true);
        // A real bookType is exported as-is, with no guess mark.
        sqlx::query(r#"UPDATE "Series" SET "bookType" = 'TPB' WHERE id = 's203'"#).execute(&db.pool).await.unwrap();
        assert!(write_series_json(&db, "s203").await, "series.json rewrites with the real bookType");
        let raw_bt = std::fs::read_to_string(folder.join("series.json")).expect("series.json");
        let parsed_bt: serde_json::Value = serde_json::from_str(&raw_bt).expect("valid json");
        assert_eq!(parsed_bt["metadata"]["booktype"], "TPB");
        assert!(parsed_bt["omnibus"].get("booktype_guessed").is_none(), "a real bookType is not a guess:
{raw_bt}");
        // beta.036: no manga type, no key; a type is recorded under our namespace.
        assert!(parsed_bt.get("omnibus").and_then(|o| o.get("manga_type")).is_none(), "no type, no key:\n{raw_bt}");
        sqlx::query(r#"UPDATE "Series" SET "isManga" = 1, "mangaType" = 'MANHWA' WHERE id = 's203'"#).execute(&db.pool).await.unwrap();
        assert!(write_series_json(&db, "s203").await, "series.json rewrites with the manga type");
        let raw_mt = std::fs::read_to_string(folder.join("series.json")).expect("series.json");
        let parsed_mt: serde_json::Value = serde_json::from_str(&raw_mt).expect("valid json");
        assert_eq!(parsed_mt["omnibus"]["manga_type"], "MANHWA");
        // beta.038: Manga unticked, the type kept in the database: the comic's series.json drops it.
        sqlx::query(r#"UPDATE "Series" SET "isManga" = 0 WHERE id = 's203'"#).execute(&db.pool).await.unwrap();
        assert!(write_series_json(&db, "s203").await, "series.json rewrites for the comic");
        let raw_cm = std::fs::read_to_string(folder.join("series.json")).expect("series.json");
        let parsed_cm: serde_json::Value = serde_json::from_str(&raw_cm).expect("valid json");
        assert!(parsed_cm.get("omnibus").and_then(|o| o.get("manga_type")).is_none(), "a comic's series.json has no manga type:\n{raw_cm}");
        sqlx::query(r#"UPDATE "Series" SET "isManga" = 0, "mangaType" = NULL WHERE id = 's203'"#).execute(&db.pool).await.unwrap();

        // #203 LOCAL: a local edition's books are recorded by NUMBER ("local:1"), never by a
        // provider id they don't have — that is what the local sync restores them from.
        sqlx::query(
            r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name, "startYear")
               VALUES ('att_local', 's203', 'LOCAL', 'local_abc', 'COLLECTED', 'Court of Owls Compendium', NULL)"#,
        ).execute(&db.pool).await.unwrap();
        sqlx::query(
            r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number, "isAnnual", "attachedVolumeId", "metadataId", "metadataSource", "coversIssues")
               VALUES ('i_local', 's203', NULL, '1', 0, 'att_local', 'local_att_local_1', 'LOCAL', '1-11')"#,
        ).execute(&db.pool).await.unwrap();
        assert!(write_series_json(&db, "s203").await, "series.json rewrites with the local edition");
        let raw_l = std::fs::read_to_string(folder.join("series.json")).expect("series.json");
        let parsed_l: serde_json::Value = serde_json::from_str(&raw_l).expect("valid json");
        let local = parsed_l["omnibus"]["attached_volumes"].as_array().unwrap().iter().find(|a| a["source"] == "LOCAL").expect("the local edition");
        assert_eq!(local["books"][0]["issue_id"], "local:1");
        assert_eq!(local["books"][0]["covers"], "1-11");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn strip_html_removes_tags() {
        assert_eq!(strip_html("<p>Hello <b>world</b></p>"), "Hello world");
        assert_eq!(strip_html("Plain text"), "Plain text");
        assert_eq!(strip_html("  <i>x</i>  "), "x");
    }

    #[test]
    fn json_array_helpers() {
        assert_eq!(clean_json_array(Some(r#"["a","b"]"#)), "a, b");
        assert_eq!(clean_json_array(None), "");
        assert_eq!(clean_json_array(Some("not json")), "");
        assert_eq!(parse_json_array(Some(r#"["x"]"#)), vec!["x".to_string()]);
    }

    #[test]
    fn month_year_formatting_for_publication_run() {
        assert_eq!(format_month_year("1999-03-15"), "March 1999");
        assert_eq!(format_month_year("2020-12"), "December 2020");
        assert_eq!(format_month_year("2020"), "2020"); // no month -> year only
        assert_eq!(format_month_year("2020-00-01"), "2020"); // invalid month index
        assert_eq!(format_month_year("2020-13"), "2020");
    }
    const GEN: &str = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<ComicInfo xmlns:xsd=\"http://www.w3.org/2001/XMLSchema\">\n  <Series>Nick Fury</Series>\n  <Number>1</Number>\n  <Summary>provider text</Summary>\n  <Year>2017</Year>\n  <Month>04</Month>\n  <Day>19</Day>\n  <Editor>A, B, C</Editor>\n  <Genre>Superhero</Genre>\n  <Web>https://comicvine.gamespot.com/issue/4000-1/</Web>\n</ComicInfo>";
    const OLD: &str = "<?xml version=\"1.0\"?>\n<ComicInfo>\n  <Series>Old Name</Series>\n  <Number>1</Number>\n  <Summary>file text</Summary>\n  <Count>6</Count>\n  <PageCount>17</PageCount>\n  <Year>2017</Year>\n  <Month>6</Month>\n  <Day>30</Day>\n  <Editor>A, B</Editor>\n  <Genre />\n  <Web>https://comicvine.gamespot.com/x/4000-1/</Web>\n  <Pages>\n    <Page Image=\"0\" ImageWidth=\"1988\" Type=\"FrontCover\" />\n    <Page Image=\"1\" />\n  </Pages>\n</ComicInfo>";

    #[test]
    fn merge_keeps_generated_for_modeled_tags_and_carries_over_tags_omnibus_does_not_model() {
        // Review of #232: dropped per-tag "file wins" entirely -- with file_metadata_priority on,
        // the DB already holds the file's own values for every tag Omnibus models (the scan fills
        // them in, a sync only fills blanks), so `generated` is trusted outright for those. The
        // embed's only remaining job is not LOSING a tag Omnibus has no column for at all.
        let m = merge_comicinfo(GEN, OLD, "test.cbz");
        let tags = top_level_elements(&m);
        let get = |n: &str| tags.iter().find(|(name, _, _)| name == n).map(|(_, r, _)| r.clone());
        assert_eq!(get("Series").unwrap(), "<Series>Nick Fury</Series>");
        assert_eq!(get("Web").unwrap(), "<Web>https://comicvine.gamespot.com/issue/4000-1/</Web>");
        assert_eq!(get("Summary").unwrap(), "<Summary>provider text</Summary>", "a modeled tag always takes the generated value");
        assert_eq!(get("Month").unwrap(), "<Month>04</Month>");
        assert_eq!(get("Day").unwrap(), "<Day>19</Day>");
        assert_eq!(get("Editor").unwrap(), "<Editor>A, B, C</Editor>");
        assert_eq!(get("Genre").unwrap(), "<Genre>Superhero</Genre>");
        // The real fix: tags Omnibus's schema has no column for at all survive verbatim, in every
        // case, because the DB literally cannot have an opinion on data it doesn't model.
        assert_eq!(get("Count").unwrap(), "<Count>6</Count>");
        assert_eq!(get("PageCount").unwrap(), "<PageCount>17</PageCount>");
        assert!(get("Pages").unwrap().contains(r#"<Page Image="1" />"#), "Pages block survives verbatim");
        assert_eq!(merge_comicinfo(GEN, &m, "test.cbz"), m, "merging is idempotent (unchanged files are not repacked)");
    }

    #[test]
    fn merge_handles_a_bom_prefixed_crlf_comicinfo() {
        // ComicRack and other .NET taggers write a byte-order mark (and CRLF). Unstripped, every
        // slice came out 3 bytes early: "<Count>6</Cou", "</Pag", and a file nothing could read.
        let old = "\u{feff}<?xml version=\"1.0\"?>\r\n<ComicInfo>\r\n  <Series>Old Name</Series>\r\n  <Count>6</Count>\r\n  <PageCount>17</PageCount>\r\n  <Pages>\r\n    <Page Image=\"0\" Type=\"FrontCover\" />\r\n    <Page Image=\"1\" />\r\n  </Pages>\r\n</ComicInfo>";
        let m = merge_comicinfo(GEN, old, "test.cbz");
        assert!(is_well_formed_xml(&m), "merged output must parse:\n{m}");
        let tags = top_level_elements(&m);
        let get = |n: &str| tags.iter().find(|(name, _, _)| name == n).map(|(_, r, _)| r.clone());
        assert_eq!(get("Count").unwrap(), "<Count>6</Count>");
        assert_eq!(get("PageCount").unwrap(), "<PageCount>17</PageCount>");
        assert!(get("Pages").unwrap().ends_with("</Pages>"));
        assert!(get("Pages").unwrap().contains(r#"<Page Image="1" />"#));
        assert_eq!(get("Series").unwrap(), "<Series>Nick Fury</Series>");
    }

    #[test]
    fn merge_survives_a_bare_ampersand_ahead_of_carried_tags() {
        // Unsanitised, the `&` stops the parse and every carried tag after it is silently dropped.
        let old = "<?xml version=\"1.0\"?><ComicInfo><Notes>Tom & Jerry</Notes><Count>6</Count><PageCount>17</PageCount></ComicInfo>";
        let m = merge_comicinfo(GEN, old, "test.cbz");
        assert!(is_well_formed_xml(&m), "merged output must parse:\n{m}");
        assert!(m.contains("<Count>6</Count>"), "{m}");
        assert!(m.contains("<PageCount>17</PageCount>"), "{m}");
    }

    #[test]
    fn well_formed_check_rejects_truncated_or_mismatched_xml() {
        assert!(is_well_formed_xml(GEN));
        assert!(!is_well_formed_xml("<ComicInfo><Count>6</Cou"));
        assert!(!is_well_formed_xml("<ComicInfo><Count>6</Count><Pages></Pag"));
        assert!(!is_well_formed_xml("<ComicInfo><Count>6</PageCount></ComicInfo>"));
        assert!(!is_well_formed_xml(""));
    }

    #[test]
    fn merge_falls_back_to_generated_on_unparseable_existing() {
        assert_eq!(merge_comicinfo(GEN, "not xml at all", "test.cbz"), GEN);
        assert_eq!(merge_comicinfo(GEN, "<ComicInfo></ComicInfo>", "test.cbz"), GEN);
    }

    // #251: one rule for a sync's ComicInfo.xml writes (Node twin: src/lib/comicinfo-writes.ts).
    #[test]
    fn a_sync_writes_comicinfo_per_the_setting_unless_an_edit_chose_for_itself() {
        assert!(writes_comicinfo(None, None), "an absent row is the default: on");
        assert!(writes_comicinfo(Some("true"), None));
        assert!(!writes_comicinfo(Some("false"), None), "off: Omnibus never writes ComicInfo.xml on its own");
        assert!(writes_comicinfo(Some("false"), Some(true)), "an edit's own toggle wins (the Smart Matcher's Write to file)");
        assert!(!writes_comicinfo(Some("true"), Some(false)), "...including its keep-in-Omnibus choice");
    }
    // beta.050: a manga series' MangaUpdates link fills the Writer, Penciller, Genre and Web its issues and
    // the series left blank - never over their own values, never for a comic - and series.json keeps the link.
    async fn embed_with_manga_link(tag: &str, is_manga: i64, series_cols: &str, series_vals: &str, issue_cols: &str, issue_vals: &str) -> (String, serde_json::Value) {
        let base = std::env::temp_dir().join(format!("omnibus_mu_{}_{}", tag, uuid::Uuid::new_v4()));
        let folder = base.join("Berserk");
        std::fs::create_dir_all(&folder).unwrap();
        let cbz = folder.join("Berserk v01.cbz");
        {
            let mut zw = ZipWriter::new(File::create(&cbz).unwrap());
            zw.start_file("01.jpg", SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.finish().unwrap();
        }
        let db_file = base.join("mu.db");
        File::create(&db_file).unwrap();
        let db = crate::db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        for ddl in [
            r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#,
            r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, name TEXT, publisher TEXT, year INTEGER,
                "folderPath" TEXT, universe TEXT, "seriesGroup" TEXT, "isManga" INTEGER DEFAULT 0, "mangaType" TEXT,
                "metadataId" TEXT, "metadataSource" TEXT, genres TEXT, description TEXT, status TEXT,
                "bookType" TEXT, "cvId" INTEGER, "remoteCoverUrl" TEXT, "coverUrl" TEXT, imprint TEXT,
                "ageRating" TEXT, "seriesJsonWritten" INTEGER DEFAULT 0,
                writers TEXT, artists TEXT, "coverArtists" TEXT, colorists TEXT, letterers TEXT,
                characters TEXT, teams TEXT, locations TEXT, "storyArcs" TEXT,
                inker TEXT, editor TEXT, translator TEXT, tags TEXT, format TEXT,
                "languageISO" TEXT, "communityRating" REAL, "blackAndWhite" INTEGER,
                gtin TEXT, notes TEXT, "scanInformation" TEXT, review TEXT, "mainCharacterOrTeam" TEXT,
                "alternateSeries" TEXT, "alternateNumber" TEXT, "alternateCount" INTEGER, "storyArcNumber" TEXT,
                "mangaLinkSource" TEXT, "mangaLinkId" TEXT, "mangaLinkBy" TEXT, "mangaInfo" TEXT)"#,
            r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "filePath" TEXT, number TEXT,
                "isAnnual" INTEGER DEFAULT 0, "hasCustomMetadata" INTEGER DEFAULT 0, "attachedVolumeId" TEXT, "coversIssues" TEXT, name TEXT, description TEXT,
                "releaseDate" TEXT, universe TEXT, genres TEXT, "storyArcs" TEXT,
                writers TEXT, artists TEXT, characters TEXT, "coverArtists" TEXT, colorists TEXT,
                letterers TEXT, teams TEXT, locations TEXT, inker TEXT, editor TEXT, translator TEXT,
                tags TEXT, "mainCharacterOrTeam" TEXT, "alternateSeries" TEXT, "alternateNumber" TEXT,
                "alternateCount" INTEGER, "storyArcNumber" TEXT, gtin TEXT, notes TEXT,
                "scanInformation" TEXT, review TEXT, "communityRating" REAL, "blackAndWhite" INTEGER,
                "metadataId" TEXT, "metadataSource" TEXT)"#,
            r#"CREATE TABLE "AttachedVolume" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataSource" TEXT,
                "volumeId" TEXT, kind TEXT, name TEXT, "startYear" INTEGER, "issueCount" INTEGER DEFAULT 0,
                "retained" BOOLEAN NOT NULL DEFAULT false, "lastSyncedAt" TEXT, "createdAt" TEXT, "updatedAt" TEXT)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.expect("create schema");
        }
        let info = r#"{"v":1,"title":"Berserk","url":"https://www.mangaupdates.com/series/x/berserk","authors":["MIURA Kentarou"],"artists":["Studio Gaga"],"genres":["Action","Seinen"],"publishers":{"original":[],"english":[]}}"#;
        let folder_str = folder.to_string_lossy().replace('\\', "/");
        sqlx::query(sqlx::AssertSqlSafe(format!(
            r#"INSERT INTO "Series" (id, name, year, "folderPath", "isManga", "mangaLinkSource", "mangaLinkId", "mangaLinkBy", "mangaInfo"{series_cols})
               VALUES ('s1', 'Berserk', 1989, $1, $2, 'MANGAUPDATES', '55099564912', 'AUTO', $3{series_vals})"#
        ))).bind(&folder_str).bind(is_manga).bind(info).execute(&db.pool).await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!(
            r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number{issue_cols}) VALUES ('i1', 's1', $1, '1'{issue_vals})"#
        ))).bind(cbz.to_string_lossy().replace('\\', "/")).execute(&db.pool).await.unwrap();

        process_embed_job(db.clone(), EmbedRequest { series_id: Some("s1".to_string()), issue_ids: None }).await.expect("embed job");
        let xml = read_comicinfo_from_zip(&cbz).unwrap().expect("ComicInfo.xml");
        let sj = std::fs::read_to_string(folder.join("series.json")).ok().and_then(|r| serde_json::from_str(&r).ok()).unwrap_or(serde_json::Value::Null);
        let _ = std::fs::remove_dir_all(&base);
        (xml, sj)
    }

    #[tokio::test]
    async fn a_manga_s_mangaupdates_link_fills_only_what_is_blank() {
        let (xml, sj) = embed_with_manga_link("blank", 1, "", "", "", "").await;
        assert!(xml.contains("<Writer>MIURA Kentarou</Writer>"), "{xml}");
        assert!(xml.contains("<Penciller>Studio Gaga</Penciller>"), "{xml}");
        assert!(xml.contains("<Genre>Action, Seinen, Manga</Genre>"), "{xml}");
        assert!(xml.contains("<Web>https://www.mangaupdates.com/series/x/berserk</Web>"), "{xml}");
        assert_eq!(sj["omnibus"]["manga_link"], serde_json::json!({ "source": "MANGAUPDATES", "id": "55099564912", "by": "AUTO" }));

        // The issue's own and the series' own values win; a ComicVine id keeps ComicVine's Web.
        let (own, _) = embed_with_manga_link("own", 1, r#", "metadataId", "metadataSource", artists, genres"#, r#", '4050', 'COMICVINE', '["Series Artist"]', '["Horror"]'"#,
            r#", writers"#, r#", '["Issue Writer"]'"#).await;
        assert!(own.contains("<Writer>Issue Writer</Writer>") && !own.contains("MIURA"), "{own}");
        assert!(own.contains("<Penciller>Series Artist</Penciller>") && !own.contains("Studio Gaga"), "{own}");
        assert!(own.contains("<Genre>Horror, Manga</Genre>"), "{own}");
        assert!(own.contains("<Web>https://comicvine.gamespot.com/volume/4050-4050/</Web>"), "{own}");
    }

    #[tokio::test]
    async fn a_comic_never_takes_a_stray_mangaupdates_link() {
        let (xml, sj) = embed_with_manga_link("comic", 0, "", "", "", "").await;
        for absent in ["MIURA", "Studio Gaga", "Seinen", "mangaupdates"] {
            assert!(!xml.contains(absent), "a comic's ComicInfo must not carry {absent}:\n{xml}");
        }
        assert!(sj.get("omnibus").and_then(|o| o.get("manga_link")).is_none(), "no manga_link for a comic: {sj}");
    }
}
