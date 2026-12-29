use crate::db::{in_savepoint, Db, Dialect};
use sqlx::Row;
use std::collections::{HashSet, HashMap};
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, OnceLock};
use regex::Regex;
use serde::Deserialize;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use uuid::Uuid;
use zip::ZipArchive;

// ============================================================================
// ComicInfo.xml parsing (parity with src/lib/metadata-extractor.ts parseComicInfo)
// ============================================================================

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct ScanComicInfo {
    series: Option<String>,
    publisher: Option<String>,
    volume: Option<String>,
    year: Option<String>,
    month: Option<String>,
    day: Option<String>,
    number: Option<String>,
    manga: Option<String>,
    web: Option<String>,
    series_group: Option<String>,
    comic_vine_volume_id: Option<String>,
    comic_vine_issue_id: Option<String>,
    metron_id: Option<String>,
    metron_issue_id: Option<String>,
    // Narrative + credit fields (discussion #177): stored per issue at scan so a tagged library's
    // metadata lands in the app without burning provider API budget. Comma-separated list tags.
    notes: Option<String>,
    title: Option<String>,
    summary: Option<String>,
    genre: Option<String>,
    writer: Option<String>,
    penciller: Option<String>,
    inker: Option<String>,
    cover_artist: Option<String>,
    colorist: Option<String>,
    letterer: Option<String>,
    characters: Option<String>,
    teams: Option<String>,
    locations: Option<String>,
    story_arc: Option<String>,
    // #199 series-default tags (read-side): values the writer embeds from the Series columns come
    // back at scan, so a wipe/rebuild keeps them and pre-tagged libraries contribute them (5H).
    // PascalCase rename_all covers most; the two all-caps tags need explicit renames.
    tags: Option<String>,
    editor: Option<String>,
    translator: Option<String>,
    imprint: Option<String>,
    format: Option<String>,
    #[serde(rename = "LanguageISO")]
    language_iso: Option<String>,
    age_rating: Option<String>,
    community_rating: Option<String>,
    black_and_white: Option<String>,
    #[serde(rename = "GTIN")]
    gtin: Option<String>,
    scan_information: Option<String>,
    review: Option<String>,
    main_character_or_team: Option<String>,
    alternate_series: Option<String>,
    alternate_number: Option<String>,
    alternate_count: Option<String>,
    story_arc_number: Option<String>,
}

struct DerivedMeta {
    cv_id: Option<i32>,
    metron_id: Option<i32>,
    /// Raw issue ids, kept so the dynamic issue→volume resolution can tell WHICH provider the
    /// file carries evidence for (parity with parseComicInfo's cvIssueId/metronIssueId locals).
    cv_issue_id: Option<i32>,
    metron_issue_id: Option<i32>,
    /// String form of (metronId || cvId) — goes into the metadataId column.
    metadata_id: Option<String>,
    /// String form of (metronIssueId || cvIssueId).
    metadata_issue_id: Option<String>,
    metadata_source: String,
    is_manga: bool,
    parsed_year: Option<i32>,
}

impl DerivedMeta {
    /// Recompute the resolved source + series id after dynamic resolution filled in cv_id/metron_id
    /// (parity with parseComicInfo's resolvedMetaSource/resolvedMetaId, which run AFTER step 3).
    fn recompute_resolved(&mut self) {
        self.metadata_source = if self.metron_id.is_some() || self.metron_issue_id.is_some() {
            "METRON"
        } else if self.cv_id.is_some() || self.cv_issue_id.is_some() {
            "COMICVINE"
        } else {
            "LOCAL"
        }
        .to_string();
        self.metadata_id = self.metron_id.or(self.cv_id).map(|v| v.to_string());
    }
}

fn parse_i32(s: &str) -> Option<i32> {
    s.trim().parse::<i32>().ok()
}

fn capture_i32(re: &Regex, haystack: &str) -> Option<i32> {
    re.captures(haystack)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<i32>().ok())
}

fn web_re_cv_vol() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)(?:comicvine\.gamespot\.com|comicvine\.com)/.*/4050-(\d+)").unwrap())
}
fn web_re_cv_issue() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)(?:comicvine\.gamespot\.com|comicvine\.com)/.*/4000-(\d+)").unwrap())
}
fn web_re_metron_series() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)metron\.cloud/series/(\d+)").unwrap())
}
fn web_re_metron_issue() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)metron\.cloud/issue/(\d+)").unwrap())
}

/// Off-thread page count for an on-disk archive; 0 when unreadable. Counts zip-family natively and
/// RAR-family via the unrar listing (native CBR reading) — the pageCount=0 backfill sweep below
/// therefore heals RAR libraries scanned by older zip-only builds without a rescan. Only a real 7z
/// stays 0 until CBZ conversion.
async fn count_pages_blocking(file: &str) -> i32 {
    let f = file.to_string();
    tokio::task::spawn_blocking(move || crate::converter::count_archive_pages(Path::new(&f)))
        .await
        .ok()
        .flatten()
        .unwrap_or(0)
}

/// Reads ComicInfo.xml out of a comic archive. CBZ/ZIP reads via the zip crate; CBR/RAR (discussion
/// #177) lists + prints the entry via unrar, so CBR-only tagged libraries contribute ComicInfo
/// evidence at scan time too instead of relying solely on series.json.
fn parse_comic_info(path: &Path) -> Option<ScanComicInfo> {
    quick_xml::de::from_str(&comic_info_xml(path)?).ok()
}

/// The ComicInfo.xml text of a comic archive, ready to parse: bare ampersands sanitized, BOM
/// dropped. Signature-dispatch (extensions lie): "Rar!" -> unrar; 7z magic -> native 7z; else zip.
/// The watched folder reads with it too, so a RAR or 7z it leaves as it is (Auto-Convert off, or a
/// failed conversion) still files into its series.
pub(crate) fn comic_info_xml(path: &Path) -> Option<String> {
    let mut sig = [0u8; 6];
    let n = File::open(path).and_then(|mut f| f.read(&mut sig)).unwrap_or(0);
    let xml = if n >= 4 && sig[..4] == [0x52, 0x61, 0x72, 0x21] {
        String::from_utf8_lossy(&comic_info_bytes_rar(path)?).into_owned()
    } else if n >= 6 && sig[..6] == [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C] {
        // 7z (.cb7): straight out of the archive with the pure-Rust decoder (no CLI).
        String::from_utf8_lossy(&crate::converter::sevenz_read_by_basename(path, "comicinfo.xml")?).into_owned()
    } else {
        comic_info_text_zip(path)?
    };
    // Sanitize bare ampersands without breaking real entities (parity with metadata-extractor.ts:34).
    Some(sanitize_xml_ampersands(&xml).trim_start_matches('\u{feff}').to_string())
}

fn comic_info_text_zip(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut archive = ZipArchive::new(file).ok()?;

    for i in 0..archive.len() {
        if let Ok(mut entry) = archive.by_index(i) {
            if entry.name().is_ok_and(|n| n.eq_ignore_ascii_case("comicinfo.xml")) {
                let mut xml = String::new();
                if entry.read_to_string(&mut xml).is_ok() {
                    return Some(xml);
                }
            }
        }
    }
    None
}

/// RAR branch: find the ComicInfo entry case-insensitively via `unrar lb`, then print it to stdout
/// with `unrar p`. Any missing binary / listing failure is a None — the scan proceeds on the
/// folder's other evidence (series.json, folder name).
fn comic_info_bytes_rar(path: &Path) -> Option<Vec<u8>> {
    let list = std::process::Command::new("unrar")
        .args(["lb", "-p-"])
        .arg(path)
        .output()
        .ok()?;
    let entry = String::from_utf8_lossy(&list.stdout)
        .lines()
        .map(str::trim)
        .find(|l| l.rsplit(['/', '\\']).next().unwrap_or("").eq_ignore_ascii_case("comicinfo.xml"))
        .map(str::to_string)?;
    let out = std::process::Command::new("unrar")
        .args(["p", "-inul", "-p-"])
        .arg(path)
        .arg(&entry)
        .output()
        .ok()?;
    (!out.stdout.is_empty()).then_some(out.stdout)
}

/// Replaces `&` that is not the start of a valid XML entity with `&amp;`.
pub(crate) fn sanitize_xml_ampersands(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for (idx, c) in input.char_indices() {
        if c == '&' {
            let rest = &input[idx..];
            let valid = rest.starts_with("&amp;")
                || rest.starts_with("&lt;")
                || rest.starts_with("&gt;")
                || rest.starts_with("&quot;")
                || rest.starts_with("&apos;")
                || is_numeric_entity(rest);
            if valid {
                out.push('&');
            } else {
                out.push_str("&amp;");
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// True if `s` (which starts with '&') is a numeric entity like `&#123;` or `&#xAF;`.
fn is_numeric_entity(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 4 || bytes[1] != b'#' {
        return false;
    }
    let hex = bytes[2] == b'x' || bytes[2] == b'X';
    let start = if hex { 3 } else { 2 };
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        let ok = if hex { b.is_ascii_hexdigit() } else { b.is_ascii_digit() };
        if ok {
            i += 1;
        } else {
            break;
        }
    }
    i > start && i < bytes.len() && bytes[i] == b';'
}

/// Folder-level Mylar-spec series.json (discussion #177). Omnibus writes these itself
/// (metadata_writer) and Mylar-migrated libraries arrive with them. `comicid` is the ComicVine
/// VOLUME id per the Mylar spec — a direct, zero-API series match that works even when the folder's
/// archives are RAR/CBR (where ComicInfo.xml can't be read pre-conversion).
#[derive(Debug, Default)]
pub(crate) struct SeriesJsonInfo {
    comicid: Option<i64>,
    name: Option<String>,
    publisher: Option<String>,
    year: Option<i32>,
    description: Option<String>,
    booktype: Option<String>,
    /// Mapped to Omnibus status values: "Ended" | "Ongoing".
    status: Option<String>,
    /// #203 Phase 1: our own `omnibus.attached_volumes` block. Half of the zero-API restore — the
    /// file says WHICH volumes are attached to this series; each annual file's ComicInfo says which
    /// one it came from. Absent in a foreign (Mylar-written) series.json, which is the point of the
    /// namespace.
    pub(crate) attached_volumes: Vec<AttachedVolumeSeed>,
}

/// One attachment as recorded in series.json.
#[derive(Debug, Clone)]
pub(crate) struct AttachedVolumeSeed {
    pub(crate) source: String,
    pub(crate) volume_id: String,
    pub(crate) kind: String,
    pub(crate) name: Option<String>,
    pub(crate) start_year: Option<i32>,
    /// #203 COLLECTED coverage: (provider issue id, covers) per book that had coverage when the
    /// file was written — the lane sync restores it onto the recreated book rows with no calls.
    pub(crate) books: Vec<(String, String)>,
    /// #239: the admin chose "Leave it as its own series" for this volume. Absent = false.
    pub(crate) retained: bool,
}

fn parse_series_json(content: &str) -> Option<SeriesJsonInfo> {
    let v: serde_json::Value = serde_json::from_str(content).ok()?;
    let m = v.get("metadata")?;
    if !m.is_object() {
        return None;
    }
    let get_str = |k: &str| m.get(k).and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let comicid = m.get("comicid")
        .and_then(|c| c.as_i64().or_else(|| c.as_str().and_then(|s| s.trim().parse().ok())))
        .filter(|id| *id > 0);
    let year = m.get("year")
        .and_then(|y| y.as_i64().or_else(|| y.as_str().and_then(|s| s.trim().parse().ok())))
        .map(|y| y as i32)
        .filter(|y| *y != 0);
    let status = get_str("status").map(|s| if s.eq_ignore_ascii_case("ended") { "Ended".to_string() } else { "Ongoing".to_string() });
    // #203 Phase 1: our namespaced block. A missing/foreign shape is simply no attachments — this
    // must never make an otherwise-valid Mylar series.json unparseable.
    let attached_volumes = v
        .get("omnibus")
        .and_then(|o| o.get("attached_volumes"))
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|e| {
                    let volume_id = e.get("volume_id")
                        .and_then(|x| x.as_str().map(str::to_string).or_else(|| x.as_i64().map(|n| n.to_string())))
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())?;
                    let books = e.get("books").and_then(|b| b.as_array())
                        .map(|arr| arr.iter().filter_map(|b| {
                            let id = b.get("issue_id")
                                .and_then(|x| x.as_str().map(str::to_string).or_else(|| x.as_i64().map(|n| n.to_string())))
                                .map(|s| s.trim().to_string()).filter(|s| !s.is_empty())?;
                            let covers = b.get("covers").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty())?;
                            Some((id, covers.to_string()))
                        }).collect())
                        .unwrap_or_default();
                    Some(AttachedVolumeSeed {
                        source: e.get("source").and_then(|x| x.as_str()).filter(|s| !s.is_empty()).unwrap_or("COMICVINE").to_string(),
                        volume_id,
                        kind: e.get("kind").and_then(|x| x.as_str()).filter(|s| !s.is_empty()).unwrap_or("ANNUAL").to_string(),
                        name: e.get("name").and_then(|x| x.as_str()).filter(|s| !s.is_empty()).map(str::to_string),
                        start_year: e.get("start_year").and_then(|x| x.as_i64()).map(|y| y as i32).filter(|y| *y != 0),
                        books,
                        retained: e.get("retained").and_then(|x| x.as_bool()).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    // The writer exports "Print" for an unclassified series (Komga rejects a null booktype) and
    // marks it as a guess; reading it back would stamp that guess into bookType for good, since
    // every source only fills a blank. Foreign files never carry the mark, so their value stands.
    let booktype_guessed = v
        .get("omnibus")
        .and_then(|o| o.get("booktype_guessed"))
        .and_then(|g| g.as_bool())
        .unwrap_or(false);
    Some(SeriesJsonInfo {
        comicid,
        name: get_str("name"),
        publisher: get_str("publisher"),
        year,
        description: get_str("description_text"),
        booktype: if booktype_guessed { None } else { get_str("booktype") },
        status,
        attached_volumes,
    })
}

/// Reads `<folder>/series.json` if present. Any read/parse failure is a None (the scan proceeds on
/// ComicInfo/folder-name evidence), but a malformed file in a tagged library is worth a log line.
pub(crate) fn read_series_json(folder: &Path) -> Option<SeriesJsonInfo> {
    let path = folder.join("series.json");
    let content = std::fs::read_to_string(&path).ok()?;
    let parsed = parse_series_json(&content);
    if parsed.is_none() {
        log::warn!("[Scanner] {} exists but is not a parseable Mylar-spec series.json — ignoring it.", path.display());
    }
    parsed
}

fn notes_re_issue_id() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)issue\s*id\s*:?\s*#?(\d+)").unwrap())
}
fn notes_re_cvdb() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)CVDB(\d+)").unwrap())
}

/// (cv_issue_id, metron_issue_id) from a ComicTagger/Mylar `<Notes>` tag (discussion #177):
/// "[Issue ID 123456]" (provider named in the surrounding text; Comic Vine unless Metron is named)
/// or the newer short form "[CVDB987]". Older tagged files carry ONLY Notes — no Web, no dedicated
/// id tags — and previously fell all the way through to name-search.
fn notes_issue_ids(notes: &str) -> (Option<i32>, Option<i32>) {
    if let Some(id) = capture_i32(notes_re_cvdb(), notes) {
        return (Some(id), None);
    }
    if let Some(id) = capture_i32(notes_re_issue_id(), notes) {
        if notes.to_lowercase().contains("metron") {
            return (None, Some(id));
        }
        return (Some(id), None);
    }
    (None, None)
}

/// ISO release date (YYYY-MM-DD, the shape providers write and the calendar indexes on) from
/// ComicInfo `<Year>/<Month>/<Day>` (discussion #182 — completes the embed round-trip: the embed
/// writer already emits all three from Issue.releaseDate). A month is REQUIRED: many taggers stamp
/// `<Year>` alone with the SERIES year on every issue (our own embed writer falls back to it), and
/// reading that back as a release date would fabricate per-issue dates. A missing/invalid day
/// rounds to the 1st (ComicVine/Mylar cover-date convention; older ComicTagger omits Day).
pub(crate) fn compose_release_date(year: Option<i32>, month: Option<i32>, day: Option<i32>) -> Option<String> {
    let y = year.filter(|y| (1000..=2999).contains(y))?;
    let m = month.filter(|m| (1..=12).contains(m))?;
    let d = day.filter(|d| (1..=31).contains(d)).unwrap_or(1);
    Some(format!("{:04}-{:02}-{:02}", y, m, d))
}

fn comicinfo_number_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^(-?)0*(\d+(?:\.\d+)?[a-zA-Z]*)$").unwrap())
}

/// Byte range of the first whole-word "annual" (case-insensitive) in `s`, or None. Word-bounded
/// manually — the regex crate has no lookaround — so "Annualized" never matches (#203). ASCII
/// byte-window compare keeps indices valid inside UTF-8 (a continuation byte counts as a
/// boundary, same as Node's `[a-zA-Z]` lookarounds).
pub(crate) fn find_annual_token(s: &str) -> Option<(usize, usize)> {
    let b = s.as_bytes();
    if b.len() < 6 {
        return None;
    }
    for i in 0..=b.len() - 6 {
        if b[i..i + 6].eq_ignore_ascii_case(b"annual") {
            let before_ok = i == 0 || !b[i - 1].is_ascii_alphabetic();
            let after_ok = i + 6 >= b.len() || !b[i + 6].is_ascii_alphabetic();
            if before_ok && after_ok {
                return Some((i, i + 6));
            }
        }
    }
    None
}

/// Issue number + annual flag for a scanned file (discussion #182 / #203 Phase 0): the file's own
/// ComicInfo `<Number>` wins — it's the tagger's ground truth, where filename parsing only guesses —
/// with the filename as the fallback. Plain numeric shapes normalize like the filename parser's
/// output (leading zeros stripped, sign kept) so is_same_issue dedupe and sorting behave identically
/// for both origins; fancier numbers ("½", "1.MU") are stored verbatim.
///
/// Annual-ness (#203) is a separate signal set: ComicInfo `<Format>` naming Annual, an
/// "Annual N"-shaped `<Number>`, or the filename token — the FILENAME is consulted for the flag
/// even when ComicInfo supplies the number, because Mylar-style names carry the token while their
/// ComicInfo often doesn't.
#[cfg(test)]
fn issue_descriptor_for_file(
    info: Option<&ScanComicInfo>,
    file_name: &str,
    series_hint: Option<&str>,
) -> (String, bool) {
    descriptor_for_file(info, file_name, series_hint, false)
}

/// beta.037: the same for a file the scanner files into a series, its name read in manga mode when the
/// series (or its library) is manga - the ComicInfo `<Number>` still wins either way.
fn descriptor_for_file(
    info: Option<&ScanComicInfo>,
    file_name: &str,
    series_hint: Option<&str>,
    manga: bool,
) -> (String, bool) {
    let (number, annual) = stated_descriptor_for_file(info, file_name, series_hint, manga);
    (number.unwrap_or_else(|| "1".to_string()), annual)
}

/// beta.071: the same, None when neither the ComicInfo nor the file's name has a number - filed as #1, which is
/// a guess an answer about "the same issue" must not rest on.
fn stated_descriptor_for_file(
    info: Option<&ScanComicInfo>,
    file_name: &str,
    series_hint: Option<&str>,
    manga: bool,
) -> (Option<String>, bool) {
    let format_annual = info
        .and_then(|i| i.format.as_deref())
        .map(|f| find_annual_token(f).is_some())
        .unwrap_or(false);
    if let Some(num) = info.and_then(|i| i.number.as_deref()).map(str::trim).filter(|s| !s.is_empty()) {
        let filename_annual = descriptor_from_filename(file_name, series_hint, manga).1;
        // "<Number>Annual 3</Number>": the tagger put the domain in the number — strip the token,
        // keep its numbering ("Annual" alone = the one-shot form, #1).
        if let Some((start, end)) = find_annual_token(num) {
            if start == 0 {
                let rest = num[end..].trim_start_matches(['#', ' ']).trim();
                let n = if rest.is_empty() {
                    "1".to_string()
                } else if let Some(caps) = comicinfo_number_re().captures(rest) {
                    format!("{}{}", &caps[1], &caps[2])
                } else {
                    rest.to_string()
                };
                return (Some(n), true);
            }
        }
        if let Some(caps) = comicinfo_number_re().captures(num) {
            return (Some(format!("{}{}", &caps[1], &caps[2])), format_annual || filename_annual);
        }
        return (Some(num.to_string()), format_annual || filename_annual);
    }
    let (number, filename_annual) = stated_descriptor_from_filename(file_name, series_hint, manga);
    (number, filename_annual || format_annual)
}

/// Test-facing shim: the historical number-only contract, delegating to the descriptor (#203).
#[cfg(test)]
fn issue_number_for_file(info: Option<&ScanComicInfo>, file_name: &str, series_hint: Option<&str>) -> String {
    issue_descriptor_for_file(info, file_name, series_hint).0
}

/// The annual FLAG alone (#203), for callers that keep their own number semantics (watched_sync's
/// number is ComicInfo-only by design, and its ComicInfo type is its own). Signals: ComicInfo
/// `<Format>`, an "Annual…"-shaped `<Number>`, or the filename token.
/// The file whose ComicInfo speaks for the FOLDER. #203 Phase 1: an attached annual's file carries
/// its ATTACHED volume's id (that's what restores the link with zero API calls), so an annual must
/// never be the folder's identity witness while a main-run file exists — otherwise a rescan of
/// "Batman (2011)" could adopt the annual volume as the series itself. An all-annual folder
/// legitimately falls back to the first file.
fn identity_info<'a>(files: &[String], infos: &'a [Option<ScanComicInfo>]) -> Option<&'a ScanComicInfo> {
    let non_annual = files.iter().enumerate().find(|(idx, file)| {
        let info = infos.get(*idx).and_then(|o| o.as_ref());
        let file_name = Path::new(file).file_name().unwrap_or_default().to_string_lossy().to_string();
        !annual_flag_for_signals(
            info.and_then(|i| i.format.as_deref()),
            info.and_then(|i| i.number.as_deref()),
            &file_name,
        )
    });
    match non_annual {
        Some((idx, _)) => infos.get(idx).and_then(|o| o.as_ref()),
        None => infos.first().and_then(|o| o.as_ref()),
    }
}

pub(crate) fn annual_flag_for_signals(format: Option<&str>, number: Option<&str>, file_name: &str) -> bool {
    if format.is_some_and(|f| find_annual_token(f).is_some()) {
        return true;
    }
    if number.is_some_and(|n| find_annual_token(n).is_some()) {
        return true;
    }
    issue_descriptor_from_filename(file_name, None).1
}

/// #271: the annual flag rests on the file's `<Format>` ALONE — no "Annual…" `<Number>`, no filename
/// token. That is the one signal a mislabelled row feeds back to itself: the writer stamps an annual
/// row's file `<Format>Annual</Format>`, and a rescan of the renamed file reads it back as an annual.
/// Parity: annualByFormatOnly in src/lib/utils/issue-parser.ts.
pub(crate) fn annual_by_format_only(format: Option<&str>, number: Option<&str>, file_name: &str) -> bool {
    format.is_some_and(|f| find_annual_token(f).is_some())
        && number.is_none_or(|n| find_annual_token(n).is_none())
        && !issue_descriptor_from_filename(file_name, None).1
}

/// #271: whether one of the run's own rows holds this provider issue id for the same number. A real
/// annual carries its ANNUAL volume's issue ids, so a file with a run issue's id and number IS that
/// run issue, whatever its `<Format>` says. Rows are (metadataSource, metadataId, number, main_run),
/// main_run = neither an annual nor on a lane. Parity: mainRunHoldsIssueId.
pub(crate) fn main_run_holds_issue_id(embedded: Option<(&str, &str)>, number: &str, rows: &[(String, String, String, bool)]) -> bool {
    let Some((source, id)) = embedded.filter(|(_, id)| !id.is_empty()) else { return false };
    rows.iter().any(|(src, mid, num, main_run)| *main_run && src == source && mid == id && crate::metadata::is_same_issue(num, number))
}

/// #271 repair: whether read `a` (page, finished) is further along than read `b` — a finished read
/// beats any page, else the later page wins. A tie keeps `b`, the run row's own.
fn further_progress(a: (i64, bool), b: (i64, bool)) -> bool {
    match (a.1, b.1) {
        (true, false) => true,
        (false, true) => false,
        _ => a.0 > b.0,
    }
}

/// Per-issue narrative/credit columns from a file's own ComicInfo (discussion #177). Comma-separated
/// list tags become JSON array strings; absent/empty fields stay None — never a literal '[]' — so
/// the provider syncs' fill/never-clobber policies treat them as blanks to fill.
#[derive(Default)]
pub(crate) struct IssueFileMeta {
    name: Option<String>,
    description: Option<String>,
    release_date: Option<String>,
    genres: Option<String>,
    writers: Option<String>,
    artists: Option<String>,
    cover_artists: Option<String>,
    colorists: Option<String>,
    letterers: Option<String>,
    characters: Option<String>,
    teams: Option<String>,
    locations: Option<String>,
    story_arcs: Option<String>,
    // #199 Call-3 Beta A: the last three credit roles gained per-issue columns.
    inker: Option<String>,
    editor: Option<String>,
    translator: Option<String>,
    // #199 Call-3 Beta B: the genuinely-per-issue remainder of the ComicInfo schema.
    tags: Option<String>,
    main_character_or_team: Option<String>,
    alternate_series: Option<String>,
    alternate_number: Option<String>,
    alternate_count: Option<i32>,
    story_arc_number: Option<String>,
    gtin: Option<String>,
    notes: Option<String>,
    scan_information: Option<String>,
    review: Option<String>,
    black_and_white: Option<bool>,
    community_rating: Option<f64>,
}

/// Match state a scanned file's issue row carries (discussion #182, local-first ingest): an issue
/// whose OWN ComicInfo supplied both a provider id AND creative credits is enrichment-complete —
/// DEEP_SYNCED means opening it never costs a provider call (the view-time lazy fetch only fires
/// below DEEP_SYNCED). An id without credits stays MATCHED so lazy enrichment can still fill the
/// gap; no id at all is the caller's UNMATCHED path.
fn scanned_issue_match_state(fm: &IssueFileMeta) -> &'static str {
    if fm.writers.is_some() || fm.artists.is_some() { "DEEP_SYNCED" } else { "MATCHED" }
}

/// Backfill UPDATE promoting a library's MATCHED, file-backed issues that already carry a real
/// provider id AND creative credits (populated from ComicInfo at scan since beta.083, or by the
/// CV list-call credit sync) to DEEP_SYNCED — the state today's scan stamps directly
/// (scanned_issue_match_state). $1 = libraryId.
/// Fill-only UPDATE re-flowing series.json fields into an EXISTING Series row (scan 5F): each
/// column takes the file's value only when the column is blank (publisher's scan-default 'Other'
/// counts as blank); the trailing self-reference keeps a column untouched when the file has
/// nothing either. $1..$6 = description, status, booktype, its source (SERIES_JSON when there is
/// a booktype - book_type.rs), publisher, year; $7 = series id.
fn series_json_fill_blanks_sql() -> String {
    format!(
        r#"UPDATE "Series" SET
           description = COALESCE(NULLIF(description, ''), $1, description),
           status      = COALESCE(NULLIF(status, ''), $2, status),
           {book_type},
           publisher   = COALESCE(NULLIF(NULLIF(publisher, ''), 'Other'), $5, publisher),
           year        = COALESCE(NULLIF(year, 0), $6, year)
       WHERE id = $7"#,
        book_type = crate::book_type::set_clauses(crate::book_type::BLANK, 3, 4)
    )
}

/// #199 read-side (5H): the series-default values a single file's ComicInfo carries, converted to
/// the Series column shapes. Fill-blank only — see the 5H step.
#[derive(Default)]
struct ComicInfoSeriesDefaults {
    imprint: Option<String>,
    tags_json: Option<String>,
    format: Option<String>,
    /// bookType (Print/OneShot/TPB/GN) derived from `format` — see book_type_from_comicinfo_format.
    /// A distinct field from `format` itself: `format` always carries the file's own raw Format
    /// text unchanged (e.g. "Director's Cut" survives exactly as tagged, untouched by this).
    /// None both when the file carries no Format tag at all, and when it has one this doesn't
    /// recognize as a specific collected-edition word -- review of #233: defaulting the latter to
    /// Print bucketed real collected editions (Hardcover, Omnibus, Deluxe, ...) in with ordinary
    /// periodicals, so an unrecognized Format now stays unclassified rather than guessed.
    book_type: Option<&'static str>,
    language_iso: Option<String>,
    age_rating: Option<String>,
    community_rating: Option<f64>,
    black_and_white: Option<bool>,
    gtin: Option<String>,
    notes: Option<String>,
    scan_information: Option<String>,
    review: Option<String>,
    main_character_or_team: Option<String>,
    alternate_series: Option<String>,
    alternate_number: Option<String>,
    alternate_count: Option<i32>,
    story_arc_number: Option<String>,
    inker_json: Option<String>,
    editor_json: Option<String>,
    translator_json: Option<String>,
}

impl ComicInfoSeriesDefaults {
    fn has_any(&self) -> bool {
        self.imprint.is_some() || self.tags_json.is_some() || self.format.is_some() || self.book_type.is_some()
            || self.language_iso.is_some() || self.age_rating.is_some()
            || self.community_rating.is_some() || self.black_and_white.is_some()
            || self.gtin.is_some() || self.notes.is_some() || self.scan_information.is_some()
            || self.review.is_some() || self.main_character_or_team.is_some()
            || self.alternate_series.is_some() || self.alternate_number.is_some()
            || self.alternate_count.is_some() || self.story_arc_number.is_some()
            || self.inker_json.is_some() || self.editor_json.is_some() || self.translator_json.is_some()
    }
}

/// A file's own <Format> tag (e.g. from the original ComicRack/ComicTagger tagging) is ground
/// truth this library already relies on throughout. The Mylar-spec bookType column the admin UI's
/// book-type filter queries is a closed four-value enum (Print/OneShot/TPB/GN). Only Format words
/// that name one of those types map; anything else ("Limited Series", "Director's Cut", "Annual",
/// "Preview", "Black & White", …) leaves bookType unset, exactly like a file with no Format tag.
/// A guess here would be permanent -- every source only fills a blank -- and would block a real
/// classification (Metron's series_type) from ever landing. `format` itself is never touched by
/// this: it always keeps the file's raw tag text unchanged.
fn book_type_from_comicinfo_format(format: &str) -> Option<&'static str> {
    match format.trim().to_ascii_lowercase().as_str() {
        "one-shot" | "oneshot" | "one shot" => Some("OneShot"),
        // Review of #233: "any other real tag defaults to Print" bucketed real collected editions
        // (a hardcover, an omnibus, a deluxe edition) in with ordinary periodicals. Only map the
        // words that ARE a collected edition; a Format this doesn't recognize stays unset rather
        // than guessed, same as no tag at all.
        "tpb" | "tp" | "trade paper back" | "trade paperback" | "hc" | "hardcover" | "hard-cover" | "hard cover"
        | "hardback" | "omnibus" | "deluxe" | "deluxe edition" => Some("TPB"),
        "graphic novel" | "original graphic novel" | "gn" | "ogn" => Some("GN"),
        _ => None,
    }
}

fn comicinfo_series_defaults(info: &ScanComicInfo) -> ComicInfoSeriesDefaults {
    let text = |s: &Option<String>| s.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
    let list = |s: &Option<String>| -> Option<String> {
        let j = crate::watched_sync::split_to_json(s.as_deref());
        if j == "[]" { None } else { Some(j) }
    };
    // Per-file tagger fingerprints must not become the series-level note — Mylar/ComicTagger stamp
    // every file's <Notes> with scrape provenance, which is per-issue noise, not series curation.
    let notes = text(&info.notes).filter(|v| {
        let lower = v.to_lowercase();
        !(lower.contains("comictagger") || lower.contains("scraped") || lower.starts_with("issue id"))
    });
    ComicInfoSeriesDefaults {
        imprint: text(&info.imprint),
        tags_json: list(&info.tags),
        // #271: never an annual Format as the SERIES' format — the writer would stamp it on every
        // run file and each rescan would read the whole run back as annuals. Anything else stays raw.
        format: text(&info.format).filter(|f| find_annual_token(f).is_none()),
        book_type: text(&info.format).as_deref().and_then(book_type_from_comicinfo_format),
        language_iso: text(&info.language_iso),
        age_rating: text(&info.age_rating),
        community_rating: text(&info.community_rating)
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 5.0)),
        // Yes/No only; Unknown (or garbage) stays NULL so a false claim is never invented.
        black_and_white: text(&info.black_and_white).and_then(|v| match v.to_ascii_lowercase().as_str() {
            "yes" => Some(true),
            "no" => Some(false),
            _ => None,
        }),
        gtin: text(&info.gtin),
        notes,
        scan_information: text(&info.scan_information),
        review: text(&info.review),
        main_character_or_team: text(&info.main_character_or_team),
        alternate_series: text(&info.alternate_series),
        alternate_number: text(&info.alternate_number),
        alternate_count: text(&info.alternate_count).and_then(|v| v.parse::<i32>().ok()),
        story_arc_number: text(&info.story_arc_number),
        inker_json: list(&info.inker),
        editor_json: list(&info.editor),
        translator_json: list(&info.translator),
    }
}

/// #199 read-side (5H): series with at least one file-backed issue and ANY blank ComicInfo-default
/// column — candidates for the fill. $1 = libraryId. Most libraries match broadly (few files carry
/// every tag), so the fill reads ONE small archive entry per candidate series, bounded-parallel.
/// A Print nobody chose counts as blank for bookType (book_type.rs): a file's <Format> may replace it,
/// which is how a library classified before sources were recorded corrects itself on the next scan.
fn comicinfo_defaults_candidates_sql() -> String {
    format!(r#"SELECT s.id AS sid,
              (SELECT i."filePath" FROM "Issue" i
                WHERE i."seriesId" = s.id AND i."filePath" IS NOT NULL AND i."filePath" <> ''
                  AND i."attachedVolumeId" IS NULL AND i."isAnnual" = false
                ORDER BY i.number LIMIT 1) AS fp
       FROM "Series" s
       WHERE s."libraryId" = $1 AND (
             s.imprint IS NULL OR s.imprint = ''
          OR s.tags IS NULL OR s.tags = '' OR s.tags = '[]'
          OR s.format IS NULL OR s.format = ''
          OR {book_type}
          OR s."languageISO" IS NULL OR s."languageISO" = ''
          OR s."ageRating" IS NULL OR s."ageRating" = ''
          OR s."communityRating" IS NULL
          OR s."blackAndWhite" IS NULL
          OR s.gtin IS NULL OR s.gtin = ''
          OR s.notes IS NULL OR s.notes = ''
          OR s."scanInformation" IS NULL OR s."scanInformation" = ''
          OR s.review IS NULL OR s.review = ''
          OR s."mainCharacterOrTeam" IS NULL OR s."mainCharacterOrTeam" = ''
          OR s."alternateSeries" IS NULL OR s."alternateSeries" = ''
          OR s."alternateNumber" IS NULL OR s."alternateNumber" = ''
          OR s."alternateCount" IS NULL
          OR s."storyArcNumber" IS NULL OR s."storyArcNumber" = ''
          OR s.inker IS NULL OR s.inker = '' OR s.inker = '[]'
          OR s.editor IS NULL OR s.editor = '' OR s.editor = '[]'
          OR s.translator IS NULL OR s.translator = '' OR s.translator = '[]')"#,
        book_type = crate::book_type::EVIDENCE_MAY_REPLACE)
}

/// Fill-only UPDATE for the 5H defaults: each column takes the file's value only when blank, the
/// trailing self-reference keeps it untouched when the file offers nothing either (the 5F pattern).
/// bookType is the exception: the file's <Format> is evidence, which also replaces a Print nobody
/// chose ($19 value, $20 its source FILE - book_type.rs).
/// blackAndWhite is interpolated as a literal (true/false/NULL, engine-derived — never user text):
/// Postgres types the column boolean and the Any driver has no portable bool bind (see db.rs).
fn comicinfo_defaults_fill_sql(bw_literal: &str) -> String {
    format!(
        r#"UPDATE "Series" SET
           imprint = COALESCE(NULLIF(imprint, ''), $1, imprint),
           tags = COALESCE(NULLIF(NULLIF(tags, ''), '[]'), $2, tags),
           format = COALESCE(NULLIF(format, ''), $3, format),
           "languageISO" = COALESCE(NULLIF("languageISO", ''), $4, "languageISO"),
           "ageRating" = COALESCE(NULLIF("ageRating", ''), $5, "ageRating"),
           "communityRating" = COALESCE("communityRating", $6),
           gtin = COALESCE(NULLIF(gtin, ''), $7, gtin),
           notes = COALESCE(NULLIF(notes, ''), $8, notes),
           "scanInformation" = COALESCE(NULLIF("scanInformation", ''), $9, "scanInformation"),
           review = COALESCE(NULLIF(review, ''), $10, review),
           "mainCharacterOrTeam" = COALESCE(NULLIF("mainCharacterOrTeam", ''), $11, "mainCharacterOrTeam"),
           "alternateSeries" = COALESCE(NULLIF("alternateSeries", ''), $12, "alternateSeries"),
           "alternateNumber" = COALESCE(NULLIF("alternateNumber", ''), $13, "alternateNumber"),
           "alternateCount" = COALESCE("alternateCount", $14),
           "storyArcNumber" = COALESCE(NULLIF("storyArcNumber", ''), $15, "storyArcNumber"),
           inker = COALESCE(NULLIF(NULLIF(inker, ''), '[]'), $16, inker),
           editor = COALESCE(NULLIF(NULLIF(editor, ''), '[]'), $17, editor),
           translator = COALESCE(NULLIF(NULLIF(translator, ''), '[]'), $18, translator),
           {book_type},
           "blackAndWhite" = COALESCE("blackAndWhite", {bw})
       WHERE id = $21"#,
        book_type = crate::book_type::set_clauses(crate::book_type::EVIDENCE_MAY_REPLACE, 19, 20),
        bw = bw_literal
    )
}

fn restamp_credit_complete_sql() -> &'static str {
    r#"UPDATE "Issue" SET "matchState" = 'DEEP_SYNCED'
       WHERE "matchState" = 'MATCHED'
         AND "filePath" IS NOT NULL AND "filePath" <> ''
         AND "metadataId" IS NOT NULL AND "metadataId" <> '' AND "metadataId" NOT LIKE 'unmatched%'
         AND ((writers IS NOT NULL AND writers <> '' AND writers <> '[]')
              OR (artists IS NOT NULL AND artists <> '' AND artists <> '[]'))
         AND "seriesId" IN (SELECT id FROM "Series" WHERE "libraryId" = $1)"#
}

/// 5K (#203, the beta.010 regression — anacronismo 2026-09-10): deletes the TWIN rows the Node
/// series-page sync used to create — an unattached row sharing its file with a row that belongs to
/// an attached lane. A file has ONE row; the attached one carries the provider link the user made
/// by hand, so it is the one that stays. Library-scoped like every other scan pass; portable
/// correlated subquery (no DELETE … JOIN, which SQLite lacks).
fn attached_twin_heal_sql() -> &'static str {
    r#"DELETE FROM "Issue"
       WHERE "attachedVolumeId" IS NULL
         AND "filePath" IS NOT NULL AND "filePath" <> ''
         AND "seriesId" IN (SELECT id FROM "Series" WHERE "libraryId" = $1)
         AND EXISTS (SELECT 1 FROM "Issue" o
                     WHERE o."seriesId" = "Issue"."seriesId"
                       AND o."attachedVolumeId" IS NOT NULL
                       AND o."filePath" = "Issue"."filePath")"#
}

/// 5L (#271, anacronismo 2026-11-06): the split pairs of a library. An unattached ANNUAL row with a
/// file and a real provider id beside the run's own row (unattached, not annual) that holds the SAME
/// provider id but no file: the file is that run issue's — a real annual carries its annual volume's
/// ids, never one of the run's. The numbers are compared in Rust (is_same_issue). $1 = libraryId.
fn main_run_split_pairs_sql() -> &'static str {
    r#"SELECT a.id AS annual_id, m.id AS run_id, a.number AS annual_number, m.number AS run_number
       FROM "Issue" a
       JOIN "Issue" m ON m."seriesId" = a."seriesId" AND m."metadataSource" = a."metadataSource"
                     AND m."metadataId" = a."metadataId" AND m.id <> a.id
       WHERE a."isAnnual" = true AND a."attachedVolumeId" IS NULL
         AND a."filePath" IS NOT NULL AND a."filePath" <> ''
         AND a."metadataId" IS NOT NULL AND a."metadataId" <> '' AND a."metadataId" NOT LIKE 'unmatched%'
         AND m."isAnnual" = false AND m."attachedVolumeId" IS NULL
         AND (m."filePath" IS NULL OR m."filePath" = '')
         AND a."seriesId" IN (SELECT id FROM "Series" WHERE "libraryId" = $1)
       ORDER BY a."seriesId", a.id"#
}

/// 5L, beta.030: the placeholder twins of a library. A rescan that lost the run's id gives the twin
/// a placeholder id (`unmatched_<uuid>`, unique per row), so the id can't pair it. These are only the
/// candidates - the twin unattached, annual, with a file and a placeholder id; the run's row
/// unattached, not annual, without a file, with a real id and an arrival stamp (it HAD a file: the
/// ghost pass deletes placeholder rows outright, and only a real-id row that lost its file stays,
/// keeping its fileAddedAt and pageCount). placeholder_split_pairs judges them. $1 = libraryId.
fn placeholder_split_candidates_sql() -> &'static str {
    r#"SELECT a.id AS annual_id, m.id AS run_id, a.number AS annual_number, m.number AS run_number,
              a."filePath" AS file, a."pageCount" AS annual_pages, m."pageCount" AS run_pages,
              a.name AS annual_name, m.name AS run_name
       FROM "Issue" a
       JOIN "Issue" m ON m."seriesId" = a."seriesId" AND m.id <> a.id
       WHERE a."isAnnual" = true AND a."attachedVolumeId" IS NULL
         AND a."filePath" IS NOT NULL AND a."filePath" <> ''
         AND (a."metadataId" IS NULL OR a."metadataId" = '' OR a."metadataId" LIKE 'unmatched%')
         AND m."isAnnual" = false AND m."attachedVolumeId" IS NULL
         AND (m."filePath" IS NULL OR m."filePath" = '')
         AND m."metadataId" IS NOT NULL AND m."metadataId" <> '' AND m."metadataId" NOT LIKE 'unmatched%'
         AND m."fileAddedAt" IS NOT NULL
         AND a."seriesId" IN (SELECT id FROM "Series" WHERE "libraryId" = $1)
       ORDER BY a."seriesId", a.id"#
}

/// beta.030: what ties a placeholder twin to the run row that lost its file, beyond the number: the
/// same page count (both counted) or the same name - values a row keeps when its file goes.
fn placeholder_evidence(annual_pages: i64, run_pages: i64, annual_name: Option<&str>, run_name: Option<&str>) -> bool {
    let norm = |s: Option<&str>| s.map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let same_pages = annual_pages > 0 && annual_pages == run_pages;
    let same_name = norm(annual_name).is_some() && norm(annual_name) == norm(run_name);
    same_pages || same_name
}

/// One split pair to repair: (annual twin, run row, how they were tied - for the log).
type SplitPair = (String, String, &'static str);

/// 5L (#271): the pairs tied by the run issue's own provider id.
async fn id_split_pairs(db: &Db, library_id: &str) -> Vec<SplitPair> {
    let rows = match sqlx::query(main_run_split_pairs_sql()).bind(library_id).fetch_all(&db.pool).await {
        Ok(rows) => rows,
        Err(e) => {
            log::warn!("[Scan] #271 split check failed: {:?}", e);
            return Vec::new();
        }
    };
    rows.iter()
        // Same id, different number: the #194 mistag, which proves nothing about which row is right.
        .filter(|r| crate::metadata::is_same_issue(&r.get::<String, _>("annual_number"), &r.get::<String, _>("run_number")))
        .map(|r| (r.get::<String, _>("annual_id"), r.get::<String, _>("run_id"), "which carried the run issue's own id"))
        .collect()
}

/// 5L, beta.030: the placeholder pairs, on a strict key. The same number and the same page count or
/// name (placeholder_evidence); one to one - a twin that could be either of two run rows, or a run row
/// two twins could fill, proves nothing; and the twin's file says Annual in its <Format> alone (no
/// "Annual" in its name or its <Number>): that is the stamp an annual row's embed leaves, while a real
/// annual's name or number says so.
async fn placeholder_split_pairs(db: &Db, library_id: &str) -> Vec<SplitPair> {
    let rows = match sqlx::query(placeholder_split_candidates_sql()).bind(library_id).fetch_all(&db.pool).await {
        Ok(rows) => rows,
        Err(e) => {
            log::warn!("[Scan] #271 placeholder split check failed: {:?}", e);
            return Vec::new();
        }
    };
    let text = |r: &sqlx::any::AnyRow, col: &str| r.try_get::<Option<String>, _>(col).ok().flatten();
    let candidates: Vec<(String, String, String)> = rows
        .iter()
        .filter(|r| {
            crate::metadata::is_same_issue(&text(r, "annual_number").unwrap_or_default(), &text(r, "run_number").unwrap_or_default())
                && placeholder_evidence(
                    r.try_get::<i64, _>("annual_pages").unwrap_or(0),
                    r.try_get::<i64, _>("run_pages").unwrap_or(0),
                    text(r, "annual_name").as_deref(),
                    text(r, "run_name").as_deref(),
                )
        })
        .map(|r| (r.get::<String, _>("annual_id"), r.get::<String, _>("run_id"), text(r, "file").unwrap_or_default()))
        .collect();
    let mut per_annual: HashMap<&str, usize> = HashMap::new();
    let mut per_run: HashMap<&str, usize> = HashMap::new();
    for (annual, run, _) in &candidates {
        *per_annual.entry(annual.as_str()).or_default() += 1;
        *per_run.entry(run.as_str()).or_default() += 1;
    }
    let mut pairs = Vec::new();
    for (annual, run, file) in &candidates {
        if per_annual[annual.as_str()] != 1 || per_run[run.as_str()] != 1 {
            continue;
        }
        let fp = file.clone();
        let format_only = tokio::task::spawn_blocking(move || {
            let path = Path::new(&fp);
            let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            parse_comic_info(path).is_some_and(|info| annual_by_format_only(info.format.as_deref(), info.number.as_deref(), &name))
        })
        .await
        .unwrap_or(false);
        if format_only {
            pairs.push((annual.clone(), run.clone(), "a placeholder twin tied to it one to one by number, page count or name and an Annual <Format> alone"));
        }
    }
    pairs
}

/// 5L (#271): gives each split pair's file back to the run's row and drops the annual twin, one
/// transaction per pair. The RUN row survives: it existed before the split, so it holds the reading
/// history, reading-list entries and request ties of the issue (the twin was created new around the
/// file). What the twin gathered since moves over where it doesn't clash. Pairs come tied by the run
/// issue's own id, then (beta.030) placeholder twins on a strict key. Returns the run rows repaired.
pub(crate) async fn repair_main_run_splits(db: &Db, library_id: &str) -> Vec<String> {
    let mut pairs = id_split_pairs(db, library_id).await;
    pairs.extend(placeholder_split_pairs(db, library_id).await);
    let mut used: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut repaired = Vec::new();
    for (annual_id, run_id, how) in pairs {
        if used.contains(&annual_id) || used.contains(&run_id) {
            continue;
        }
        let Some(mut tx) = begin_write_tx(db, "#271 split repair").await else { continue };
        if let Err(e) = hand_split_file_back(db, &mut tx, &annual_id, &run_id).await {
            log::warn!("[Scan] #271: could not give the file of annual row {} back to run row {}: {:?}", annual_id, run_id, e);
            continue; // the dropped transaction rolls back
        }
        match tx.commit().await {
            Ok(_) => {
                log::info!("[Scan] #271: run row {} took back its file from annual row {}, {}.", run_id, annual_id, how);
                used.insert(annual_id);
                used.insert(run_id.clone());
                repaired.push(run_id);
            }
            Err(e) => log::warn!("[Scan] #271 split repair: commit failed for run row {}: {:?}", run_id, e),
        }
    }
    repaired
}

/// beta.030 (#271 leftover): a file the repair gave back still says <Format>Annual</Format> (and
/// carries the twin's ids) until its next embed, and a rename before that could split it again. With
/// "Write metadata to ComicInfo.xml" on, the run rows' files are rewritten now; with it off they are
/// left as they are, as every automatic write is.
async fn reembed_repaired(db: &Db, run_ids: Vec<String>) {
    let n = run_ids.len();
    if n == 0 {
        return;
    }
    match crate::metadata_writer::embed_issues_when_writing(db, run_ids).await {
        None => log::info!("[Scan] #271: ComicInfo.xml writing is off, so the {} repaired file(s) keep their old ComicInfo.xml (it still says Annual) until it is written.", n),
        Some(Ok((ok, fail))) => log::info!("[Scan] #271: rewrote the ComicInfo.xml of {} of {} repaired file(s) as the run's ({} failed).", ok, n, fail),
        Some(Err(e)) => log::warn!("[Scan] #271: the repaired files' ComicInfo.xml couldn't be rewritten: {:?}", e),
    }
}

/// One 5L pair inside its transaction: $1 = the annual twin, $2 = the run's row.
async fn hand_split_file_back(db: &Db, tx: &mut sqlx::Transaction<'static, sqlx::Any>, annual: &str, run: &str) -> Result<(), sqlx::Error> {
    let now = db.now_expr();
    // The run's row takes the file. Its own arrival stamp stands: the run had the file first.
    sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"UPDATE "Issue" SET
               "filePath" = (SELECT a."filePath" FROM "Issue" a WHERE a.id = $1),
               status = 'DOWNLOADED',
               "pageCount" = CASE WHEN (SELECT a."pageCount" FROM "Issue" a WHERE a.id = $1) > 0
                                  THEN (SELECT a."pageCount" FROM "Issue" a WHERE a.id = $1) ELSE "pageCount" END,
               "fileAddedAt" = COALESCE("fileAddedAt", (SELECT a."fileAddedAt" FROM "Issue" a WHERE a.id = $1)),
               "updatedAt" = {now}
           WHERE id = $2"#
    )))
    .bind(annual).bind(run).execute(&mut **tx).await?;

    // Reading progress: per user, the further read stays on the run's row (unique per user + issue).
    let progress = |issue: &str| {
        sqlx::query(r#"SELECT id, "userId", "currentPage", CAST("isCompleted" AS INTEGER) AS done FROM "ReadProgress" WHERE "issueId" = $1"#)
            .bind(issue.to_string())
    };
    let run_reads: std::collections::HashMap<String, (String, i64, bool)> = progress(run).fetch_all(&mut **tx).await?
        .iter()
        .map(|r| (r.get::<String, _>("userId"), (r.get::<String, _>("id"), r.get::<i64, _>("currentPage"), r.get::<i64, _>("done") != 0)))
        .collect();
    for r in progress(annual).fetch_all(&mut **tx).await? {
        let (id, user) = (r.get::<String, _>("id"), r.get::<String, _>("userId"));
        let read = (r.get::<i64, _>("currentPage"), r.get::<i64, _>("done") != 0);
        match run_reads.get(&user) {
            None => {
                sqlx::query(r#"UPDATE "ReadProgress" SET "issueId" = $1 WHERE id = $2"#).bind(run).bind(&id).execute(&mut **tx).await?;
            }
            Some((run_read_id, page, done)) => {
                if further_progress(read, (*page, *done)) {
                    sqlx::query(sqlx::AssertSqlSafe(format!(
                        r#"UPDATE "ReadProgress" SET
                               "currentPage" = (SELECT a."currentPage" FROM "ReadProgress" a WHERE a.id = $1),
                               "totalPages" = (SELECT a."totalPages" FROM "ReadProgress" a WHERE a.id = $1),
                               "isCompleted" = {done}, "updatedAt" = {now}
                           WHERE id = $2"#,
                        done = if read.1 { "true" } else { "false" }
                    )))
                    .bind(&id).bind(run_read_id).execute(&mut **tx).await?;
                }
                sqlx::query(r#"DELETE FROM "ReadProgress" WHERE id = $1"#).bind(&id).execute(&mut **tx).await?;
            }
        }
    }

    // A day's pages read add up; the rest moves where the run's row has no entry of its own.
    sqlx::query(
        r#"UPDATE "DailyIssueRead" SET "pagesRead" = "pagesRead" + COALESCE((SELECT a."pagesRead" FROM "DailyIssueRead" a
               WHERE a."issueId" = $1 AND a."userId" = "DailyIssueRead"."userId" AND a.date = "DailyIssueRead".date), 0)
           WHERE "issueId" = $2"#,
    )
    .bind(annual).bind(run).execute(&mut **tx).await?;
    // Bookmarks, daily reads, the file's KOReader ids (they name the FILE) and reading-list entries
    // move unless the run's row already has the same one; what's left on the twin goes with it.
    for (table, same) in [
        ("Bookmark", r#"o."userId" = "Bookmark"."userId" AND o."pageIndex" = "Bookmark"."pageIndex""#),
        ("DailyIssueRead", r#"o."userId" = "DailyIssueRead"."userId" AND o.date = "DailyIssueRead".date"#),
        ("KoreaderDocument", r#"o.digest = "KoreaderDocument".digest"#),
        ("ReadingListItem", r#"o."listId" = "ReadingListItem"."listId""#),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            r#"UPDATE "{table}" SET "issueId" = $2 WHERE "issueId" = $1
                 AND NOT EXISTS (SELECT 1 FROM "{table}" o WHERE o."issueId" = $2 AND {same})"#
        )))
        .bind(annual).bind(run).execute(&mut **tx).await?;
        sqlx::query(sqlx::AssertSqlSafe(format!(r#"DELETE FROM "{table}" WHERE "issueId" = $1"#))).bind(annual).execute(&mut **tx).await?;
    }
    sqlx::query(r#"DELETE FROM "Issue" WHERE id = $1"#).bind(annual).execute(&mut **tx).await?;
    Ok(())
}

fn issue_file_meta(info: Option<&ScanComicInfo>) -> IssueFileMeta {
    let Some(i) = info else { return IssueFileMeta::default() };
    let text = |s: &Option<String>| s.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
    let list = |s: &Option<String>| -> Option<String> {
        let j = crate::watched_sync::split_to_json(s.as_deref());
        if j == "[]" { None } else { Some(j) }
    };
    // #199 Call-3 Beta A: Penciller and Inker are separate buckets now that Issue has an inker
    // column (parity with parseComicVineCredits' split) — the old Penciller+Inker merge would
    // double-credit inkers on the next embed.
    IssueFileMeta {
        name: text(&i.title),
        description: text(&i.summary),
        release_date: compose_release_date(
            i.year.as_deref().and_then(parse_i32),
            i.month.as_deref().and_then(parse_i32),
            i.day.as_deref().and_then(parse_i32),
        ),
        genres: list(&i.genre),
        writers: list(&i.writer),
        artists: list(&i.penciller),
        cover_artists: list(&i.cover_artist),
        colorists: list(&i.colorist),
        letterers: list(&i.letterer),
        characters: list(&i.characters),
        teams: list(&i.teams),
        locations: list(&i.locations),
        story_arcs: list(&i.story_arc),
        inker: list(&i.inker),
        editor: list(&i.editor),
        translator: list(&i.translator),
        // Beta B: same conversion rules as the 5H series fill (comicinfo_series_defaults) — with
        // one deliberate difference: per-issue <Notes> keeps tagger fingerprints. On the SERIES
        // they're per-file noise; on the ISSUE they're that file's own provenance, and keeping
        // them means an embed re-emits what the file said instead of clobbering foreign taggers.
        tags: list(&i.tags),
        main_character_or_team: text(&i.main_character_or_team),
        alternate_series: text(&i.alternate_series),
        alternate_number: text(&i.alternate_number),
        alternate_count: text(&i.alternate_count).and_then(|v| v.parse::<i32>().ok()),
        story_arc_number: text(&i.story_arc_number),
        gtin: text(&i.gtin),
        notes: text(&i.notes),
        scan_information: text(&i.scan_information),
        review: text(&i.review),
        black_and_white: text(&i.black_and_white).and_then(|v| match v.to_ascii_lowercase().as_str() {
            "yes" => Some(true),
            "no" => Some(false),
            _ => None,
        }),
        community_rating: text(&i.community_rating)
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 5.0)),
    }
}

/// The archive that speaks for a folder outside a full scan — the cover backfill's page and the
/// unmatched sweep's identity evidence: the lowest natural-sorted archive that isn't an annual, by
/// the same signals as `identity_info`. #237: the lowest file alone can be an annual — ComicVine
/// names annual volumes without "The", so "Amazing Spider-Man Annual 001" sorts before "The Amazing
/// Spider-Man 001" — and the series wore the annual's cover; an attached annual's ComicInfo names
/// the ANNUAL volume, so the sweep could have matched the folder to it. A name that says "Annual" is
/// skipped without opening the file; the rest are checked against their ComicInfo ('96-style
/// one-offs). An all-annual folder falls back to its first file.
fn folder_run_witness(folder: &Path) -> Option<(std::path::PathBuf, Option<ScanComicInfo>)> {
    let files = crate::converter::comic_files_sorted(folder);
    for path in &files {
        let file_name = path.file_name().unwrap_or_default().to_string_lossy().to_string();
        if annual_flag_for_signals(None, None, &file_name) {
            continue;
        }
        let info = parse_comic_info(path);
        let format = info.as_ref().and_then(|i| i.format.as_deref());
        let number = info.as_ref().and_then(|i| i.number.as_deref());
        if !annual_flag_for_signals(format, number, &file_name) {
            return Some((path.clone(), info));
        }
    }
    let first = files.into_iter().next()?;
    let info = parse_comic_info(&first);
    Some((first, info))
}

/// 5C's per-folder work: the folder's existing cover, else the first page of the archive that
/// speaks for it, as the cover route URL the Series row stores.
fn backfill_folder_cover(folder: &Path) -> Option<String> {
    let (witness, _) = folder_run_witness(folder)?;
    let cover = crate::converter::ensure_folder_cover(folder, &witness)?;
    Some(format!("/api/library/cover?path={}", urlencoding::encode(&cover.to_string_lossy())))
}

/// Folder-level identity evidence for the unmatched-retry sweep (matcher.rs): the folder's first
/// main-run file's ComicInfo (`folder_run_witness`, never an annual's) + the folder's series.json
/// — the same precedence the scanner uses — with the
/// live issue-id→volume resolution gated behind `allow_api` (budget-aware callers). Returns
/// (metadataSource, metadataId, cv_id, metron_id) when the files identify the series.
pub(crate) async fn folder_match_evidence(
    db: &Db,
    client: &reqwest::Client,
    folder: &Path,
    allow_api: bool,
) -> Option<(String, String, Option<i32>, Option<i32>)> {
    let f = folder.to_path_buf();
    let (info, sj) = tokio::task::spawn_blocking(move || {
        let info = folder_run_witness(&f).and_then(|(_, info)| info);
        let sj = read_series_json(&f);
        (info, sj)
    })
    .await
    .ok()?;

    let mut derived = info.as_ref().map(derive_meta);
    if let Some(sj_id) = sj.as_ref().and_then(|j| j.comicid) {
        match derived.as_mut() {
            Some(d) => {
                if d.cv_id.is_none() && d.metron_id.is_none() {
                    d.cv_id = Some(sj_id as i32);
                    d.recompute_resolved();
                }
            }
            None => {
                derived = Some(DerivedMeta {
                    cv_id: Some(sj_id as i32),
                    metron_id: None,
                    cv_issue_id: None,
                    metron_issue_id: None,
                    metadata_id: Some(sj_id.to_string()),
                    metadata_issue_id: None,
                    metadata_source: "COMICVINE".to_string(),
                    is_manga: false,
                    parsed_year: sj.as_ref().and_then(|j| j.year),
                });
            }
        }
    }
    if allow_api {
        if let Some(d) = derived.as_mut() {
            if d.metadata_id.is_none() {
                let name = info.as_ref().and_then(|i| i.series.as_deref()).map(str::trim).filter(|s| !s.is_empty())
                    .or_else(|| sj.as_ref().and_then(|j| j.name.as_deref()));
                resolve_dynamic_ids(db, client, d, name).await;
            }
        }
    }
    derived.and_then(|d| d.metadata_id.clone().map(|id| (d.metadata_source.clone(), id, d.cv_id, d.metron_id)))
}

fn derive_meta(info: &ScanComicInfo) -> DerivedMeta {
    let mut cv_id = info.comic_vine_volume_id.as_deref().and_then(parse_i32);
    let mut cv_issue_id = info.comic_vine_issue_id.as_deref().and_then(parse_i32);
    let mut metron_id = info.metron_id.as_deref().and_then(parse_i32);
    let mut metron_issue_id = info.metron_issue_id.as_deref().and_then(parse_i32);

    if let Some(web) = &info.web {
        if cv_id.is_none() {
            cv_id = capture_i32(web_re_cv_vol(), web);
        }
        if cv_issue_id.is_none() {
            cv_issue_id = capture_i32(web_re_cv_issue(), web);
        }
        if metron_id.is_none() {
            metron_id = capture_i32(web_re_metron_series(), web);
        }
        if metron_issue_id.is_none() {
            metron_issue_id = capture_i32(web_re_metron_issue(), web);
        }
    }

    // Notes fallback (discussion #177): older ComicTagger/Mylar files carry the provider issue id
    // only inside <Notes> ("[Issue ID 123456]" / "[CVDB987]") — no Web URL, no dedicated tags.
    if cv_issue_id.is_none() && metron_issue_id.is_none() {
        if let Some(notes) = &info.notes {
            let (cv_n, metron_n) = notes_issue_ids(notes);
            cv_issue_id = cv_n;
            metron_issue_id = metron_n;
        }
    }

    let metadata_source = if metron_id.is_some() || metron_issue_id.is_some() {
        "METRON"
    } else if cv_id.is_some() || cv_issue_id.is_some() {
        "COMICVINE"
    } else {
        "LOCAL"
    }
    .to_string();

    let metadata_id = metron_id.or(cv_id).map(|v| v.to_string());
    let metadata_issue_id = metron_issue_id.or(cv_issue_id).map(|v| v.to_string());
    let is_manga = matches!(info.manga.as_deref(), Some("Yes") | Some("YesAndRightToLeft"));

    // ComicInfo <Volume> usually holds the start year; fall back to <Year> (parity with parseComicInfo).
    let parsed_year = info
        .volume
        .as_deref()
        .and_then(parse_i32)
        .filter(|y| *y != 0)
        .or_else(|| info.year.as_deref().and_then(parse_i32).filter(|y| *y != 0));

    DerivedMeta { cv_id, metron_id, cv_issue_id, metron_issue_id, metadata_id, metadata_issue_id, metadata_source, is_manga, parsed_year }
}

/// Offline evidence for a single orphan. As in the scanner, embedded volume ids take
/// precedence over the folder sidecar. Issue ids alone do not identify a volume.
pub(crate) fn orphan_evidence(file: &Path) -> OrphanEvidence {
    let info = parse_comic_info(file);
    let mut volumes = Vec::new();
    if let Some(meta) = info.as_ref().map(derive_meta) {
        volumes.extend(meta.cv_id.filter(|id| *id > 0).map(|id| ("COMICVINE", id.to_string())));
        volumes.extend(meta.metron_id.filter(|id| *id > 0).map(|id| ("METRON", id.to_string())));
    }
    if volumes.is_empty() {
        volumes.extend(file.parent().and_then(read_series_json).and_then(|sj| sj.comicid)
            .map(|id| ("COMICVINE", id.to_string())));
    }
    OrphanEvidence { volumes, info, file_name: file.file_name().unwrap_or_default().to_string_lossy().to_string() }
}

pub(crate) struct OrphanEvidence {
    /// The volumes the file names, each with its provider.
    pub(crate) volumes: Vec<(&'static str, String)>,
    info: Option<ScanComicInfo>,
    file_name: String,
}

impl OrphanEvidence {
    /// The file's number in the series that owns it, and whether it is an annual: read as a scan reads that
    /// series' files, with its name and its manga flag (beta.071 - a title's own digits were taken for the
    /// number, and a manga volume for its first chapter). None: the file names no number.
    pub(crate) fn number(&self, owner: &str, manga: bool) -> (Option<String>, bool) {
        let tagged = self.info.as_ref().and_then(|i| i.series.as_deref());
        let hint = [Some(owner), tagged].into_iter().flatten().find(|name| strip_series_prefix(&self.file_name, name).is_some());
        stated_descriptor_for_file(self.info.as_ref(), &self.file_name, hint, manga)
    }
}

/// Offline sanity for embedded issue ids (issue #194 (c2)): within one folder, the same provider
/// issue id claimed by files with DIFFERENT issue numbers is provably wrong for at least one of
/// them (an earlier Omnibus bug wrote crossed ids into ComicInfo.xml — a poisoned file must not
/// take a fresh library hostage). An id's TRUE number can't be verified without an API call (the
/// zero-API scan invariant), but this collision is detectable for free. Conflicted ids are ignored
/// at import (rows land as unmatched_*) and the first sync's number-anchored pairing links them
/// correctly by number.
pub(crate) fn folder_conflicted_issue_ids(
    id_nums: &[(Option<String>, String)],
) -> std::collections::HashSet<String> {
    let mut first_num: std::collections::HashMap<&str, &str> = std::collections::HashMap::new();
    let mut conflicted: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (id, num) in id_nums {
        let Some(id) = id.as_deref() else { continue };
        match first_num.get(id) {
            Some(seen) if !crate::metadata::is_same_issue(seen, num) => { conflicted.insert(id.to_string()); }
            Some(_) => {}
            None => { first_num.insert(id, num); }
        }
    }
    conflicted
}

// ============================================================================
// Dynamic issue→volume/series ID resolution (parity with parseComicInfo step 3)
//
// Many tagged files carry ONLY an issue id (ComicVineIssueId, or a /4000- Web URL). Node resolves
// the owning volume id live — CV `issue/4000-{id}?field_list=volume`, or a Metron series-name
// search — so the series lands MATCHED instead of UNMATCHED. A 24h in-memory cache (keyed by
// provider + series + year, same as Node's volumeResolutionCache) prevents API hammering during
// mass scans.
// ============================================================================

fn resolution_cache() -> &'static tokio::sync::Mutex<HashMap<String, (i32, std::time::Instant)>> {
    static CACHE: OnceLock<tokio::sync::Mutex<HashMap<String, (i32, std::time::Instant)>>> = OnceLock::new();
    CACHE.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

const RESOLUTION_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

async fn resolution_cache_get(key: &str) -> Option<i32> {
    let cache = resolution_cache().lock().await;
    cache.get(key).filter(|(_, at)| at.elapsed() < RESOLUTION_CACHE_TTL).map(|(v, _)| *v)
}

async fn resolution_cache_set(key: String, value: i32) {
    resolution_cache().lock().await.insert(key, (value, std::time::Instant::now()));
}

/// Provider API bases, overridable for tests (a mock server) — production always uses the defaults.
fn cv_base_url() -> String {
    std::env::var("OMNIBUS_CV_BASE_URL").unwrap_or_else(|_| "https://comicvine.gamespot.com".to_string())
}
pub(crate) fn metron_base_url() -> String {
    std::env::var("OMNIBUS_METRON_BASE_URL").unwrap_or_else(|_| "https://metron.cloud".to_string())
}

/// Metron series-search result selection (parity with parseComicInfo): exact name match with a
/// ≤1-year variance when both years are known → first plain name match → first result.
fn pick_metron_series(results: &[serde_json::Value], series_name: &str, parsed_year: Option<i32>) -> Option<i32> {
    let name_of = |s: &serde_json::Value| -> Option<String> {
        s.get("name").or_else(|| s.get("series")).and_then(|v| v.as_str()).map(|v| v.to_lowercase())
    };
    let target = series_name.to_lowercase();
    let exact = results.iter().find(|s| {
        let name_match = name_of(s).as_deref() == Some(target.as_str());
        let year_began = s.get("year_began").and_then(|y| y.as_i64().or_else(|| y.as_str().and_then(|v| v.parse().ok())));
        match (parsed_year, year_began) {
            (Some(py), Some(yb)) => name_match && (yb as i32 - py).abs() <= 1,
            _ => name_match,
        }
    });
    let fallback = results.iter().find(|s| name_of(s).as_deref() == Some(target.as_str()));
    let chosen = exact.or(fallback).or_else(|| results.first())?;
    chosen
        .get("id")
        .and_then(|v| v.as_i64().map(|i| i as i32).or_else(|| v.as_str().and_then(|s| s.parse().ok())))
}

/// Fill in a missing volume/series id when the file only carries an issue id, then recompute the
/// resolved source + metadata id. Best-effort: any API/credential failure leaves the meta as-is
/// (the series stays UNMATCHED, exactly like Node's catch branches).
async fn resolve_dynamic_ids(db: &Db, client: &reqwest::Client, d: &mut DerivedMeta, series_name: Option<&str>) {
    let cache_tail = format!(
        "{}_{}",
        series_name.unwrap_or(""),
        d.parsed_year.map(|y| y.to_string()).unwrap_or_else(|| "unknown".to_string())
    );

    if d.cv_id.is_none() && d.cv_issue_id.is_some() {
        let cv_key = format!("CV:{}", cache_tail);
        if series_name.is_some() {
            if let Some(cached) = resolution_cache_get(&cv_key).await {
                d.cv_id = Some(cached);
                d.recompute_resolved();
                return;
            }
        }
        let api_key: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'cv_api_key'"#)
            .fetch_optional(&db.pool).await.ok().flatten();
        let api_key = crate::secret_crypto::decrypt_setting(&db.pool, api_key).await;
        if let Some(api_key) = api_key.filter(|k| !k.is_empty()) {
            let issue_id = d.cv_issue_id.unwrap();
            let url = format!("{}/api/issue/4000-{}/", cv_base_url(), issue_id);
            let resp = client
                .get(&url)
                .query(&[("api_key", api_key.as_str()), ("format", "json"), ("field_list", "volume")])
                .header("User-Agent", "Omnibus/1.0")
                .timeout(std::time::Duration::from_secs(15))
                .send()
                .await;
            match resp {
                Ok(r) if r.status().is_success() => {
                    if let Ok(body) = r.json::<serde_json::Value>().await {
                        let vol_id = body.pointer("/results/volume/id").and_then(|v| v.as_i64()).map(|v| v as i32);
                        if let Some(vol_id) = vol_id {
                            log::info!("[Scanner] Resolved CV Volume ID {} from Issue ID {}.", vol_id, issue_id);
                            d.cv_id = Some(vol_id);
                            if series_name.is_some() {
                                resolution_cache_set(cv_key, vol_id).await;
                            }
                        }
                    }
                }
                _ => log::warn!("[Scanner] Failed to resolve Volume ID from Issue ID: {}", issue_id),
            }
        }
    } else if d.metron_id.is_none() && d.metron_issue_id.is_some() && series_name.is_some() {
        let series_name = series_name.unwrap();
        let metron_key = format!("METRON:{}", cache_tail);
        if let Some(cached) = resolution_cache_get(&metron_key).await {
            d.metron_id = Some(cached);
            d.recompute_resolved();
            return;
        }
        if let Some(auth) = crate::metadata::metron_auth(&db.pool).await {
            let url = format!("{}/api/series/?name={}", metron_base_url(), urlencoding::encode(series_name));
            // Through the shared Metron client: paced from Metron's rate-limit headers, 429s honoured,
            // counted in the usage panel, cached.
            match crate::metron_client::metron_get(db, client, &auth, crate::metron_client::MetronRequest::new(&url)).await {
                Ok((200, body)) => {
                    let results = body.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                    if let Some(id) = pick_metron_series(&results, series_name, d.parsed_year) {
                        log::info!("[Scanner] Resolved Metron Series ID {} from Series Name search (Year Checked: {}).", id, d.parsed_year.map(|y| y.to_string()).unwrap_or_else(|| "None".to_string()));
                        d.metron_id = Some(id);
                        resolution_cache_set(metron_key, id).await;
                    }
                }
                _ => log::warn!("[Scanner] Failed to dynamically resolve Metron Series ID for: {}", series_name),
            }
        }
    }

    d.recompute_resolved();
}

// ============================================================================
// Issue number extraction (parity with library-scanner.ts extractIssueNumber)
// ============================================================================

/// Strips leading zeros while keeping at least one digit — equivalent to JS `replace(/^0+(?=\d)/, '')`.
fn strip_leading_zeros(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i] == b'0' {
        i += 1;
    }
    if i == 0 {
        s.to_string()
    } else if i < bytes.len() && bytes[i].is_ascii_digit() {
        s[i..].to_string()
    } else {
        // Next char is '.' or end → keep a single leading zero (e.g. "0" -> "0", "00.5" -> "0.5").
        format!("0{}", &s[i..])
    }
}

// Parity with Node src/lib/utils/issue-parser.ts extractIssueNumber (negative-number aware).
// The Node regexes use lookbehind/lookahead, which the `regex` crate doesn't support; those
// boundary conditions are emulated with manual byte checks at the match positions.
/// Consumes `series` as a case/punctuation-insensitive PREFIX of `file_name`, returning the
/// remainder — or None when the series name isn't a clean prefix (including when a token would be
/// glued into a longer word: series "No" must never half-consume "Nova"). Tokens are the series
/// name's ASCII-alphanumeric runs, so "Kaiju No. 8" matches "Kaiju No.8", "kaiju_no_8", etc.
/// Non-ASCII series names yield no tokens and never strip — a safe no-op.
/// Token-prefix match: `Some(rest)` when `file_name` starts with every token of `series` (case and
/// separators ignored, glue-guarded so "Batman" never matches "Batmanx"). Shared with the attached
/// lane's name-anchored claim (attached_volumes.rs) — the same rule decides what a filename names.
pub(crate) fn strip_series_prefix(file_name: &str, series: &str) -> Option<String> {
    let tokens: Vec<String> = series
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect();
    if tokens.is_empty() {
        return None;
    }
    let fb = file_name.as_bytes();
    let mut i = 0usize;
    for tok in &tokens {
        while i < fb.len() && !fb[i].is_ascii_alphanumeric() {
            i += 1;
        }
        if i + tok.len() > fb.len() || !fb[i..i + tok.len()].eq_ignore_ascii_case(tok.as_bytes()) {
            return None;
        }
        i += tok.len();
        if i < fb.len() && fb[i].is_ascii_alphanumeric() {
            return None; // glue guard
        }
    }
    Some(file_name[i..].to_string())
}

/// Test-facing shim: the historical number-only contract, delegating to the descriptor (#203).
#[cfg(test)]
fn issue_number_from_filename(file_name: &str, series_hint: Option<&str>) -> String {
    issue_descriptor_from_filename(file_name, series_hint).0
}

pub(crate) fn issue_descriptor_from_filename(file_name: &str, series_hint: Option<&str>) -> (String, bool) {
    descriptor_from_filename(file_name, series_hint, false)
}

/// The filename rules; `manga` (beta.037) reads a manga series' file names - volumes ("v03", "Vol. 3",
/// 第3巻, 3권) are the numbers, a chapter range inside a volume belongs to it, a lone chapter is that
/// chapter. Without it, every rule is today's. Parity twin: issue-parser.ts describeIssueFromFilename
/// (with `{ manga: true }`), checked against the same table (tests/fixtures/manga_issue_parity.json).
fn descriptor_from_filename(file_name: &str, series_hint: Option<&str>, manga: bool) -> (String, bool) {
    let (number, annual) = stated_descriptor_from_filename(file_name, series_hint, manga);
    (number.unwrap_or_else(|| "1".to_string()), annual)
}

/// The same rules, None when the name has no number (beta.071).
fn stated_descriptor_from_filename(file_name: &str, series_hint: Option<&str>, manga: bool) -> (Option<String>, bool) {
    // Issue #200: "#½" must parse as "#0.5" instead of falling through every digit rule to the
    // "1" default. Normalized once here (idempotent through the recursive hint call below).
    let normalized = crate::metadata::normalize_fraction_numbers(file_name);
    // beta.054: fullwidth digits read as ASCII in comic mode too (as manga mode does), so "第３巻" is 3 in
    // both readers - Rust's Unicode \d read it as "３", Node's ASCII \d as no number.
    let normalized = if manga { manga_normalize(&normalized) } else { fullwidth_digits_ascii(&normalized) };
    let file_name = normalized.as_str();
    // 2026-07-25 worklist item 9 (Kaiju No. 8): digits that belong to the TITLE must not be read as
    // issue numbers. When the caller knows the series, its name is stripped as a prefix first; a
    // filename that IS just the series name parses as a one-shot ("1") instead of the title digit.
    // A series literally named "… Annual" consumes its own token here, so its files stay unflagged —
    // inside such a series there is no main run to collide with (#203, deliberate).
    // Parity twin: src/lib/utils/issue-parser.ts describeIssueFromFilename.
    if let Some(series) = series_hint {
        if let Some(rest) = strip_series_prefix(file_name, series) {
            if rest != file_name {
                if rest.bytes().any(|b| b.is_ascii_digit()) || find_annual_token(&rest).is_some() {
                    return stated_descriptor_from_filename(&rest, None, manga);
                }
                return (None, false);
            }
        }
    }
    issue_descriptor_from_filename_unhinted(file_name, manga)
}

/// Fullwidth digits (U+FF10-U+FF19) as ASCII. Parity: issue-parser.ts fullwidthDigitsAscii.
fn fullwidth_digits_ascii(name: &str) -> String {
    name.chars()
        .map(|c| match c {
            '\u{FF10}'..='\u{FF19}' => char::from(b'0' + (c as u32 - 0xFF10) as u8),
            _ => c,
        })
        .collect()
}

/// beta.037 manga mode, first: fullwidth digits read as ASCII, and the CJK volume and chapter markers as
/// Omnibus' own - 第3巻 / 3卷 / 3권 a volume ("v3"), 第25話 / 25话 / 25回 / 25화 a chapter ("c25").
/// Parity: issue-parser.ts mangaNormalize.
fn manga_normalize(name: &str) -> String {
    static RE_CJK_VOLUME: OnceLock<Regex> = OnceLock::new();
    static RE_CJK_CHAPTER: OnceLock<Regex> = OnceLock::new();
    let ascii = fullwidth_digits_ascii(name);
    let re_volume = RE_CJK_VOLUME.get_or_init(|| Regex::new(r"(?:第\s*)?([0-9]+(?:\.[0-9]+)?)\s*[巻卷권]").unwrap());
    let re_chapter = RE_CJK_CHAPTER.get_or_init(|| Regex::new(r"(?:第\s*)?([0-9]+(?:\.[0-9]+)?)\s*[話话回화]").unwrap());
    let ascii = re_volume.replace_all(&ascii, " v${1} ");
    re_chapter.replace_all(&ascii, " c${1} ").into_owned()
}

/// beta.037 manga mode, after an explicit "#" / "Issue": a volume range is its first volume ("v01-05"
/// → 1); a volume with a range of its chapters is the volume ("v03 c017-025" → 3); a lone chapter is
/// that chapter, with or without its volume ("v03 c025" → 25) - one chapter's file is not the volume;
/// a volume alone is the volume ("Kaiju No.8 v01" → 1, never the title's 8). None: neither token, and
/// the comic rules go on. A volume token has 1-3 digits (as the comic rule); neither token may be glued
/// to a letter before it, nor a chapter's number to a letter or digit after it ("(c2c)"); a bare "c"
/// before 1900-2099 is a copyright year. The searches restart one byte on when a guard fails, as the
/// twin's lookarounds do. Parity: issue-parser.ts mangaNumber.
fn manga_number(clean: &str) -> Option<String> {
    static RE_MANGA_VOLUME: OnceLock<Regex> = OnceLock::new();
    static RE_MANGA_CHAPTER: OnceLock<Regex> = OnceLock::new();
    let re_volume = RE_MANGA_VOLUME.get_or_init(|| {
        Regex::new(r"(?i)(?:vol(?:ume)?|v)\s*\.?\s*0*([0-9]+(?:\.[0-9]+)?)(?:\s*[-–—~]\s*(?:v(?:ol)?\s*\.?\s*)?0*([0-9]+(?:\.[0-9]+)?))?").unwrap()
    });
    let re_chapter = RE_MANGA_CHAPTER.get_or_init(|| {
        Regex::new(r"(?i)(chapters?|ch|c)\s*\.?\s*0*([0-9]+(?:\.[0-9]+)?)(?:\s*[-–—~]\s*(?:ch?\s*\.?\s*)?0*([0-9]+(?:\.[0-9]+)?))?").unwrap()
    });
    let bytes = clean.as_bytes();
    let glued_before = |at: usize| at > 0 && bytes[at - 1].is_ascii_alphabetic();
    let glued_after = |at: usize| bytes.get(at).is_some_and(u8::is_ascii_alphanumeric);
    let int_len = |n: &str| n.bytes().take_while(u8::is_ascii_digit).count();
    let upwards = |start: &str, end: &str| matches!((start.parse::<f64>(), end.parse::<f64>()), (Ok(s), Ok(e)) if e > s);

    // (first number, a range running upwards)
    let mut volume: Option<(String, bool)> = None;
    let mut at = 0;
    while let Some(caps) = re_volume.captures_at(clean, at) {
        let m0 = caps.get(0).unwrap();
        let start = caps.get(1).unwrap().as_str();
        if glued_before(m0.start()) || int_len(start) > 3 {
            at = m0.start() + 1;
            continue;
        }
        let ranged = caps.get(2).is_some_and(|end| int_len(end.as_str()) <= 3 && upwards(start, end.as_str()));
        volume = Some((start.to_string(), ranged));
        break;
    }
    let mut chapter: Option<(String, bool)> = None;
    let mut at = 0;
    while let Some(caps) = re_chapter.captures_at(clean, at) {
        let m0 = caps.get(0).unwrap();
        let number = caps.get(2).unwrap();
        if glued_before(m0.start()) || glued_after(number.end()) {
            at = m0.start() + 1;
            continue;
        }
        let n = number.as_str();
        if caps[1].len() == 1 && !n.contains('.') && n.parse::<f64>().is_ok_and(|v| (1900.0..=2099.0).contains(&v)) {
            at = m0.end();
            continue;
        }
        let ranged = caps.get(3).is_some_and(|end| !glued_after(end.end()) && upwards(n, end.as_str()));
        chapter = Some((n.to_string(), ranged));
        break;
    }
    match (volume, chapter) {
        (Some((v, true)), _) => Some(v),
        (Some((v, false)), Some((_, true))) => Some(v),
        (_, Some((c, _))) => Some(c),
        (Some((v, false)), None) => Some(v),
        (None, None) => None,
    }
}

fn issue_descriptor_from_filename_unhinted(file_name: &str, manga: bool) -> (Option<String>, bool) {
    static RE_BRACKET: OnceLock<Regex> = OnceLock::new();
    static RE_CROSSREF: OnceLock<Regex> = OnceLock::new();
    static RE_CROSSREF_KEEP: OnceLock<Regex> = OnceLock::new();
    static RE_NEGATIVE: OnceLock<Regex> = OnceLock::new();
    static RE_ISSUE: OnceLock<Regex> = OnceLock::new();
    static RE_VOL: OnceLock<Regex> = OnceLock::new();
    static RE_NUM: OnceLock<Regex> = OnceLock::new();

    let re_bracket = RE_BRACKET
        .get_or_init(|| Regex::new(r"\[\d{4}(?:-\d{4})?\]|\(\d{4}(?:-\d{4})?\)").unwrap());
    // Bracketed cross-references containing letters + digits, e.g. "(of 12)" / "[Annual 2]".
    let re_crossref = RE_CROSSREF.get_or_init(|| {
        Regex::new(r"[\[(][^\[\]()]*[a-zA-Z]+[^\[\]()]*\d+[^\[\]()]*[\])]").unwrap()
    });
    let re_crossref_keep =
        RE_CROSSREF_KEEP.get_or_init(|| Regex::new(r"(?i)#|issue|ch(?:apter)?|vol(?:ume)?|v\s*\.").unwrap());
    // GUARDED NEGATIVE: the sign must follow an explicit marker ("#-1", "Issue -1", "Vol -2") so
    // title separators ("Title - 001") never become negative issues.
    let re_negative = RE_NEGATIVE.get_or_init(|| {
        Regex::new(r"(?i)(?:#\s*-|issue\s+#?-|issue\s+-|ch(?:apter)?\s+-|vol(?:ume)?\s+-|v\s*-)\s*0*(\d+(?:\.\d+)?[a-zA-Z]?)")
            .unwrap()
    });
    let re_issue = RE_ISSUE.get_or_init(|| {
        Regex::new(r"(?i)(?:#|issue\s*#?|ch(?:apter)?\.?)\s*0*(\d+(?:\.\d+)?[a-zA-Z]?)").unwrap()
    });
    let re_vol = RE_VOL.get_or_init(|| {
        Regex::new(r"(?i)(?:vol(?:ume)?\s*\.?|v\s*\.?)\s*0*(\d+(?:\.\d+)?[a-zA-Z]?)").unwrap()
    });
    let re_num = RE_NUM.get_or_init(|| Regex::new(r"\d+(?:\.\d+)?[a-zA-Z]?").unwrap());

    // 1. Strip a trailing extension. #205: an extension STARTS WITH A LETTER — a numeric tail
    //    ("Bone (1991) 13.5" handed over without its extension) is the issue number, not ".5".
    //    Parity: issue-parser.ts describeIssueFromFilename.
    let mut clean = file_name.to_string();
    if let Some(dot) = clean.rfind('.') {
        let ext = &clean[dot + 1..];
        if ext.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && ext.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        {
            clean = clean[..dot].to_string();
        }
    }
    // 2. Strip bracketed/parenthesized 4-digit years (or year ranges) so they're not mistaken for issues.
    let clean = re_bracket.replace_all(&clean, "").to_string();
    // 2b (#292): Drop bracketed cover counts before cross-reference handling. Parity: issue-parser.ts.
    static RE_COVER_BRACKET: OnceLock<Regex> = OnceLock::new();
    static RE_COVER_WORD: OnceLock<Regex> = OnceLock::new();
    let re_cover_bracket = RE_COVER_BRACKET
        .get_or_init(|| Regex::new(r"[\[(][^\[\]()]*[\])]").unwrap());
    let re_cover_word = RE_COVER_WORD
        .get_or_init(|| Regex::new(r"(?:^|[^a-zA-Z0-9])(?i-u:covers?)(?:[^a-zA-Z0-9]|$)").unwrap());
    let clean = re_cover_bracket
        .replace_all(&clean, |caps: &regex::Captures| {
            let block = &clean[caps.get(0).unwrap().range()];
            if block.bytes().any(|b| b.is_ascii_digit()) && re_cover_word.is_match(block) {
                ""
            } else {
                block
            }
        })
        .to_string();
    // 3. Smartly strip cross-references, keeping blocks that carry an explicit issue/vol marker.
    let clean = re_crossref
        .replace_all(&clean, |caps: &regex::Captures| {
            if re_crossref_keep.is_match(&caps[0]) { caps[0].to_string() } else { String::new() }
        })
        .to_string();

    // 3b (#203): whole-word "Annual" AFTER the cross-ref strip, so "[Annual 2]" on a regular
    // issue stays a tie-in pointer (stripped above) and never flags the file. When flagged, the
    // number ADJACENT to the token wins ("Batman Annual 001", "… Annual #3"); otherwise the token
    // is spliced out and the normal rules run — a year-labeled one-shot ("Superman 2021 Annual")
    // lands as Annual #1 via the default. Parity: issue-parser.ts describeIssueFromFilename.
    static RE_ANNUAL_ADJ: OnceLock<Regex> = OnceLock::new();
    let re_annual_adj = RE_ANNUAL_ADJ
        .get_or_init(|| Regex::new(r"^\s*#?\s*0*(\d+(?:\.\d+)?[a-zA-Z]?)").unwrap());
    let mut is_annual = false;
    let clean = if let Some((start, end)) = find_annual_token(&clean) {
        is_annual = true;
        if let Some(caps) = re_annual_adj.captures(&clean[end..]) {
            return (Some(strip_leading_zeros(&caps[1])), true);
        }
        format!("{} {}", &clean[..start], &clean[end..])
    } else {
        clean
    };

    // 4. HIGHEST PRIORITY: explicit negative marker.
    if let Some(caps) = re_negative.captures(&clean) {
        return (Some(format!("-{}", strip_leading_zeros(&caps[1]))), is_annual);
    }

    // 5. Explicit issue marker (#, "issue", "chapter"). The "issue"/"ch" tokens must not be glued
    // to a preceding letter (Node's `(?<=^|[^a-zA-Z])` lookbehind).
    let bytes = clean.as_bytes();
    for caps in re_issue.captures_iter(&clean) {
        let m0 = caps.get(0).unwrap();
        let starts_with_hash = clean[m0.start()..].starts_with('#');
        // beta.037: in manga mode a chapter is no explicit marker - its volume's token may outrank it.
        if manga && bytes[m0.start()].eq_ignore_ascii_case(&b'c') {
            continue;
        }
        if !starts_with_hash && m0.start() > 0 && bytes[m0.start() - 1].is_ascii_alphabetic() {
            continue;
        }
        return (Some(strip_leading_zeros(&caps[1])), is_annual);
    }
    if manga {
        if let Some(number) = manga_number(&clean) {
            return (Some(number), is_annual);
        }
    }

    // #292: Strip only the bare count and word after checking explicit issue and annual numbers.
    static RE_COVER_BARE: OnceLock<Regex> = OnceLock::new();
    let re_cover_bare = RE_COVER_BARE.get_or_init(|| {
        Regex::new(r"(^|[^a-zA-Z0-9.])[0-9]+[ \t]+(?i-u:(?:variant[ \t]+)?covers?)").unwrap()
    });
    let clean = re_cover_bare.replace_all(&clean, |caps: &regex::Captures| {
        let matched = caps.get(0).unwrap();
        if clean.as_bytes().get(matched.end()).is_some_and(u8::is_ascii_alphanumeric) {
            &clean[matched.range()]
        } else {
            &clean[caps.get(1).unwrap().range()]
        }
    });

    // 6. Temporarily hide Volume tokens (recording the first volume number as a tertiary fallback).
    // Emulates Node's `(?<=^|[^a-zA-Z])(?:vol...|v...)\s*0*(\d{1,3}...)(?!\d)`.
    // beta.054: read the text as it is NOW - the cover-count strip above can shorten it, and the old
    // bytes put the glued-letter and next-digit checks at the wrong place.
    let bytes = clean.as_bytes();
    let mut volume_num: Option<String> = None;
    let mut no_vol = String::new();
    let mut last_end = 0;
    for caps in re_vol.captures_iter(&clean) {
        let m0 = caps.get(0).unwrap();
        let g1 = caps.get(1).unwrap();
        let prev_alpha = m0.start() > 0 && bytes[m0.start() - 1].is_ascii_alphabetic();
        // beta.054: Node's `[a-zA-Z]?(?!\d)` gives the optional letter back when a digit follows it, so
        // "v03c025" is volume 3 ("v03"), not a rejected "v03c" - back off the letter the same way.
        let (end, number) = match g1.as_str().as_bytes().last() {
            Some(last) if last.is_ascii_alphabetic() && bytes.get(m0.end()).is_some_and(u8::is_ascii_digit) => {
                (m0.end() - 1, &g1.as_str()[..g1.as_str().len() - 1])
            }
            _ => (m0.end(), g1.as_str()),
        };
        let next_digit = end < bytes.len() && bytes[end].is_ascii_digit();
        let int_len = number.chars().take_while(|c| c.is_ascii_digit()).count();
        if prev_alpha || next_digit || int_len == 0 || int_len > 3 {
            // Not a valid volume token — keep the text as-is.
            no_vol.push_str(&clean[last_end..m0.end()]);
            last_end = m0.end();
            continue;
        }
        if volume_num.is_none() {
            volume_num = Some(strip_leading_zeros(number));
        }
        no_vol.push_str(&clean[last_end..m0.start()]);
        last_end = end;
    }
    no_vol.push_str(&clean[last_end..]);

    // 6b (#292): a bare "NN of MM" is issue NN, ranked after an explicit "#"/"Issue" (and after the
    //     volume tokens are hidden, so "Vol 2 of 3" keeps its old reading). Parity: issue-parser.ts.
    static RE_OF: OnceLock<Regex> = OnceLock::new();
    let re_of = RE_OF.get_or_init(|| {
        Regex::new(r"(?:^|[^a-zA-Z0-9.])([0-9]+(?:\.[0-9]+)?)[ \t]+(?i-u:of)[ \t]+[0-9]+").unwrap()
    });
    for caps in re_of.captures_iter(&no_vol) {
        let end = caps.get(0).unwrap().end();
        if no_vol.as_bytes().get(end).is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'.') {
            continue;
        }
        if caps[1].parse::<f64>().is_ok_and(|value| (1900.0..=2099.0).contains(&value)) {
            continue;
        }
        return (Some(strip_leading_zeros(&caps[1])), is_annual);
    }

    // 7. SECONDARY PRIORITY: bare numbers — scan in REVERSE and skip 4-digit years. Negative signs
    // are intentionally NOT captured here so "Title - 001" parses as positive.
    let nv_bytes = no_vol.as_bytes();
    let mut candidates: Vec<&str> = Vec::new();
    for m in re_num.find_iter(&no_vol) {
        let prev_ok = m.start() == 0 || !nv_bytes[m.start() - 1].is_ascii_alphanumeric();
        let next_ok = m.end() == nv_bytes.len() || !nv_bytes[m.end()].is_ascii_alphanumeric();
        if prev_ok && next_ok {
            candidates.push(m.as_str());
        }
    }
    for cand in candidates.iter().rev() {
        let stripped = strip_leading_zeros(cand);
        let has_alpha = stripped.chars().any(|c| c.is_ascii_alphabetic());
        if let Ok(num_val) = stripped.parse::<f64>() {
            if (1900.0..=2099.0).contains(&num_val) && !has_alpha {
                continue; // looks like a year, not an issue number
            }
        }
        return (Some(stripped), is_annual);
    }

    // 8. TERTIARY PRIORITY: the volume number.
    if let Some(v) = volume_num {
        return (Some(v), is_annual);
    }
    (None, is_annual)
}

fn trailing_year_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"\s\(\d{4}\)$").unwrap())
}
fn any_year_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"\((\d{4})\)").unwrap())
}

// ============================================================================
// Batched scan writes (issue #183)
// ============================================================================
// A 37k-issue scan used to issue every INSERT/UPDATE as its own autocommitting statement —
// tens of thousands of separate commits, each grabbing the shared SQLite write lock that the
// Node app also needs, which is what made the web UI unresponsive during big scans. All scan
// phases now GATHER first (all file I/O — page counts, unrar spawns, image decodes — happens
// outside any transaction) and then FLUSH in short chunked transactions.
//
// INVARIANT: never perform file I/O or network calls between begin() and commit(). A chunk
// holds the write lock only for pure in-memory statement execution, so the Node app's own
// writes interleave between chunks instead of starving for the whole scan.

/// Rows per flush transaction. Small enough that the write lock is held for milliseconds,
/// large enough to collapse ~48k autocommits into a few hundred commits on a big scan.
const WRITE_CHUNK: usize = 250;

/// One fully-prepared Issue INSERT — everything 5A/5B derive per file, including the
/// page count, computed BEFORE the write transaction opens.
struct NewIssueRow {
    issue_id: String,
    series_id: String,
    meta_id: String,
    source: String,
    match_state: &'static str,
    number: String,
    // #203: annuals are their own numbering domain — part of the row's numbering identity.
    is_annual: bool,
    /// #203 Phase 1: the AttachedVolume this file belongs to, restored from local evidence alone —
    /// series.json listed the attachment, the file's own ComicInfo named its volume.
    attached_volume_id: Option<String>,
    file: String,
    page_count: i32,
    fm: IssueFileMeta,
}

/// A deferred 5B write: either a brand-new issue or a repoint of an existing row whose
/// file was renamed/moved (same-number dedupe).
enum PendingIssueWrite {
    Insert(Box<NewIssueRow>),
    Repoint { issue_id: String, file: String, page_count: i32 },
}

/// The shared 5A/5B Issue INSERT (identical statement, previously duplicated inline).
/// Runs on a transaction connection — see the no-I/O-in-transaction invariant above.
async fn exec_issue_insert(
    conn: &mut sqlx::AnyConnection,
    db: &Db,
    row: &NewIssueRow,
) -> Result<(), sqlx::Error> {
    // blackAndWhite/isAnnual are SQL literals, not binds — pg's boolean column has no portable
    // Any bool bind (the 5H lesson); TRUE/FALSE/NULL literals parse on both backends.
    let bw = match row.fm.black_and_white { Some(true) => "true", Some(false) => "false", None => "NULL" };
    let annual = if row.is_annual { "true" } else { "false" };
    sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"INSERT INTO "Issue"
           (id, "seriesId", "metadataId", "metadataSource", "matchState", number, "isAnnual", status, "filePath", "pageCount",
            name, description, "releaseDate", genres, writers, artists, "coverArtists", colorists, letterers, characters, teams, locations, "storyArcs", inker, editor, translator,
            tags, "mainCharacterOrTeam", "alternateSeries", "alternateNumber", "alternateCount", "storyArcNumber", gtin, notes, "scanInformation", review, "communityRating", "blackAndWhite",
            "attachedVolumeId", "fileAddedAt", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, $6, {annual}, 'DOWNLOADED', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, {bw}, $36, {now}, {now}, {now})"#,
        annual = annual,
        bw = bw,
        now = db.now_expr()
    )))
    .bind(&row.issue_id)
    .bind(&row.series_id)
    .bind(&row.meta_id)
    .bind(&row.source)
    .bind(row.match_state)
    .bind(&row.number)
    .bind(&row.file)
    .bind(row.page_count)
    .bind(&row.fm.name)
    .bind(&row.fm.description)
    .bind(&row.fm.release_date)
    .bind(&row.fm.genres)
    .bind(&row.fm.writers)
    .bind(&row.fm.artists)
    .bind(&row.fm.cover_artists)
    .bind(&row.fm.colorists)
    .bind(&row.fm.letterers)
    .bind(&row.fm.characters)
    .bind(&row.fm.teams)
    .bind(&row.fm.locations)
    .bind(&row.fm.story_arcs)
    .bind(&row.fm.inker)
    .bind(&row.fm.editor)
    .bind(&row.fm.translator)
    .bind(&row.fm.tags)
    .bind(&row.fm.main_character_or_team)
    .bind(&row.fm.alternate_series)
    .bind(&row.fm.alternate_number)
    .bind(row.fm.alternate_count)
    .bind(&row.fm.story_arc_number)
    .bind(&row.fm.gtin)
    .bind(&row.fm.notes)
    .bind(&row.fm.scan_information)
    .bind(&row.fm.review)
    .bind(row.fm.community_rating)
    .bind(&row.attached_volume_id)
    .execute(&mut *conn)
    .await
    .map(|_| ())
}

/// Whether a parsed file offered ANY narrative value worth writing (guards the 5I heal from
/// issuing no-op UPDATEs for files that carry no ComicInfo).
pub(crate) fn issue_file_meta_has_any(fm: &IssueFileMeta) -> bool {
    fm.name.is_some() || fm.description.is_some() || fm.release_date.is_some()
        || fm.genres.is_some() || fm.writers.is_some() || fm.artists.is_some()
        || fm.cover_artists.is_some() || fm.colorists.is_some() || fm.letterers.is_some()
        || fm.characters.is_some() || fm.teams.is_some() || fm.locations.is_some()
        || fm.story_arcs.is_some() || fm.inker.is_some() || fm.editor.is_some()
        || fm.translator.is_some() || fm.tags.is_some() || fm.main_character_or_team.is_some()
        || fm.alternate_series.is_some() || fm.alternate_number.is_some()
        || fm.alternate_count.is_some() || fm.story_arc_number.is_some() || fm.gtin.is_some()
        || fm.notes.is_some() || fm.scan_information.is_some() || fm.review.is_some()
        || fm.community_rating.is_some() || fm.black_and_white.is_some()
}

/// Fill-blank UPDATE for the 5I bare-row heal: every column takes the file's value only when the
/// row's is blank — a provider, manual, or earlier value always wins. blackAndWhite is a SQL
/// literal (the Any-driver bool rule); identity fields (number, isAnnual, matchState, ids) are
/// deliberately absent — this heal is narrative-only.
fn bare_issue_fill_sql(bw: &str, now: &str) -> String {
    let list = |col: &str, n: usize| {
        format!(r#"{col} = CASE WHEN {col} IS NOT NULL AND {col} <> '' AND {col} <> '[]' THEN {col} ELSE ${n} END"#)
    };
    format!(
        r#"UPDATE "Issue" SET
           name = COALESCE(NULLIF(name, ''), $1, name),
           description = COALESCE(NULLIF(description, ''), $2, description),
           "releaseDate" = COALESCE(NULLIF("releaseDate", ''), $3, "releaseDate"),
           {genres}, {writers}, {artists}, {cover_artists}, {colorists}, {letterers},
           {characters}, {teams}, {locations}, {story_arcs}, {inker}, {editor}, {translator}, {tags},
           "mainCharacterOrTeam" = COALESCE(NULLIF("mainCharacterOrTeam", ''), $18, "mainCharacterOrTeam"),
           "alternateSeries" = COALESCE(NULLIF("alternateSeries", ''), $19, "alternateSeries"),
           "alternateNumber" = COALESCE(NULLIF("alternateNumber", ''), $20, "alternateNumber"),
           "alternateCount" = COALESCE("alternateCount", $21),
           "storyArcNumber" = COALESCE(NULLIF("storyArcNumber", ''), $22, "storyArcNumber"),
           gtin = COALESCE(NULLIF(gtin, ''), $23, gtin),
           notes = COALESCE(NULLIF(notes, ''), $24, notes),
           "scanInformation" = COALESCE(NULLIF("scanInformation", ''), $25, "scanInformation"),
           review = COALESCE(NULLIF(review, ''), $26, review),
           "communityRating" = COALESCE("communityRating", $27),
           "blackAndWhite" = CASE WHEN "blackAndWhite" IS NULL THEN {bw} ELSE "blackAndWhite" END,
           "updatedAt" = {now}
           WHERE id = $28"#,
        genres = list("genres", 4),
        writers = list("writers", 5),
        artists = list("artists", 6),
        cover_artists = list(r#""coverArtists""#, 7),
        colorists = list("colorists", 8),
        letterers = list("letterers", 9),
        characters = list("characters", 10),
        teams = list("teams", 11),
        locations = list("locations", 12),
        story_arcs = list(r#""storyArcs""#, 13),
        inker = list("inker", 14),
        editor = list("editor", 15),
        translator = list("translator", 16),
        tags = list("tags", 17),
        bw = bw,
        now = now
    )
}

/// A file's own ComicInfo values as the scan reads them (None: no file, or no ComicInfo.xml).
pub(crate) fn file_meta_of(path: &Path) -> Option<IssueFileMeta> {
    parse_comic_info(path).map(|info| issue_file_meta(Some(&info)))
}

/// One row's fill-blank write from its file (bare_issue_fill_sql, bound): the 5I heal's, and
/// (beta.031) the Refill Blank Fields button's (refill.rs).
pub(crate) fn bare_fill_query<'q>(db: &Db, fm: &'q IssueFileMeta, iid: &'q str) -> sqlx::query::Query<'q, sqlx::Any, sqlx::any::AnyArguments> {
    let bw = match fm.black_and_white { Some(true) => "true", Some(false) => "false", None => "NULL" };
    sqlx::query(sqlx::AssertSqlSafe(bare_issue_fill_sql(bw, db.now_expr())))
        .bind(&fm.name)
        .bind(&fm.description)
        .bind(&fm.release_date)
        .bind(&fm.genres)
        .bind(&fm.writers)
        .bind(&fm.artists)
        .bind(&fm.cover_artists)
        .bind(&fm.colorists)
        .bind(&fm.letterers)
        .bind(&fm.characters)
        .bind(&fm.teams)
        .bind(&fm.locations)
        .bind(&fm.story_arcs)
        .bind(&fm.inker)
        .bind(&fm.editor)
        .bind(&fm.translator)
        .bind(&fm.tags)
        .bind(&fm.main_character_or_team)
        .bind(&fm.alternate_series)
        .bind(&fm.alternate_number)
        .bind(fm.alternate_count)
        .bind(&fm.story_arc_number)
        .bind(&fm.gtin)
        .bind(&fm.notes)
        .bind(&fm.scan_information)
        .bind(&fm.review)
        .bind(fm.community_rating)
        .bind(iid)
}

/// 5I (#203 field report): rows born OUTSIDE the scanner — the Node series-page reconciler
/// registers newly-seen files as bare number+domain+file rows — never met their file's ComicInfo,
/// so an annual's own title/synopsis/credits stayed invisible and views fell back to series
/// values. Heal: any file-backed row whose narrative core is entirely blank (name, description,
/// writers) gets its file's ComicInfo read back, fill-blank per column. Rows whose files carry no
/// ComicInfo yield nothing and are re-probed next scan (the 5D posture: cheap archive-entry read).
async fn heal_bare_issue_rows(db: &Db, library_id: &str, scan_workers: usize) -> usize {
    let candidates = sqlx::query(
        r#"SELECT i.id AS iid, i."filePath" AS fp FROM "Issue" i
           JOIN "Series" s ON i."seriesId" = s.id
           WHERE s."libraryId" = $1 AND i."filePath" IS NOT NULL AND i."filePath" <> ''
             AND (i.name IS NULL OR i.name = '')
             AND (i.description IS NULL OR i.description = '')
             AND (i.writers IS NULL OR i.writers = '' OR i.writers = '[]')"#,
    )
    .bind(library_id)
    .fetch_all(&db.pool)
    .await
    .unwrap_or_default();
    if candidates.is_empty() {
        return 0;
    }

    let sem = Arc::new(Semaphore::new(scan_workers.max(1)));
    let mut set: JoinSet<Option<(String, IssueFileMeta)>> = JoinSet::new();
    for row in candidates {
        let iid: String = row.get("iid");
        let Some(fp) = row.try_get::<Option<String>, _>("fp").unwrap_or(None) else { continue };
        let sem = sem.clone();
        set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            tokio::task::spawn_blocking(move || {
                parse_comic_info(Path::new(&fp)).map(|info| (iid, issue_file_meta(Some(&info))))
            })
            .await
            .ok()
            .flatten()
        });
    }
    let mut updates: Vec<(String, IssueFileMeta)> = Vec::new();
    while let Some(res) = set.join_next().await {
        let Ok(Some((iid, fm))) = res else { continue };
        if issue_file_meta_has_any(&fm) {
            updates.push((iid, fm));
        }
    }

    let mut healed = 0;
    for chunk in updates.chunks(WRITE_CHUNK) {
        let Some(mut tx) = begin_write_tx(db, "5I bare-row heal").await else { continue };
        let mut n = 0;
        let mut broken = false;
        for (iid, fm) in chunk {
            match in_savepoint!(tx, |c| bare_fill_query(db, fm, iid).execute(c))
            {
                Some(Ok(_)) => n += 1,
                Some(Err(_)) => {}
                None => { broken = true; break; }
            }
        }
        if broken {
            crate::db::abandon_chunk(tx, "The bare-row read-back", chunk.len()).await;
            continue;
        }
        if tx.commit().await.is_ok() {
            healed += n;
        }
    }
    healed
}

/// Open a flush transaction, logging (not propagating) failure — scan phases skip a chunk that
/// can't get a transaction rather than aborting the whole scan, matching the per-row error
/// posture the autocommit code had.
async fn begin_write_tx(db: &Db, phase: &str) -> Option<sqlx::Transaction<'static, sqlx::Any>> {
    match db.pool.begin().await {
        Ok(t) => Some(t),
        Err(e) => {
            log::error!("[Scan] Failed to open {} write transaction: {:?}", phase, e);
            None
        }
    }
}

// ============================================================================
// Main scan
// ============================================================================

/// Every comic archive under `scan_root` whose extension is one of `valid_extensions` (lowercase),
/// hidden entries skipped. The disk step of a scan: new files are the ones no Issue row has yet.
fn comic_files_on_disk(scan_root: &str, valid_extensions: &[&str]) -> Vec<std::path::PathBuf> {
    crate::walk::parallel(Path::new(scan_root))
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .filter(|p| {
            p.extension()
                .and_then(|e| e.to_str())
                .is_some_and(|ext| valid_extensions.contains(&ext.to_lowercase().as_str()))
        })
        .collect()
}

pub async fn scan_library(db: Db, library_path: String, library_id: String, specific_path: Option<String>) -> anyhow::Result<()> {
    log::info!("Starting fast parallel scan of: {}", library_path);
    let start_time = std::time::Instant::now();

    // ---------------------------------------------------------
    // 0. DRIVE-DISCONNECTED GUARD
    // If this library's path is unreachable, abort BEFORE any ghost cleanup so an
    // unmounted drive can never wipe its records. (Parity with library-scanner.ts:60-65.)
    // ---------------------------------------------------------
    if !Path::new(&library_path).exists() {
        log::error!("[Scan] Drive disconnected: {}", library_path);
        anyhow::bail!("Drive disconnected: {}", library_path);
    }

    // TARGETED DIRECTORY DISPATCHING (beta.024): a specific path scans only that subtree and
    // skips the global DB cleanup routines below — parity with library-scanner.ts scan(specificPath).
    let scan_root: String = match &specific_path {
        Some(sp) => {
            let p = Path::new(sp);
            let target = if p.is_file() {
                p.parent().map(|d| d.to_string_lossy().to_string()).unwrap_or_else(|| sp.clone())
            } else {
                sp.clone()
            };
            if !Path::new(&target).exists() {
                anyhow::bail!("Targeted scan path does not exist: {}", target);
            }
            log::info!("[Scan] Starting targeted library scan for: {}", target);
            target
        }
        None => library_path.clone(),
    };

    // Read the library's manga flag once — used as a baseline for series isManga.
    // Boolean columns are read as CAST(... AS INTEGER): sqlx's Any driver rejects SQLite's
    // BOOLEAN-declared columns outright (SqliteTypeInfo(Bool) has no Any mapping), and the cast is
    // equally valid on Postgres (bool → int4). Any's integer decode converts across widths.
    let lib_is_manga: bool = match sqlx::query(r#"SELECT CAST("isManga" AS INTEGER) AS "isManga" FROM "Library" WHERE id = $1"#)
        .bind(&library_id)
        .fetch_optional(&db.pool)
        .await?
    {
        Some(row) => row.get::<i64, _>("isManga") != 0,
        None => false,
    };

    // PERFORMANCE SAFEGUARD (beta.024): the global ghost purge / ghost-issue sweep only runs on
    // full automation cycles, never during a targeted import scan.
    if specific_path.is_none() {
        // ---------------------------------------------------------
        // 1. GHOST SERIES PURGE (scoped to this library)
        // A series is a ghost if its folder is gone AND it isn't monitored AND no active
        // request references it. (Parity with library-scanner.ts:67-96.)
        // ---------------------------------------------------------
        let active_reqs = sqlx::query(
            r#"SELECT "volumeId" FROM "Request" WHERE status NOT IN ('COMPLETED','IMPORTED','CANCELLED')"#,
        )
        .fetch_all(&db.pool)
        .await?;
        let active_vol_ids: HashSet<String> =
            active_reqs.iter().map(|r| r.get::<String, _>("volumeId")).collect();

        let series_for_ghost = sqlx::query(
            // monitored is CAST for the Any driver (see the isManga note above) and COALESCEd
            // because a NULL expression result decodes as type NULL under Any — the code always
            // treated NULL as false, so folding it in SQL is behavior-preserving.
            r#"SELECT id, "folderPath", COALESCE(CAST(monitored AS INTEGER), 0) AS monitored, "metadataId" FROM "Series" WHERE "libraryId" = $1"#,
        )
        .bind(&library_id)
        .fetch_all(&db.pool)
        .await?;

        // Ghost-series purge with a GRACE WINDOW. A series whose folder is missing is NOT deleted
        // immediately — a transient SMB/network subfolder outage must not destroy read progress and
        // curated metadata (the per-issue delete cascades to ReadProgress). We persist when each series
        // was first seen missing (the scan_missing_series SystemSetting) and only purge after the folder
        // has stayed gone past GRACE_MS. The library-root reachability check above already aborts the whole
        // scan on a full-drive disconnect. (Parity with library-scanner.ts.)
        const GRACE_MS: i64 = 24 * 60 * 60 * 1000; // 24h gone before auto-purge
        let now_ms = chrono::Utc::now().timestamp_millis();

        let miss_raw: Option<String> = sqlx::query_scalar(
            r#"SELECT value FROM "SystemSetting" WHERE key = 'scan_missing_series'"#,
        )
        .fetch_optional(&db.pool)
        .await
        .ok()
        .flatten();
        let miss_state: HashMap<String, i64> =
            miss_raw.and_then(|v| serde_json::from_str(&v).ok()).unwrap_or_default();

        let mut bad_series_ids: Vec<String> = Vec::new();
        let mut next_miss_state: HashMap<String, i64> = HashMap::new();
        for row in series_for_ghost {
            let id: String = row.get("id");
            let folder: String = row.get("folderPath");
            let monitored = row.get::<i64, _>("monitored") != 0;
            let metadata_id: Option<String> = row.get("metadataId");

            if !folder.is_empty() && Path::new(&folder).exists() {
                continue; // folder is present
            }
            if monitored {
                continue; // user is monitoring it for new issues
            }
            if let Some(mid) = &metadata_id {
                if active_vol_ids.contains(mid) {
                    continue; // an active request is tied to it
                }
            }

            let first_missed = miss_state.get(&id).copied().unwrap_or(now_ms); // first time seen gone
            if now_ms - first_missed >= GRACE_MS {
                bad_series_ids.push(id); // gone long enough → purge
            } else {
                next_miss_state.insert(id, first_missed); // still in grace → remember
            }
        }

        // Persist grace counters (recovered + purged series naturally drop out of the map). Best-effort:
        // a failed write just makes series look "freshly missing" next scan and stay un-purged — a safe
        // failure mode (never deletes early), so a counter-write hiccup must not abort the scan.
        let next_miss_json =
            serde_json::to_string(&next_miss_state).unwrap_or_else(|_| "{}".to_string());
        if let Err(e) = sqlx::query(
            r#"INSERT INTO "SystemSetting" (key, value) VALUES ('scan_missing_series', $1)
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#,
        )
        .bind(&next_miss_json)
        .execute(&db.pool)
        .await
        {
            log::warn!("[Scan] Could not persist ghost-series grace counters: {:?}", e);
        }

        if !bad_series_ids.is_empty() {
            // Portable IN (...) list instead of Postgres's `= ANY($1)` array bind — SQLite has no
            // arrays and the Any driver can't bind Vec<T>. Ghost lists are small (per-library).
            let ph = Db::in_placeholders(1, bad_series_ids.len());
            let issues_sql = format!(r#"DELETE FROM "Issue" WHERE "seriesId" IN ({})"#, ph);
            let mut q = sqlx::query(sqlx::AssertSqlSafe(issues_sql.as_str()));
            for id in &bad_series_ids {
                q = q.bind(id);
            }
            if let Err(e) = q.execute(&db.pool).await {
                log::error!("[Scan] Failed to delete ghost-series issues: {:?}", e);
            }
            let series_sql = format!(r#"DELETE FROM "Series" WHERE id IN ({})"#, ph);
            let mut q = sqlx::query(sqlx::AssertSqlSafe(series_sql.as_str()));
            for id in &bad_series_ids {
                q = q.bind(id);
            }
            if let Err(e) = q.execute(&db.pool).await {
                log::error!("[Scan] Failed to delete ghost series: {:?}", e);
            }
            log::info!("[Scan] Purged {} ghost series records (folder missing > 24h).", bad_series_ids.len());
        }
        let grace_count = next_miss_state.len();
        if grace_count > 0 {
            log::info!("[Scan] {} series folder(s) missing but within the 24h grace window — not purged.", grace_count);
        }

        // ---------------------------------------------------------
        // 2. GHOST ISSUE DETECTION (scoped to this library)
        // ---------------------------------------------------------
        log::debug!("[Scanner Debug] Searching for ghost issues with missing files...");
        let all_issues = sqlx::query(
            r#"SELECT i.id, i."filePath", i."metadataId" FROM "Issue" i
               JOIN "Series" s ON i."seriesId" = s.id
               WHERE i."filePath" IS NOT NULL AND s."libraryId" = $1"#,
        )
        .bind(&library_id)
        .fetch_all(&db.pool)
        .await?;

        let mut ghost_count = 0;
        for row in all_issues {
            let issue_id: String = row.get("id");
            let file_path: String = row.get("filePath");
            let metadata_id: Option<String> = row.get("metadataId");

            if !Path::new(&file_path).exists() {
                log::debug!("[Scanner Debug] Removing ghost file path: {}", file_path);
                if let Some(meta_id) = metadata_id {
                    if !meta_id.starts_with("unmatched") {
                        // It was matched, so keep the record but mark it WANTED.
                        if let Err(e) = sqlx::query(
                            r#"UPDATE "Issue" SET "filePath" = NULL, status = 'WANTED' WHERE id = $1"#,
                        )
                        .bind(&issue_id)
                        .execute(&db.pool)
                        .await
                        {
                            log::error!("[Scanner Debug] Error blanking ghost issue '{}': {:?}", file_path, e);
                        }
                    } else {
                        delete_issue(&db, &issue_id).await;
                    }
                } else {
                    delete_issue(&db, &issue_id).await;
                }
                ghost_count += 1;
            }
        }
        if ghost_count > 0 {
            log::info!("[Scan] Cleared {} ghost issue files.", ghost_count);
        }
    }

    // ---------------------------------------------------------
    // 3. FETCH EXISTING DATA (IN-MEMORY MAPPING)
    // ---------------------------------------------------------
    log::info!("Mapping existing library data into memory...");

    let series_rows = sqlx::query(r#"SELECT id, "folderPath" FROM "Series" WHERE "folderPath" IS NOT NULL"#)
        .fetch_all(&db.pool)
        .await?;
    let mut existing_series: HashMap<String, String> = HashMap::new();
    for row in series_rows {
        let id: String = row.get("id");
        let folder: String = row.get("folderPath");
        existing_series.insert(folder.replace('\\', "/").to_lowercase(), id);
    }

    let issue_rows = sqlx::query(r#"SELECT "filePath" FROM "Issue" WHERE "filePath" IS NOT NULL"#)
        .fetch_all(&db.pool)
        .await?;
    let mut existing_files: HashSet<String> = HashSet::new();
    for row in issue_rows {
        let file: String = row.get("filePath");
        existing_files.insert(file.replace('\\', "/").to_lowercase());
    }

    // ---------------------------------------------------------
    // 4. DISK SCAN
    // Index every comic archive format Omnibus can import (parity with isComicFile, beta.031).
    // ---------------------------------------------------------
    log::info!("Scanning disk for new files...");
    let valid_extensions = ["cbz", "cbr", "zip", "rar", "cb7", "epub"];

    let mut new_folders: HashMap<String, Vec<String>> = HashMap::new();
    let mut new_issues_existing_series: Vec<(String, String)> = Vec::new();

    for path in comic_files_on_disk(&scan_root, &valid_extensions) {
        let file_str = path.to_string_lossy().replace('\\', "/");
        let file_lower = file_str.to_lowercase();

        if !existing_files.contains(&file_lower) {
            if let Some(parent) = path.parent() {
                let parent_str = parent.to_string_lossy().replace('\\', "/");
                let parent_lower = parent_str.to_lowercase();

                if let Some(series_id) = existing_series.get(&parent_lower) {
                    new_issues_existing_series.push((series_id.clone(), file_str));
                } else {
                    new_folders.entry(parent_str).or_default().push(file_str);
                }
            }
        }
    }

    log::info!(
        "Disk scan found {} new folder(s) and {} new file(s) for existing series.",
        new_folders.len(),
        new_issues_existing_series.len()
    );

    let mut series_inserted = 0;
    let mut issues_inserted = 0;

    // Manga-detection (3rd tier) resources: one HTTP client + the publisher lists, fetched once for the whole scan.
    let http_client = reqwest::Client::new();
    let (manga_pubs, western_pubs) = crate::manga_detector::get_detector_settings(&db.pool).await;

    // ---------------------------------------------------------
    // 5A. NEW FOLDERS → new Series + Issues, matched from the first archive's ComicInfo.xml
    // ---------------------------------------------------------
    // Parse each new folder's first-archive ComicInfo in parallel (bounded to CPU count), then insert sequentially.
    let cfg = crate::engine_config::EngineConfig::load(&db.pool).await;
    let parse_sem = Arc::new(Semaphore::new(cfg.scan_workers));

    // Series name / year / publisher derivation, shared by the parallel phase (for manga detection) and
    // the insert loop, so the two can't drift.
    // Identity precedence (discussion #177): per-file ComicInfo -> folder series.json -> folder name.
    fn derive_folder_basics(info: Option<&ScanComicInfo>, sj: Option<&SeriesJsonInfo>, folder_name: &str) -> (String, i32, String) {
        let derived = info.map(derive_meta);
        let clean_name = info.and_then(|i| i.series.clone()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
            .or_else(|| sj.and_then(|j| j.name.clone()))
            .unwrap_or_else(|| {
                let stripped = trailing_year_re().replace(folder_name, "").trim().to_string();
                if stripped.is_empty() { "Unknown Series".to_string() } else { stripped }
            });
        let year = derived.as_ref().and_then(|d| d.parsed_year)
            .or_else(|| sj.and_then(|j| j.year))
            .or_else(|| any_year_re().captures(folder_name).and_then(|c| c[1].parse::<i32>().ok()))
            .unwrap_or(0);
        let publisher = info.and_then(|i| i.publisher.clone()).map(|p| p.trim().to_string()).filter(|p| !p.is_empty())
            .or_else(|| sj.and_then(|j| j.publisher.clone()))
            .unwrap_or_else(|| "Other".to_string());
        (clean_name, year, publisher)
    }

    struct ParsedFolder {
        folder_path: String,
        files: Vec<String>,
        /// Per-file ComicInfo, index-aligned with `files` — each issue carries its OWN identity and
        /// narrative metadata (previously only the first archive was parsed, which stamped the first
        /// issue's provider id onto every issue in the folder — discussion #177).
        infos: Vec<Option<ScanComicInfo>>,
        /// Folder-level Mylar-spec series.json, when present.
        sj: Option<SeriesJsonInfo>,
        clean_name: String,
        year: i32,
        publisher: String,
        is_manga: bool,
        /// AniList hasn't said: a comic for now (beta.071).
        undecided: bool,
    }

    // beta.071: the AniList questions this scan may still ask.
    let anilist_asks = Arc::new(std::sync::atomic::AtomicI64::new(crate::manga_detector::SCAN_ANILIST_ASKS));
    // Publisher lists are read-only and shared across all folder tasks.
    let manga_pubs = Arc::new(manga_pubs);
    let western_pubs = Arc::new(western_pubs);

    let mut folder_parse_set: JoinSet<ParsedFolder> = JoinSet::new();
    for (folder_path, mut files) in new_folders {
        files.sort(); // deterministic "first archive" regardless of walk order
        let sem = parse_sem.clone();
        let client = http_client.clone();
        let pool = db.pool.clone();
        let manga_pubs = manga_pubs.clone();
        let western_pubs = western_pubs.clone();
        let anilist_asks = anilist_asks.clone();
        folder_parse_set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok();

            // Parse EVERY file's ComicInfo (not just the first) plus the folder's series.json in one
            // blocking task — per-issue identity/metadata and a zero-API series id (discussion #177).
            let fp = folder_path.clone();
            let fl = files.clone();
            let (infos, sj) = tokio::task::spawn_blocking(move || {
                let infos: Vec<Option<ScanComicInfo>> = fl.iter().map(|f| parse_comic_info(Path::new(f))).collect();
                let sj = read_series_json(Path::new(&fp));
                (infos, sj)
            })
            .await
            .unwrap_or((Vec::new(), None));

            let folder_name = Path::new(&folder_path).file_name().unwrap_or_default().to_string_lossy().to_string();
            let first_info = identity_info(&files, &infos);
            let (clean_name, year, publisher) = derive_folder_basics(first_info, sj.as_ref(), &folder_name);
            // 3-tier manga detection runs HERE (in the bounded parallel phase) instead of one-at-a-time in
            // the sequential insert loop below — otherwise the AniList HTTP call (10s timeout, 3rd tier)
            // serialized across every unknown-publisher folder during a large first scan.
            let comicinfo_manga = first_info.map(derive_meta).map(|d| d.is_manga).unwrap_or(false);
            use crate::manga_detector::Detected;
            let detected = if comicinfo_manga || lib_is_manga {
                Detected::Manga
            } else {
                crate::manga_detector::detect_manga_within(&client, &pool, &clean_name, &publisher, year, &manga_pubs, &western_pubs, Some(&anilist_asks)).await
            };

            ParsedFolder { folder_path, files, infos, sj, clean_name, year, publisher, is_manga: detected == Detected::Manga, undecided: detected == Detected::Undecided }
        });
    }
    let mut parsed_folders: Vec<ParsedFolder> = Vec::new();
    while let Some(res) = folder_parse_set.join_next().await {
        if let Ok(t) = res { parsed_folders.push(t); }
    }
    let undecided_count = parsed_folders.iter().filter(|p| p.undecided).count();
    if undecided_count > 0 {
        log::info!("[Manga Engine] {} new series are comics for now: AniList didn't answer, or this scan had asked its {} questions. Those with a provider match are asked about in the background, the others when they are matched.", undecided_count, crate::manga_detector::SCAN_ANILIST_ASKS);
    }

    for pf in parsed_folders {
        let ParsedFolder { folder_path, files, infos, sj, clean_name, year, publisher, is_manga, undecided } = pf;

        log::debug!("[Scanner Debug] Indexing new folder ({} archives): {}", files.len(), folder_path);

        let first_info = identity_info(&files, &infos);
        let mut derived = first_info.map(derive_meta);

        // series.json identity (discussion #177): the Mylar-spec comicid is the ComicVine VOLUME id —
        // a direct match with ZERO API calls that also covers RAR/CBR folders (ComicInfo unreadable).
        // ComicInfo ids (when present) still take precedence; series.json fills the gap.
        if let Some(sj_id) = sj.as_ref().and_then(|j| j.comicid) {
            match derived.as_mut() {
                Some(d) => {
                    if d.cv_id.is_none() && d.metron_id.is_none() {
                        d.cv_id = Some(sj_id as i32);
                        d.recompute_resolved();
                        log::debug!("[Scanner Debug] series.json comicid {} matched folder {}.", sj_id, folder_path);
                    }
                }
                None => {
                    derived = Some(DerivedMeta {
                        cv_id: Some(sj_id as i32),
                        metron_id: None,
                        cv_issue_id: None,
                        metron_issue_id: None,
                        metadata_id: Some(sj_id.to_string()),
                        metadata_issue_id: None,
                        metadata_source: "COMICVINE".to_string(),
                        is_manga: false,
                        parsed_year: sj.as_ref().and_then(|j| j.year),
                    });
                    log::debug!("[Scanner Debug] series.json comicid {} matched folder {} (no readable ComicInfo).", sj_id, folder_path);
                }
            }
        }

        // Dynamic resolution (parity with parseComicInfo step 3): files tagged with only an issue id
        // get their owning volume/series id resolved live, so they land MATCHED. Sequential + cached —
        // one API call per unique series name/year across the whole scan. A series.json comicid above
        // already satisfies the volume id, so tagged Mylar libraries skip this entirely.
        if let Some(d) = derived.as_mut() {
            let series_name = first_info.and_then(|i| i.series.as_deref()).map(str::trim).filter(|s| !s.is_empty())
                .or_else(|| sj.as_ref().and_then(|j| j.name.as_deref()));
            resolve_dynamic_ids(&db, &http_client, d, series_name).await;
        }

        let metadata_source = derived
            .as_ref()
            .map(|d| d.metadata_source.clone())
            .unwrap_or_else(|| "LOCAL".to_string());
        let series_meta_id = derived
            .as_ref()
            .and_then(|d| d.metadata_id.clone())
            .unwrap_or_else(|| format!("unmatched_{}", Uuid::new_v4()));
        let match_state = if derived.as_ref().and_then(|d| d.metadata_id.as_ref()).is_some() {
            "MATCHED"
        } else {
            "UNMATCHED"
        };
        let cv_id = derived.as_ref().and_then(|d| d.cv_id);
        let metron_id = derived.as_ref().and_then(|d| d.metron_id);
        // is_manga was resolved in the parallel parse phase above (3-tier: ComicInfo Manga tag ‖
        // Library.isManga ‖ detect_manga publisher-list/AniList).

        log::debug!(
            "[Scanner Debug] Extracted -> Name: \"{}\", Year: {}, Publisher: \"{}\", Source: {}, Match: {}, Manga: {}",
            clean_name, year, publisher, metadata_source, match_state, is_manga
        );

        let series_id = Uuid::new_v4().to_string();

        // Series Group comes only from the file's ComicInfo.xml (ComicVine/Metron don't supply it);
        // captured here at series creation so {SeriesGroup} folder patterns work for scanned libraries.
        let series_group = first_info
            .and_then(|i| i.series_group.clone())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        // ON CONFLICT DO NOTHING guards the @@unique([metadataSource, metadataId]) constraint —
        // a duplicate matched series is skipped (parity with Node's create-throws-then-skip).
        // Narrative series fields ride along from series.json when present (fill-at-create; the
        // provider sync's fill/never-clobber policies own later updates).
        let sj_description = sj.as_ref().and_then(|j| j.description.clone());
        let sj_status = sj.as_ref().and_then(|j| j.status.clone());
        let sj_booktype = sj.as_ref().and_then(|j| j.booktype.clone());

        // GATHER (file I/O): derive every issue row — including its page count, which may spawn
        // unrar — BEFORE any transaction opens. See the no-I/O-in-transaction invariant above.
        // Each issue carries its OWN provider identity + narrative metadata from its own ComicInfo
        // (discussion #177). The old shape stamped the FIRST archive's issue id onto every issue in
        // the folder — issue #2..#N all carried issue #1's provider id (marked MATCHED), so the
        // view-time enrichment fetched issue #1's credits for all of them until a sync self-healed.
        // Folder-level embedded-id collision check (issue #194 (c2)): the same issue id under two
        // different numbers means at least one file is mistagged — trust neither.
        let folder_id_nums: Vec<(Option<String>, String)> = files.iter().enumerate().map(|(idx, file)| {
            let fname = Path::new(file).file_name().unwrap_or_default().to_string_lossy().to_string();
            let finfo = infos.get(idx).and_then(|o| o.as_ref());
            (finfo.map(derive_meta).and_then(|d| d.metadata_issue_id), descriptor_for_file(finfo, &fname, Some(&clean_name), is_manga).0)
        }).collect();
        let conflicted_ids = folder_conflicted_issue_ids(&folder_id_nums);

        // #203 Phase 1 — the zero-API restore. series.json told us WHICH volumes are attached; the
        // ids are minted here so each annual file can be linked in the same transaction. A file
        // finds its attachment by the volume id its own ComicInfo carries, which means a manually
        // renumbered annual restores onto the right volume no matter what its number says.
        let attachment_seeds: Vec<(String, AttachedVolumeSeed)> = sj
            .as_ref()
            .map(|j| j.attached_volumes.clone())
            .unwrap_or_default()
            .into_iter()
            .map(|seed| (Uuid::new_v4().to_string(), seed))
            .collect();
        let attachment_by_volume: std::collections::HashMap<(String, String), (String, String)> = attachment_seeds
            .iter()
            .map(|(id, seed)| ((seed.source.clone(), seed.volume_id.clone()), (id.clone(), seed.kind.clone())))
            .collect();
        // #257: a restored COLLECTED edition claims its books by NAME — a LOCAL edition's files carry
        // no provider id, only the edition's name (attached_volumes::attachment_for_filename). Each
        // is restored onto its lane, numbered under that name, never as a run issue of the same
        // number: the first provider sync would pair "Vol. 1" with the run's #1 before the lane sync
        // could re-bind it, and the books would feed the series' Format/bookType fill below.
        let collected_refs: Vec<crate::attached_volumes::AttachmentNameRef> = attachment_seeds
            .iter()
            .filter(|(_, seed)| seed.kind == "COLLECTED")
            .filter_map(|(id, seed)| seed.name.as_ref().filter(|n| !n.trim().is_empty())
                .map(|n| crate::attached_volumes::AttachmentNameRef { id: id.clone(), name: n.clone(), kind: "COLLECTED".to_string() }))
            .collect();
        let local_collected: std::collections::HashSet<&String> = attachment_seeds
            .iter()
            .filter(|(_, seed)| seed.kind == "COLLECTED" && seed.source == "LOCAL")
            .map(|(id, _)| id)
            .collect();

        let mut issue_rows: Vec<NewIssueRow> = Vec::with_capacity(files.len());
        for (idx, file) in files.iter().enumerate() {
            let file_name = Path::new(file).file_name().unwrap_or_default().to_string_lossy().to_string();
            let file_info = infos.get(idx).and_then(|o| o.as_ref());
            let lane = if collected_refs.is_empty() {
                None
            } else {
                crate::attached_volumes::attachment_for_filename(&file_name, &clean_name, &collected_refs)
            };
            let (issue_num, is_annual) = match &lane {
                Some(m) => (m.number.clone(), false),
                None => descriptor_for_file(file_info, &file_name, Some(&clean_name), is_manga),
            };
            let file_derived = file_info.map(derive_meta);
            let mut fm = issue_file_meta(file_info);
            let (issue_meta_id, issue_source, issue_match_state) = match &file_derived {
                Some(d) if d.metadata_issue_id.as_deref().is_some_and(|id| conflicted_ids.contains(id)) => {
                    log::warn!("[Scanner] Embedded issue id {} appears under multiple issue numbers in this folder — ignoring it for \"{}\" (issue #194 guard); the next sync links by number.", d.metadata_issue_id.as_deref().unwrap_or(""), file_name);
                    (format!("unmatched_{}", Uuid::new_v4()), metadata_source.clone(), "UNMATCHED")
                }
                Some(d) if d.metadata_issue_id.is_some() => (
                    d.metadata_issue_id.clone().unwrap(),
                    d.metadata_source.clone(),
                    scanned_issue_match_state(&fm),
                ),
                _ => (format!("unmatched_{}", Uuid::new_v4()), metadata_source.clone(), "UNMATCHED"),
            };

            // pageCount feeds OPDS-PSE (pse:count) — without it every scanned issue reads "0 pages".
            let page_count = count_pages_blocking(file).await;

            // #257: a LOCAL edition's book gets the identity its lane gives every book (lane and
            // number) and a "Vol. N" title unless its ComicInfo has one — what the lane sync sets.
            let local_lane = lane.as_ref().map(|m| &m.id).filter(|id| local_collected.contains(id));
            let (issue_meta_id, issue_source, issue_match_state) = match local_lane {
                Some(l) => (format!("local_{}_{}", l, issue_num), "LOCAL".to_string(), "MATCHED"),
                None => (issue_meta_id, issue_source, issue_match_state),
            };
            if local_lane.is_some() && fm.name.as_deref().map(str::trim).unwrap_or("").is_empty() {
                fm.name = Some(format!("Vol. {}", issue_num));
            }

            // A collected edition's book (#257) restores onto its lane by NAME (above). Otherwise only
            // an ANNUAL file can restore an attachment link — or a SPECIAL's (#255), whose file carries
            // the Special's own volume id (metadata_writer embeds the attached volume's) — and only to
            // a volume series.json actually lists: a stale embedded id from a detached volume simply
            // finds no match.
            let attached_volume_id = if let Some(m) = &lane {
                Some(m.id.clone())
            } else if attachment_by_volume.is_empty() {
                None
            } else {
                file_derived.as_ref().and_then(|d| {
                    let key = if let Some(m) = d.metron_id {
                        ("METRON".to_string(), m.to_string())
                    } else {
                        ("COMICVINE".to_string(), d.cv_id?.to_string())
                    };
                    attachment_by_volume.get(&key)
                })
                .filter(|(_, kind)| is_annual || kind == "SPECIAL")
                .map(|(id, _)| id.clone())
            };

            issue_rows.push(NewIssueRow {
                issue_id: Uuid::new_v4().to_string(),
                series_id: series_id.clone(),
                meta_id: issue_meta_id,
                source: issue_source,
                match_state: issue_match_state,
                number: issue_num,
                is_annual,
                attached_volume_id,
                file: file.clone(),
                page_count,
                fm,
            });
        }

        // FLUSH: one short transaction per folder — the Series row and all of its issues land
        // atomically. A folder is a natural chunk (typically well under WRITE_CHUNK files).
        let mut tx = match db.pool.begin().await {
            Ok(t) => t,
            Err(e) => {
                log::error!("[Scanner Debug] Failed to open write transaction for {}: {:?}", folder_path, e);
                continue;
            }
        };

        let insert_res = sqlx::query(sqlx::AssertSqlSafe(format!(
            r#"INSERT INTO "Series"
               (id, "folderPath", name, year, publisher, "metadataId", "metadataSource", "matchState", "cvId", "metronId", "isManga", "seriesGroup", "libraryId", description, status, "bookType", "bookTypeSource", "createdAt", "updatedAt")
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, {now}, {now})
               ON CONFLICT DO NOTHING"#,
            now = db.now_expr()
        )))
        .bind(&series_id)
        .bind(&folder_path)
        .bind(&clean_name)
        .bind(year)
        .bind(&publisher)
        .bind(&series_meta_id)
        .bind(&metadata_source)
        .bind(match_state)
        .bind(cv_id)
        .bind(metron_id)
        .bind(is_manga)
        .bind(&series_group)
        .bind(&library_id)
        .bind(&sj_description)
        .bind(&sj_status)
        .bind(&sj_booktype)
        .bind(crate::book_type::source_for(sj_booktype.as_deref(), "SERIES_JSON"))
        .execute(&mut *tx)
        .await;

        match insert_res {
            Ok(r) if r.rows_affected() == 0 => {
                log::debug!(
                    "[Scanner Debug] Skipping folder {} — a series already exists for ({}, {}).",
                    folder_path, metadata_source, series_meta_id
                );
                let _ = tx.rollback().await;
                continue;
            }
            Err(e) => {
                log::error!("[Scanner Debug] Failed to index folder {}: {:?}", folder_path, e);
                let _ = tx.rollback().await;
                continue;
            }
            Ok(_) => {}
        }

        // #203 Phase 1: the attachments themselves, restored from series.json before the issues that
        // point at them. A failure here costs the links, never the folder — the issues still index
        // (as plain annual rows) and a re-attach in the UI rebuilds the lane.
        // beta.027: each write in its own savepoint (db.rs in_savepoint!) - on Postgres one that
        // failed used to void the folder's whole transaction, while the log said it was indexed.
        let mut broken = false;
        for (attachment_id, seed) in &attachment_seeds {
            match in_savepoint!(tx, |c| sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name, "startYear", "issueCount", retained, "createdAt", "updatedAt")
                   VALUES ($1, $2, $3, $4, $5, $6, $7, 0, {retained}, {now}, {now})
                   ON CONFLICT DO NOTHING"#,
                // #239: a literal, not a bind — the Any driver has no portable boolean bind.
                retained = if seed.retained { "true" } else { "false" },
                now = db.now_expr()
            )))
            .bind(attachment_id)
            .bind(&series_id)
            .bind(&seed.source)
            .bind(&seed.volume_id)
            .bind(&seed.kind)
            .bind(&seed.name)
            .bind(seed.start_year)
            .execute(c))
            {
                Some(Ok(_)) => {}
                Some(Err(e)) => log::warn!("[Scanner] Couldn't restore attached volume {} ({}) for {}: {:?}", seed.volume_id, seed.source, clean_name, e),
                None => { broken = true; break; }
            }
        }
        if !attachment_seeds.is_empty() {
            log::info!("[Scan] Restored {} attached volume(s) for {} from series.json (no provider calls).", attachment_seeds.len(), clean_name);
        }

        let mut folder_issue_count = 0;
        for row in &issue_rows {
            if broken { break; }
            match in_savepoint!(tx, |c| exec_issue_insert(c, &db, row)) {
                Some(Ok(())) => folder_issue_count += 1,
                Some(Err(e)) => log::error!("[Scanner Debug] Failed to insert issue for {}: {:?}", row.file, e),
                None => broken = true,
            }
        }
        if broken {
            crate::db::abandon_chunk(tx, &format!("Indexing the new folder {}", folder_path), 1 + attachment_seeds.len() + issue_rows.len()).await;
            continue;
        }

        match tx.commit().await {
            Ok(()) => {
                series_inserted += 1;
                issues_inserted += folder_issue_count;
                log::info!("[Scan] Found and indexed new series: {} with {} issues.", clean_name, folder_issue_count);
                if undecided && match_state == "MATCHED" {
                    let unknown = crate::manga_verdict::Classified { verdict: "UNKNOWN", source: "ANILIST".into() };
                    crate::manga_verdict::keep_verdict(&db, &metadata_source, &series_meta_id, &unknown, "AniList didn't answer, or wasn't asked, during a library scan").await;
                }
            }
            Err(e) => {
                log::error!("[Scanner Debug] Commit failed for folder {} — its series/issues will index on the next scan: {:?}", folder_path, e);
            }
        }
    }

    // ---------------------------------------------------------
    // 5B. NEW FILES IN EXISTING SERIES → append issues (read each file's own ComicInfo)
    // ---------------------------------------------------------
    // Parse each new file's ComicInfo in parallel (bounded, reusing the same semaphore), then insert sequentially.
    let mut file_parse_set: JoinSet<(String, String, Option<ScanComicInfo>)> = JoinSet::new();
    for (series_id, file) in new_issues_existing_series {
        let sem = parse_sem.clone();
        file_parse_set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            let f = file.clone();
            let info = tokio::task::spawn_blocking(move || parse_comic_info(Path::new(&f))).await.unwrap_or(None);
            (series_id, file, info)
        });
    }
    let mut parsed_files: Vec<(String, String, Option<ScanComicInfo>)> = Vec::new();
    while let Some(res) = file_parse_set.join_next().await {
        if let Ok(t) = res { parsed_files.push(t); }
    }

    // Pre-load existing issue numbers for every affected series in ONE query (not N+1). Issue has no
    // (seriesId, number) unique constraint, so this map is the guard that stops a renamed/re-pathed
    // file from inserting a DUPLICATE issue row: a same-number match updates the existing row's path
    // instead (parity with the importer / watched-sync dedupe). Newly-inserted numbers are folded back
    // in so two new files sharing a number within one scan don't both insert.
    let involved_series: Vec<String> = parsed_files.iter().map(|(sid, _, _)| sid.clone())
        .collect::<std::collections::HashSet<_>>().into_iter().collect();
    // #203: tuples carry isAnnual — the annual domain is part of numbering identity, so "Annual #1"
    // neither repoints onto nor conflicts with plain "#1". Read via CAST(... AS INTEGER) per the
    // Any-driver bool rule.
    // #255 / #257: and the row's attachment, so a lane's file (a Special's, a collected edition's)
    // dedupes within its lane, and a run file never repoints a lane's row.
    // Item 31: and the row's file, so a row whose file is still on disk is never handed a second copy.
    // (row id, number, isAnnual, attachedVolumeId, filePath)
    type KnownIssue = (String, String, bool, Option<String>, Option<String>);
    let mut series_issue_nums: std::collections::HashMap<String, Vec<KnownIssue>> = std::collections::HashMap::new();
    let mut series_meta_nums: std::collections::HashMap<String, Vec<(String, String, bool)>> = std::collections::HashMap::new();
    // #271: (metadataSource, metadataId, number, main_run) per series, for the main-run guard below.
    let mut series_provider_rows: std::collections::HashMap<String, Vec<(String, String, String, bool)>> = std::collections::HashMap::new();
    if !involved_series.is_empty() {
        // Portable IN (...) list — see the ghost-purge note above on `= ANY($1)`.
        let ph = Db::in_placeholders(1, involved_series.len());
        let sql = format!(r#"SELECT "seriesId", id, number, CAST("isAnnual" AS INTEGER) AS is_annual, "metadataId", "metadataSource", "attachedVolumeId", "filePath" FROM "Issue" WHERE "seriesId" IN ({})"#, ph);
        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
        for sid in &involved_series {
            q = q.bind(sid);
        }
        let rows = q.fetch_all(&db.pool).await.unwrap_or_default();
        for r in rows {
            let sid = r.get::<String, _>("seriesId");
            let row_annual = r.try_get::<i64, _>("is_annual").map(|v| v != 0).unwrap_or(false);
            let row_lane = r.try_get::<Option<String>, _>("attachedVolumeId").unwrap_or(None);
            let main_run = !row_annual && row_lane.is_none();
            let row_file = r.try_get::<Option<String>, _>("filePath").unwrap_or(None);
            series_issue_nums.entry(sid.clone()).or_default()
                .push((r.get::<String, _>("id"), r.get::<String, _>("number"), row_annual, row_lane, row_file));
            // (metadataId, number, isAnnual) per series for the embedded-id conflict check below (#194 (c2)).
            if let Ok(Some(mid)) = r.try_get::<Option<String>, _>("metadataId") {
                if !mid.is_empty() && !mid.starts_with("unmatched") {
                    let source = r.try_get::<Option<String>, _>("metadataSource").unwrap_or(None).unwrap_or_default();
                    series_provider_rows.entry(sid.clone()).or_default().push((source, mid.clone(), r.get::<String, _>("number"), main_run));
                    series_meta_nums.entry(sid).or_default().push((mid, r.get::<String, _>("number"), row_annual));
                }
            }
        }
    }

    // beta.037: a manga series' new files are read in manga mode - the series' own flag, or its
    // library's. Read via CAST(... AS INTEGER) per the Any-driver bool rule.
    let mut manga_series: std::collections::HashSet<String> = std::collections::HashSet::new();
    if !involved_series.is_empty() && !lib_is_manga {
        let sql = format!(r#"SELECT id, CAST("isManga" AS INTEGER) AS is_manga FROM "Series" WHERE id IN ({})"#, Db::in_placeholders(1, involved_series.len()));
        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
        for sid in &involved_series {
            q = q.bind(sid);
        }
        for r in q.fetch_all(&db.pool).await.unwrap_or_default() {
            if r.try_get::<i64, _>("is_manga").is_ok_and(|v| v != 0) {
                manga_series.insert(r.get::<String, _>("id"));
            }
        }
    }

    // GATHER (file I/O): decide repoint-vs-insert and compute page counts for every file BEFORE
    // any transaction opens (invariant above). The dedupe fold-in stays order-dependent: a number
    // gathered earlier in this batch parks in series_issue_nums (with its file) so a later
    // same-number file is left without a row instead of double-inserting or taking the new row over
    // (item 31), even though the INSERT itself flushes later.
    // #203 Phase 1: attachments already on these series, keyed by (series, source, provider volume
    // id). A new annual FILE landing in an attached series binds itself here — same zero-API rule as
    // the fresh-folder restore: the file's own ComicInfo names its volume.
    // #255 / #257: each attachment's kind rides along, and each series' SPECIAL and COLLECTED lanes
    // are kept by name too (with the series name) for the lane name rule — a Special's file carries
    // no Annual token and a collected edition's "Vol. 1" no run marker, so the name (or a Special's
    // embedded volume id) is what tells it apart from the run's same number.
    let mut lane_refs: std::collections::HashMap<String, Vec<crate::attached_volumes::AttachmentNameRef>> = std::collections::HashMap::new();
    let mut local_collected_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut series_names: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let attachments_by_series: std::collections::HashMap<(String, String, String), (String, String)> = {
        let series_ids: Vec<String> = parsed_files.iter().map(|(sid, _, _)| sid.clone())
            .collect::<std::collections::HashSet<_>>().into_iter().collect();
        let mut map = std::collections::HashMap::new();
        if !series_ids.is_empty() {
            let sql = format!(
                r#"SELECT id, "seriesId", "metadataSource", "volumeId", kind, name FROM "AttachedVolume" WHERE "seriesId" IN ({})"#,
                Db::in_placeholders(1, series_ids.len())
            );
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
            for sid in &series_ids { q = q.bind(sid); }
            for r in q.fetch_all(&db.pool).await.unwrap_or_default() {
                let (id, sid, kind) = (r.get::<String, _>("id"), r.get::<String, _>("seriesId"), r.try_get::<String, _>("kind").unwrap_or_else(|_| "ANNUAL".to_string()));
                let source = r.try_get::<String, _>("metadataSource").unwrap_or_else(|_| "COMICVINE".to_string());
                if kind == "SPECIAL" || kind == "COLLECTED" {
                    let name = r.try_get::<Option<String>, _>("name").unwrap_or(None).unwrap_or_default();
                    lane_refs.entry(sid.clone()).or_default().push(crate::attached_volumes::AttachmentNameRef { id: id.clone(), name, kind: kind.clone() });
                }
                if kind == "COLLECTED" && source == "LOCAL" {
                    local_collected_ids.insert(id.clone());
                }
                map.insert((sid, source, r.get::<String, _>("volumeId")), (id, kind));
            }
            if !lane_refs.is_empty() {
                let names: Vec<&String> = lane_refs.keys().collect();
                let sql = format!(r#"SELECT id, name FROM "Series" WHERE id IN ({})"#, Db::in_placeholders(1, names.len()));
                let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
                for sid in names { q = q.bind(sid); }
                for r in q.fetch_all(&db.pool).await.unwrap_or_default() {
                    series_names.insert(r.get::<String, _>("id"), r.get::<String, _>("name"));
                }
            }
        }
        map
    };

    let mut pending_writes: Vec<PendingIssueWrite> = Vec::new();
    let mut copies_left_unlinked = 0usize;
    for (series_id, file, info) in parsed_files {
        let file_name = Path::new(&file).file_name().unwrap_or_default().to_string_lossy().to_string();
        // The folder-derived series name isn't in scope on this path (files landing in EXISTING
        // series); the file's own embedded ComicInfo series tag is the next-best title hint.
        let series_hint = info.as_ref().and_then(|i| i.series.as_deref().map(|s| s.to_string()));
        let manga = lib_is_manga || manga_series.contains(&series_id);
        let (issue_num, is_annual) = descriptor_for_file(info.as_ref(), &file_name, series_hint.as_deref(), manga);
        // #271: a file whose only Annual sign is its <Format> (what an annual row's embed stamps)
        // while its ComicInfo carries a run issue's own id for the same number IS that run issue —
        // a renamed run file must refill its row, not come back as an annual twin beside it.
        let is_annual = is_annual && !(
            annual_by_format_only(info.as_ref().and_then(|i| i.format.as_deref()), info.as_ref().and_then(|i| i.number.as_deref()), &file_name)
                && main_run_holds_issue_id(
                    info.as_ref().map(derive_meta).as_ref()
                        .and_then(|d| d.metadata_issue_id.as_deref().map(|id| (d.metadata_source.as_str(), id))),
                    &issue_num,
                    series_provider_rows.get(&series_id).map(Vec::as_slice).unwrap_or(&[]),
                )
        );
        let embedded_volume = info.as_ref().map(derive_meta).and_then(|d| match (d.metron_id, d.cv_id) {
            (Some(m), _) => Some(("METRON".to_string(), m.to_string())),
            (None, Some(c)) => Some(("COMICVINE".to_string(), c.to_string())),
            _ => None,
        });

        // #255 / #257: one lane rule for every lane kind. A file is a lane's book by the volume id its
        // ComicInfo carries (a Special's), else by its NAME (the lane name rule): "Absolute Batman
        // Ark-M #001 (2026)" is that Special's #1 and "Power Rangers Prime TPB Vol. 001" that
        // collected edition's Vol. 1 — never the run's #1. A Special's number is the file's own when
        // the ComicInfo gives one, else the name rule's; an edition's is the name rule's. The embedded
        // id BINDS a Special's new row (as for annuals: the file's own ids come with it); a Special's
        // file known by its name alone fills the lane's own row for its number, else lands unbound for
        // the lane's name claim — a bound row with no provider id would sit beside the skeleton the
        // lane's sync then creates for it. An edition's book joins its lane at once: the edition's
        // books are its files. An Annual token never hides an edition's name ("X-Men Annuals Vol. 1"),
        // but an annual file is never a Special's.
        // (lane id, number, binds the new row)
        let lane: Option<(String, String, bool)> = embedded_volume.as_ref()
            .filter(|_| !is_annual)
            .and_then(|(source, vol)| attachments_by_series.get(&(series_id.clone(), source.clone(), vol.clone())))
            .filter(|(_, kind)| kind == "SPECIAL")
            .map(|(id, _)| (id.clone(), issue_num.clone(), true))
            .or_else(|| {
                let refs: Vec<crate::attached_volumes::AttachmentNameRef> = lane_refs.get(&series_id)?
                    .iter().filter(|r| !is_annual || r.kind == "COLLECTED").cloned().collect();
                let m = crate::attached_volumes::attachment_for_filename(&file_name, series_names.get(&series_id)?, &refs)?;
                if m.kind == "COLLECTED" {
                    return Some((m.id, m.number, true));
                }
                let has_number = info.as_ref().and_then(|i| i.number.as_deref()).is_some_and(|n| !n.trim().is_empty());
                Some((m.id, if has_number { issue_num.clone() } else { m.number }, false))
            });
        let is_annual = is_annual && lane.is_none();
        let is_lane_row = |att: &Option<String>| att.as_ref().is_some_and(|a| lane_refs.get(&series_id).is_some_and(|refs| refs.iter().any(|r| &r.id == a)));

        // Dedupe against the series' existing issues by number AND annual domain (#203) — a renamed
        // "Batman Annual 001" repoints its annual row, never the plain #1. On a match the file was
        // renamed/moved — repoint the existing row's filePath rather than inserting a second row.
        // A lane's file dedupes within its own lane; any other file never repoints a lane's row.
        let dup: Option<(String, Option<String>)> = series_issue_nums.get(&series_id).and_then(|v| match &lane {
            Some((lane, lane_num, _)) => v.iter()
                .find(|(_, n, _, att, _)| att.as_deref() == Some(lane.as_str()) && crate::metadata::is_same_issue(n, lane_num))
                .map(|(id, _, _, _, f)| (id.clone(), f.clone())),
            None => v.iter()
                .find(|(_, n, ann, att, _)| *ann == is_annual && crate::metadata::is_same_issue(n, &issue_num) && !is_lane_row(att))
                .map(|(id, _, _, _, f)| (id.clone(), f.clone())),
        });
        // Item 31: only a row whose file is gone takes this one (a file renamed on disk). A row whose
        // file is still there keeps it, and this copy stays without a row - two copies of one issue
        // used to trade the row on every scan. Diagnostics' Orphaned Files lists the copy.
        if let Some((_, Some(held))) = &dup {
            if Path::new(held).is_file() {
                copies_left_unlinked += 1;
                log::debug!("[Scanner] {} is another copy of an issue whose file is still on disk ({}) - left without a row.", file, held);
                continue;
            }
        }
        if let Some((eid, _)) = dup {
            // Repointed file: refresh the page count too (a 0-count row may finally have a readable zip).
            let page_count = count_pages_blocking(&file).await;
            pending_writes.push(PendingIssueWrite::Repoint { issue_id: eid, file, page_count });
            continue;
        }

        // Narrative metadata from the file's own ComicInfo (discussion #177) — same as 5A.
        let mut fm = issue_file_meta(info.as_ref());
        let derived = info.as_ref().map(derive_meta);
        let (issue_meta_id, issue_source, issue_match_state) = match &derived {
            Some(d) => match &d.metadata_issue_id {
                // #194 (c2): an embedded id already held by a same-series row with a DIFFERENT
                // number is provably mistagged for one of the two — don't import it; the next
                // sync's number-anchored pairing links this row correctly. #203: a different
                // annual DOMAIN counts as a different number ("#1" vs "Annual #1" can't share an id).
                Some(id) if series_meta_nums.get(&series_id).is_some_and(|v|
                    v.iter().any(|(mid, num, ann)| mid == id && !(crate::metadata::is_same_issue(num, &issue_num) && *ann == is_annual))
                ) => {
                    log::warn!("[Scanner] Embedded issue id {} on \"{}\" conflicts with an existing issue of a different number — ignoring it (issue #194 guard).", id, file_name);
                    (format!("unmatched_{}", Uuid::new_v4()), d.metadata_source.clone(), "UNMATCHED")
                }
                Some(id) => (id.clone(), d.metadata_source.clone(), scanned_issue_match_state(&fm)),
                None => (format!("unmatched_{}", Uuid::new_v4()), d.metadata_source.clone(), "UNMATCHED"),
            },
            None => (format!("unmatched_{}", Uuid::new_v4()), "LOCAL".to_string(), "UNMATCHED"),
        };

        let issue_id = Uuid::new_v4().to_string();
        let page_count = count_pages_blocking(&file).await;
        // An annual file whose embedded volume id names one of this series' attachments joins that
        // lane immediately (see the map above); a lane's file joins its lane when the rule above
        // binds it; everything else stays unattached.
        let attached_volume_id = if is_annual {
            derived.as_ref().and_then(|d| {
                let (source, vol) = if let Some(m) = d.metron_id {
                    ("METRON".to_string(), m.to_string())
                } else {
                    ("COMICVINE".to_string(), d.cv_id?.to_string())
                };
                attachments_by_series.get(&(series_id.clone(), source, vol)).map(|(id, _)| id.clone())
            })
        } else {
            lane.as_ref().filter(|(_, _, binds)| *binds).map(|(lane, _, _)| lane.clone())
        };
        let issue_num = lane.as_ref().map(|(_, n, _)| n.clone()).unwrap_or(issue_num);

        // #257: a LOCAL edition's book takes the identity its lane gives every book — lane and
        // number, stable across a wipe — and a "Vol. N" title unless its ComicInfo has one.
        let local_lane = attached_volume_id.as_ref().filter(|l| local_collected_ids.contains(*l));
        let (issue_meta_id, issue_source, issue_match_state) = match local_lane {
            Some(l) => (format!("local_{}_{}", l, issue_num), "LOCAL".to_string(), "MATCHED"),
            None => (issue_meta_id, issue_source, issue_match_state),
        };
        if local_lane.is_some() && fm.name.as_deref().map(str::trim).unwrap_or("").is_empty() {
            fm.name = Some(format!("Vol. {}", issue_num));
        }
        // Track the number so another file with the same number later in this batch dedupes
        // against it instead of inserting a second row.
        series_issue_nums.entry(series_id.clone()).or_default().push((issue_id.clone(), issue_num.clone(), is_annual, attached_volume_id.clone(), Some(file.clone())));
        pending_writes.push(PendingIssueWrite::Insert(Box::new(NewIssueRow {
            issue_id,
            series_id,
            meta_id: issue_meta_id,
            source: issue_source,
            match_state: issue_match_state,
            number: issue_num,
            is_annual,
            attached_volume_id,
            file,
            page_count,
            fm,
        })));
    }

    if copies_left_unlinked > 0 {
        log::info!(
            "[Scanner] {} file(s) left without a row: each is another copy of an issue whose file is still on disk. Diagnostics -> Orphaned Files lists them.",
            copies_left_unlinked
        );
    }

    // FLUSH in short chunked transactions (invariant above: no file I/O from here to commit).
    for chunk in pending_writes.chunks(WRITE_CHUNK) {
        let mut tx = match db.pool.begin().await {
            Ok(t) => t,
            Err(e) => {
                log::error!("[Scanner Debug] Failed to open 5B write transaction: {:?}", e);
                continue;
            }
        };
        let mut chunk_inserted = 0;
        let mut broken = false;
        for write in chunk {
            match write {
                PendingIssueWrite::Repoint { issue_id, file, page_count } => {
                    // Issue.fileAddedAt (#206 follow-up): a placeholder the scan fills is an
                    // arrival; a matched file renamed on disk (the ghost pass nulled its path)
                    // keeps its stamp.
                    match in_savepoint!(tx, |c| sqlx::query(sqlx::AssertSqlSafe(format!(
                        r#"UPDATE "Issue" SET "filePath"=$1, status='DOWNLOADED',
                               "pageCount"=CASE WHEN $2 > 0 THEN $2 ELSE "pageCount" END,
                               {stamp},
                               "updatedAt"={now} WHERE id=$3"#,
                        stamp = crate::file_added::rescan_set(&db),
                        now = db.now_expr()
                    )))
                    .bind(file).bind(*page_count).bind(issue_id).execute(c))
                    {
                        Some(Ok(_)) => {}
                        Some(Err(e)) => log::error!("[Scanner Debug] Failed to repoint existing issue {}: {:?}", file, e),
                        None => { broken = true; break; }
                    }
                }
                PendingIssueWrite::Insert(row) => {
                    match in_savepoint!(tx, |c| exec_issue_insert(c, &db, row)) {
                        Some(Ok(())) => chunk_inserted += 1,
                        Some(Err(e)) => log::error!("[Scanner Debug] Failed to append issue {}: {:?}", row.file, e),
                        None => { broken = true; break; }
                    }
                }
            }
        }
        if broken {
            crate::db::abandon_chunk(tx, "Adding new files to existing series", chunk.len()).await;
            continue;
        }
        match tx.commit().await {
            Ok(()) => issues_inserted += chunk_inserted,
            Err(e) => log::error!("[Scanner Debug] 5B chunk commit failed — {} write(s) deferred to the next scan: {:?}", chunk.len(), e),
        }
    }

    // ---------------------------------------------------------
    // 5C. COVER BACKFILL → give cover-less series a real first-page cover
    // ---------------------------------------------------------
    // Unmatched / un-synced series never reach the provider sync's resolve_cover, so they'd otherwise
    // show the placeholder. Pull the first page of their first main-run archive (never an annual's,
    // #237 — see folder_run_witness) into <folder>/cover.<ext>.
    // Idempotent + cheap on re-scans: skips series that already have a coverUrl or a custom cover.
    let cover_source = sqlx::query_scalar::<_, String>(r#"SELECT value FROM "SystemSetting" WHERE key = 'cover_source'"#)
        .fetch_optional(&db.pool).await.ok().flatten().unwrap_or_else(|| "metadata".to_string());

    if cover_source != "metadata_only" {
        let cover_targets = sqlx::query(
            r#"SELECT id, "folderPath" FROM "Series"
               WHERE "libraryId" = $1 AND "hasCustomCover" = false
                 AND ("coverUrl" IS NULL OR "coverUrl" = '')"#,
        )
        .bind(&library_id)
        .fetch_all(&db.pool)
        .await
        .unwrap_or_default();

        if !cover_targets.is_empty() {
            log::info!("[Cover] Backfilling covers for {} series without one.", cover_targets.len());
            let cover_sem = Arc::new(Semaphore::new(cfg.scan_workers));
            let mut cover_set: JoinSet<Option<(String, String)>> = JoinSet::new();
            for row in cover_targets {
                let id: String = row.get("id");
                let folder: String = row.get("folderPath");
                let sem = cover_sem.clone();
                cover_set.spawn(async move {
                    let _permit = sem.acquire_owned().await.ok();
                    tokio::task::spawn_blocking(move || {
                        backfill_folder_cover(Path::new(&folder)).map(|url| (id, url))
                    })
                    .await
                    .ok()
                    .flatten()
                });
            }
            // GATHER the rendered covers, then FLUSH the URL updates in chunked transactions
            // (the renders above are the file I/O — none of it happens inside a transaction).
            let mut cover_updates: Vec<(String, String)> = Vec::new();
            while let Some(res) = cover_set.join_next().await {
                if let Ok(Some(pair)) = res { cover_updates.push(pair); }
            }
            let mut covered = 0;
            for chunk in cover_updates.chunks(WRITE_CHUNK) {
                let Some(mut tx) = begin_write_tx(&db, "5C cover").await else { continue };
                let mut n = 0;
                let mut broken = false;
                for (id, url) in chunk {
                    match in_savepoint!(tx, |c| sqlx::query(r#"UPDATE "Series" SET "coverUrl" = $1 WHERE id = $2"#)
                        .bind(url).bind(id).execute(c))
                    {
                        Some(Ok(_)) => n += 1,
                        Some(Err(_)) => {}
                        None => { broken = true; break; }
                    }
                }
                if broken {
                    crate::db::abandon_chunk(tx, "The cover backfill", chunk.len()).await;
                    continue;
                }
                if tx.commit().await.is_ok() { covered += n; }
            }
            if covered > 0 { log::info!("[Cover] Backfilled {} archive cover(s).", covered); }
        }
    }

    // ---------------------------------------------------------
    // 5D. PAGE-COUNT BACKFILL → heal rows indexed before pageCount was written
    // ---------------------------------------------------------
    // OPDS-PSE clients read Issue.pageCount as pse:count; rows scanned before the engine wrote it
    // (or whose archive was a RAR at the time) sit at 0 and render as unopenable "0 pages" books.
    // Bounded-parallel recount of this library's 0-count file-backed issues. Cheap on re-scans:
    // only rows still at 0 are touched, and counting reads just the zip central directory.
    let zero_rows = sqlx::query(
        r#"SELECT i.id, i."filePath" FROM "Issue" i
           JOIN "Series" s ON i."seriesId" = s.id
           WHERE s."libraryId" = $1 AND i."pageCount" = 0 AND i."filePath" IS NOT NULL"#,
    )
    .bind(&library_id)
    .fetch_all(&db.pool)
    .await
    .unwrap_or_default();

    if !zero_rows.is_empty() {
        log::info!("[Scan] Backfilling page counts for {} issue(s) with none recorded.", zero_rows.len());
        let count_sem = Arc::new(Semaphore::new(cfg.scan_workers));
        let mut count_set: JoinSet<(String, Option<i32>)> = JoinSet::new();
        for row in zero_rows {
            let id: String = row.get("id");
            let file_path: String = row.get("filePath");
            let sem = count_sem.clone();
            count_set.spawn(async move {
                let _permit = sem.acquire_owned().await.ok();
                // count_archive_pages, not count_zip_pages: this backfill is what heals RAR
                // libraries scanned by pre-native-reading builds (the Panels "0 pages" fix).
                let count = tokio::task::spawn_blocking(move || {
                    crate::converter::count_archive_pages(Path::new(&file_path))
                })
                .await
                .ok()
                .flatten();
                (id, count)
            });
        }
        // GATHER counts (the archive reads above), then FLUSH in chunked transactions.
        let mut count_updates: Vec<(String, i32)> = Vec::new();
        while let Some(res) = count_set.join_next().await {
            if let Ok((id, Some(count))) = res {
                if count > 0 { count_updates.push((id, count)); }
            }
        }
        let mut backfilled = 0;
        for chunk in count_updates.chunks(WRITE_CHUNK) {
            let Some(mut tx) = begin_write_tx(&db, "5D page-count").await else { continue };
            let mut n = 0;
            let mut broken = false;
            for (id, count) in chunk {
                match in_savepoint!(tx, |c| sqlx::query(r#"UPDATE "Issue" SET "pageCount" = $1 WHERE id = $2"#)
                    .bind(count).bind(id).execute(c))
                {
                    Some(Ok(_)) => n += 1,
                    Some(Err(_)) => {}
                    None => { broken = true; break; }
                }
            }
            if broken {
                crate::db::abandon_chunk(tx, "The page-count backfill", chunk.len()).await;
                continue;
            }
            if tx.commit().await.is_ok() { backfilled += n; }
        }
        if backfilled > 0 { log::info!("[Scan] Backfilled page counts for {} issue(s).", backfilled); }
    }

    // ---------------------------------------------------------
    // 5E. SERIES GENRES FROM FILES (discussion #182 — local-first ingest)
    // ---------------------------------------------------------
    // The series-level genres column previously only ever came from a provider sync. A tagged
    // library already carries genres per issue (ComicInfo <Genre>), so blank series columns fill
    // with the DISTINCT union of their own issues' genres — fill-blank only; a provider or manual
    // value always wins. Without this, the sync's new file-completeness skip would leave tagged
    // libraries without series genres forever.
    let genre_rows = sqlx::query(
        r#"SELECT s.id AS sid, i.genres AS g FROM "Issue" i
           JOIN "Series" s ON i."seriesId" = s.id
           WHERE s."libraryId" = $1 AND (s.genres IS NULL OR s.genres = '' OR s.genres = '[]')
             AND i.genres IS NOT NULL AND i.genres <> '[]'"#,
    )
    .bind(&library_id)
    .fetch_all(&db.pool)
    .await
    .unwrap_or_default();

    if !genre_rows.is_empty() {
        let mut per_series: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
        for row in &genre_rows {
            let sid: String = row.get("sid");
            let g: String = row.try_get("g").unwrap_or_default();
            if let Ok(list) = serde_json::from_str::<Vec<String>>(&g) {
                let bucket = per_series.entry(sid).or_default();
                for genre in list {
                    let t = genre.trim().to_string();
                    if !t.is_empty() && !bucket.iter().any(|x| x == &t) {
                        bucket.push(t);
                    }
                }
            }
        }
        let genre_updates: Vec<(String, String)> = per_series.into_iter()
            .filter(|(_, genres)| !genres.is_empty())
            .filter_map(|(sid, genres)| serde_json::to_string(&genres).ok().map(|json| (json, sid)))
            .collect();
        let mut genre_filled = 0;
        for chunk in genre_updates.chunks(WRITE_CHUNK) {
            let Some(mut tx) = begin_write_tx(&db, "5E genres").await else { continue };
            let mut n = 0;
            let mut broken = false;
            for (json, sid) in chunk {
                // Blank-guard re-checked in the UPDATE — a concurrent sync writing real provider
                // genres between our SELECT and now must not be clobbered.
                match in_savepoint!(tx, |c| sqlx::query(r#"UPDATE "Series" SET genres = $1 WHERE id = $2 AND (genres IS NULL OR genres = '' OR genres = '[]')"#)
                    .bind(json).bind(sid).execute(c))
                {
                    Some(Ok(_)) => n += 1,
                    Some(Err(_)) => {}
                    None => { broken = true; break; }
                }
            }
            if broken {
                crate::db::abandon_chunk(tx, "The series genres fill", chunk.len()).await;
                continue;
            }
            if tx.commit().await.is_ok() { genre_filled += n; }
        }
        if genre_filled > 0 { log::info!("[Scan] Filled series genres from file metadata for {} series.", genre_filled); }
    }

    // ---------------------------------------------------------
    // 5F. SERIES.JSON FILL-BLANKS FOR EXISTING SERIES (discussion #182 — local-first ingest)
    // ---------------------------------------------------------
    // The series INSERT above is ON CONFLICT DO NOTHING and 5B never touches an existing parent
    // Series row, so a series.json edited (or added) AFTER first index never re-flowed — the only
    // recourse was delete-and-rescan. Fill-only: blanks fill from the folder's series.json; any
    // existing value (provider, manual, or first-scan) always wins, so this can never clobber.
    let blank_series = sqlx::query(
        r#"SELECT id, "folderPath" FROM "Series"
           WHERE "libraryId" = $1 AND "folderPath" IS NOT NULL AND "folderPath" <> ''
             AND (description IS NULL OR description = ''
                  OR status IS NULL OR status = ''
                  OR "bookType" IS NULL OR "bookType" = ''
                  OR publisher IS NULL OR publisher = '' OR publisher = 'Other'
                  OR year IS NULL OR year = 0)"#,
    )
    .bind(&library_id)
    .fetch_all(&db.pool)
    .await
    .unwrap_or_default();

    if !blank_series.is_empty() {
        // Bounded-parallel series.json reads (tiny files, but the library may sit on a network
        // mount); series without one drop out here at the cost of a single failed open each.
        let sj_sem = Arc::new(Semaphore::new(cfg.scan_workers));
        let mut sj_set: JoinSet<Option<(String, SeriesJsonInfo)>> = JoinSet::new();
        for row in blank_series {
            let id: String = row.get("id");
            let folder: String = row.get("folderPath");
            let sem = sj_sem.clone();
            sj_set.spawn(async move {
                let _permit = sem.acquire_owned().await.ok();
                tokio::task::spawn_blocking(move || read_series_json(Path::new(&folder)).map(|sj| (id, sj)))
                    .await
                    .ok()
                    .flatten()
            });
        }
        // GATHER the series.json reads (network-mount I/O above), then FLUSH chunked.
        let mut sj_updates: Vec<(String, SeriesJsonInfo)> = Vec::new();
        while let Some(res) = sj_set.join_next().await {
            let Ok(Some((sid, sj))) = res else { continue };
            if sj.description.is_none() && sj.status.is_none() && sj.booktype.is_none()
                && sj.publisher.is_none() && sj.year.is_none()
            {
                continue;
            }
            sj_updates.push((sid, sj));
        }
        let mut sj_filled = 0;
        for chunk in sj_updates.chunks(WRITE_CHUNK) {
            let Some(mut tx) = begin_write_tx(&db, "5F series.json").await else { continue };
            let mut n = 0;
            let mut broken = false;
            for (sid, sj) in chunk {
                // Per-column blank guards live in the UPDATE itself (same reasoning as 5E), so a
                // concurrent provider sync writing a real value between our SELECT and now can't be
                // clobbered.
                match in_savepoint!(tx, |c| sqlx::query(sqlx::AssertSqlSafe(series_json_fill_blanks_sql()))
                .bind(&sj.description)
                .bind(&sj.status)
                .bind(&sj.booktype)
                .bind(crate::book_type::source_for(sj.booktype.as_deref(), "SERIES_JSON"))
                .bind(&sj.publisher)
                .bind(sj.year)
                .bind(sid)
                .execute(c))
                {
                    Some(Ok(_)) => n += 1,
                    Some(Err(e)) => log::warn!("[Scan] 5F series.json fill failed for series {}: {}", sid, e),
                    None => { broken = true; break; }
                }
            }
            if broken {
                crate::db::abandon_chunk(tx, "The series.json fill", chunk.len()).await;
                continue;
            }
            match tx.commit().await {
                Ok(_) => sj_filled += n,
                Err(e) => log::warn!("[Scan] 5F series.json fill: commit failed, {} update(s) lost: {}", n, e),
            }
        }
        if sj_filled > 0 { log::info!("[Scan] Re-flowed series.json fields into {} existing series (fill-blank only).", sj_filled); }
    }

    // ---------------------------------------------------------
    // 5J. RESTORE ATTACHED VOLUMES FOR EXISTING SERIES (#203 Phase 1 — zero-API restore)
    // ---------------------------------------------------------
    // 5A restores attachments for folders indexed fresh; this covers the series that were ALREADY
    // in the DB when their series.json arrived (a restored backup, a library copied in alongside an
    // existing install). Deliberately narrow: only series that hold an unattached annual FILE and
    // own no attachment at all — for everyone else this query returns nothing and costs one scan.
    let restore_candidates = sqlx::query(
        r#"SELECT DISTINCT s.id, s."folderPath" FROM "Series" s
           JOIN "Issue" i ON i."seriesId" = s.id AND i."isAnnual" = true AND i."attachedVolumeId" IS NULL
                             AND i."filePath" IS NOT NULL AND i."filePath" <> ''
           WHERE s."libraryId" = $1 AND s."folderPath" IS NOT NULL AND s."folderPath" <> ''
             AND NOT EXISTS (SELECT 1 FROM "AttachedVolume" av WHERE av."seriesId" = s.id)"#,
    )
    .bind(&library_id)
    .fetch_all(&db.pool)
    .await
    .unwrap_or_default();

    for row in restore_candidates {
        let series_id: String = row.get("id");
        let folder: String = row.get("folderPath");
        let seeds = match tokio::task::spawn_blocking(move || read_series_json(Path::new(&folder))).await {
            Ok(Some(sj)) if !sj.attached_volumes.is_empty() => sj.attached_volumes,
            _ => continue,
        };

        let mut by_volume: std::collections::HashMap<(String, String), String> = std::collections::HashMap::new();
        for seed in &seeds {
            let attachment_id = Uuid::new_v4().to_string();
            if sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name, "startYear", "issueCount", retained, "createdAt", "updatedAt")
                   VALUES ($1, $2, $3, $4, $5, $6, $7, 0, {retained}, {now}, {now})
                   ON CONFLICT DO NOTHING"#,
                // #239: a literal, not a bind — the Any driver has no portable boolean bind.
                retained = if seed.retained { "true" } else { "false" },
                now = db.now_expr()
            )))
            .bind(&attachment_id)
            .bind(&series_id)
            .bind(&seed.source)
            .bind(&seed.volume_id)
            .bind(&seed.kind)
            .bind(&seed.name)
            .bind(seed.start_year)
            .execute(&db.pool)
            .await
            .is_ok()
            {
                by_volume.insert((seed.source.clone(), seed.volume_id.clone()), attachment_id);
            }
        }
        if by_volume.is_empty() {
            continue;
        }

        // Each unattached annual file names its own volume in its ComicInfo — that's the link.
        let annual_rows = sqlx::query(
            r#"SELECT id, "filePath" FROM "Issue" WHERE "seriesId" = $1 AND "isAnnual" = true AND "attachedVolumeId" IS NULL AND "filePath" IS NOT NULL AND "filePath" <> ''"#,
        )
        .bind(&series_id)
        .fetch_all(&db.pool)
        .await
        .unwrap_or_default();

        let mut linked = 0;
        for ar in annual_rows {
            let issue_id: String = ar.get("id");
            let file: String = ar.get("filePath");
            let info = tokio::task::spawn_blocking(move || parse_comic_info(Path::new(&file))).await.unwrap_or(None);
            let Some(d) = info.as_ref().map(derive_meta) else { continue };
            let key = if let Some(m) = d.metron_id {
                ("METRON".to_string(), m.to_string())
            } else if let Some(c) = d.cv_id {
                ("COMICVINE".to_string(), c.to_string())
            } else {
                continue;
            };
            let Some(attachment_id) = by_volume.get(&key) else { continue };
            if sqlx::query(r#"UPDATE "Issue" SET "attachedVolumeId" = $1 WHERE id = $2"#)
                .bind(attachment_id)
                .bind(&issue_id)
                .execute(&db.pool)
                .await
                .is_ok()
            {
                linked += 1;
            }
        }
        log::info!(
            "[Scan] Restored {} attached volume(s) and re-linked {} annual file(s) from series.json (no provider calls).",
            by_volume.len(), linked
        );
    }

    // ---------------------------------------------------------
    // 5K. HEAL ATTACHED-LANE TWINS (#203 — the beta.010 regression, anacronismo 2026-09-10)
    // ---------------------------------------------------------
    // The Node series-page sync keyed an attached lane's rows by their lane but the folder's files
    // by their filename, so every visit after an attach created a second, unmatched row for the
    // SAME path ("38 local annual files still unattached"; Diagnostics listing one path twice).
    // The route now matches by path and heals its own series on the next visit; this pass heals the
    // whole library in one scan, so nobody has to open every series to get clean.
    match sqlx::query(attached_twin_heal_sql()).bind(&library_id).execute(&db.pool).await {
        Ok(r) if r.rows_affected() > 0 => {
            log::info!("[Scan] Healed {} attached-lane twin row(s): unattached rows that shared a file with an attached row (#203, beta.010 regression).", r.rows_affected());
        }
        Ok(_) => {}
        Err(e) => log::warn!("[Scan] Attached-lane twin heal failed: {:?}", e),
    }

    // ---------------------------------------------------------
    // 5L. GIVE SPLIT FILES BACK TO THE RUN (#271, anacronismo 2026-11-06)
    // ---------------------------------------------------------
    // A run file that came back from a rename as an unattached ANNUAL row — carrying the run issue's
    // own provider id — left the run's row WANTED beside it. Each such pair is merged back onto the
    // run's row (see repair_main_run_splits); the 5B guard keeps new ones from forming.
    let repaired = repair_main_run_splits(&db, &library_id).await;
    if !repaired.is_empty() {
        log::info!("[Scan] Gave {} file(s) back to the run's own issues from annual twins (#271).", repaired.len());
        reembed_repaired(&db, repaired).await;
    }

    // ---------------------------------------------------------
    // 5G. RE-STAMP CREDIT-COMPLETE ISSUES (discussion #182 — local-first ingest)
    // ---------------------------------------------------------
    // Libraries scanned by pre-beta.090 builds carry issues whose ComicInfo credits already sit in
    // the DB but whose matchState stayed MATCHED — so opening each one still costs a provider call
    // and the file-complete sync skip never engages. Promote them the way today's scan would have
    // (scanned_issue_match_state): a real provider id + creative credits = enrichment-complete.
    match sqlx::query(restamp_credit_complete_sql())
        .bind(&library_id)
        .execute(&db.pool)
        .await
    {
        Ok(r) if r.rows_affected() > 0 => {
            log::info!("[Scan] Re-stamped {} credit-complete issue(s) to DEEP_SYNCED (no provider call needed on open).", r.rows_affected());
        }
        Ok(_) => {}
        Err(e) => log::warn!("[Scan] Credit-complete re-stamp failed: {:?}", e),
    }

    // ---------------------------------------------------------
    // 5H. COMICINFO SERIES DEFAULTS FROM FILES (#199 read-side)
    // ---------------------------------------------------------
    // The #199 series-wide ComicInfo defaults (imprint, ageRating, tags, credits-only-on-series, …)
    // are embedded into every issue's ComicInfo.xml by the writer but previously had no read path —
    // a DB wipe/rebuild lost them and pre-tagged foreign libraries never contributed them. The
    // fields are series-wide by definition, so ONE file speaks for the series: read one file-backed
    // issue's ComicInfo per candidate series (bounded-parallel, one small archive entry each) and
    // fill BLANK columns only — a provider, manual, or earlier value always wins.
    let ci_candidates = sqlx::query(sqlx::AssertSqlSafe(comicinfo_defaults_candidates_sql()))
        .bind(&library_id)
        .fetch_all(&db.pool)
        .await
        .unwrap_or_default();

    if !ci_candidates.is_empty() {
        let ci_sem = Arc::new(Semaphore::new(cfg.scan_workers));
        let mut ci_set: JoinSet<Option<(String, ComicInfoSeriesDefaults)>> = JoinSet::new();
        for row in ci_candidates {
            let sid: String = row.get("sid");
            let Some(fp) = row.try_get::<Option<String>, _>("fp").unwrap_or(None) else { continue };
            let sem = ci_sem.clone();
            ci_set.spawn(async move {
                let _permit = sem.acquire_owned().await.ok();
                tokio::task::spawn_blocking(move || {
                    parse_comic_info(Path::new(&fp)).map(|info| (sid, comicinfo_series_defaults(&info)))
                })
                .await
                .ok()
                .flatten()
            });
        }
        // GATHER the archive reads, then FLUSH chunked (the 5F pattern).
        let mut ci_updates: Vec<(String, ComicInfoSeriesDefaults)> = Vec::new();
        while let Some(res) = ci_set.join_next().await {
            let Ok(Some((sid, d))) = res else { continue };
            if d.has_any() {
                ci_updates.push((sid, d));
            }
        }
        let mut ci_filled = 0;
        for chunk in ci_updates.chunks(WRITE_CHUNK) {
            let Some(mut tx) = begin_write_tx(&db, "5H comicinfo defaults").await else { continue };
            let mut n = 0;
            let mut broken = false;
            for (sid, d) in chunk {
                let bw = match d.black_and_white { Some(true) => "true", Some(false) => "false", None => "NULL" };
                match in_savepoint!(tx, |c| sqlx::query(sqlx::AssertSqlSafe(comicinfo_defaults_fill_sql(bw)))
                    .bind(&d.imprint)
                    .bind(&d.tags_json)
                    .bind(&d.format)
                    .bind(&d.language_iso)
                    .bind(&d.age_rating)
                    .bind(d.community_rating)
                    .bind(&d.gtin)
                    .bind(&d.notes)
                    .bind(&d.scan_information)
                    .bind(&d.review)
                    .bind(&d.main_character_or_team)
                    .bind(&d.alternate_series)
                    .bind(&d.alternate_number)
                    .bind(d.alternate_count)
                    .bind(&d.story_arc_number)
                    .bind(&d.inker_json)
                    .bind(&d.editor_json)
                    .bind(&d.translator_json)
                    .bind(d.book_type)
                    .bind(crate::book_type::source_for(d.book_type, "FILE"))
                    .bind(sid)
                    .execute(c))
                {
                    Some(Ok(_)) => n += 1,
                    Some(Err(e)) => log::warn!("[Scan] 5H ComicInfo defaults fill failed for series {}: {}", sid, e),
                    None => { broken = true; break; }
                }
            }
            if broken {
                crate::db::abandon_chunk(tx, "The ComicInfo series defaults fill", chunk.len()).await;
                continue;
            }
            match tx.commit().await {
                Ok(_) => ci_filled += n,
                Err(e) => log::warn!("[Scan] 5H ComicInfo defaults fill: commit failed, {} update(s) lost: {}", n, e),
            }
        }
        if ci_filled > 0 {
            log::info!("[Scan] Filled series ComicInfo defaults from file metadata for {} series (fill-blank only, #199).", ci_filled);
        }
    }

    // ---------------------------------------------------------
    // 5I. BARE-ROW NARRATIVE READ-BACK (#203 field report)
    // ---------------------------------------------------------
    let healed = heal_bare_issue_rows(&db, &library_id, cfg.scan_workers).await;
    if healed > 0 {
        log::info!("[Scan] Read ComicInfo back into {} bare issue row(s) (fill-blank only, #203).", healed);
    }

    // A big scan appends thousands of WAL frames; SQLite's passive auto-checkpoint often can't
    // drain them while the Node app keeps read snapshots open, and every reader slows as the WAL
    // grows (issue #183). Reclaim it now that the write burst is over. TRUNCATE waits on the
    // busy_timeout for stragglers and simply reports SQLITE_BUSY if readers won't yield — purely
    // opportunistic, so failure is logged and ignored.
    if db.dialect == Dialect::Sqlite {
        match sqlx::query("PRAGMA wal_checkpoint(TRUNCATE);").execute(&db.pool).await {
            Ok(_) => log::debug!("[Scan] WAL checkpoint (TRUNCATE) completed."),
            Err(e) => log::debug!("[Scan] WAL checkpoint skipped (readers active?): {:?}", e),
        }
    }

    let duration = start_time.elapsed();
    log::info!(
        "⚡ Scan complete in {:?}! Added {} Series and {} Issues.",
        duration, series_inserted, issues_inserted
    );

    Ok(())
}

async fn delete_issue(db: &Db, issue_id: &str) {
    if let Err(e) = sqlx::query(r#"DELETE FROM "ReadProgress" WHERE "issueId" = $1"#)
        .bind(issue_id)
        .execute(&db.pool)
        .await
    {
        log::error!("[Scanner Debug] Error deleting ReadProgress for {}: {:?}", issue_id, e);
    }
    if let Err(e) = sqlx::query(r#"DELETE FROM "Issue" WHERE id = $1"#)
        .bind(issue_id)
        .execute(&db.pool)
        .await
    {
        log::error!("[Scanner Debug] Error deleting ghost issue {}: {:?}", issue_id, e);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // #282: while rayon's shared pool was busy, the disk walk came back empty and a scan found no new
    // files ("Disk scan found 0 new folder(s)...").
    #[test]
    fn the_disk_step_finds_every_archive_while_the_pool_is_busy() {
        use crate::walk::test_support::{busy_pool, file_names, walk_tree};
        let root = walk_tree();
        let path = root.to_string_lossy().to_string();
        let found = busy_pool(|| comic_files_on_disk(&path, &["cbz", "cbr", "zip"]));
        assert_eq!(file_names(found), ["a.cbz", "b.cbr", "c.zip"], "notes.txt and the hidden folder left out");
        let _ = std::fs::remove_dir_all(&root);
    }

    // ==== #203 Phase 1: attached volumes — the zero-API restore reads its own namespaced block. ====

    #[test]
    fn parse_series_json_reads_the_omnibus_attached_volumes_block() {
        let content = r#"{
            "version": "1.0.2",
            "metadata": { "name": "Batman", "comicid": 42821, "year": 2011 },
            "omnibus": { "attached_volumes": [
                { "source": "COMICVINE", "volume_id": "49197", "kind": "ANNUAL", "name": "Batman Annual", "start_year": 2012 },
                { "source": "METRON", "volume_id": 7788, "kind": "ANNUAL" }
            ] }
        }"#;
        let sj = parse_series_json(content).expect("parses");
        assert_eq!(sj.comicid, Some(42821));
        assert_eq!(sj.attached_volumes.len(), 2);
        assert_eq!(sj.attached_volumes[0].source, "COMICVINE");
        assert_eq!(sj.attached_volumes[0].volume_id, "49197");
        assert_eq!(sj.attached_volumes[0].start_year, Some(2012));
        // A numeric volume_id and the defaulted kind/source still restore.
        assert_eq!(sj.attached_volumes[1].volume_id, "7788");
        assert_eq!(sj.attached_volumes[1].kind, "ANNUAL");
        assert!(sj.attached_volumes[1].name.is_none());
    }

    #[test]
    fn parse_series_json_without_our_block_is_unchanged() {
        // A Mylar-written file has no "omnibus" key — it must still parse, with zero attachments.
        let content = r#"{"version":"1.0.2","metadata":{"name":"Batman","comicid":42821}}"#;
        let sj = parse_series_json(content).expect("parses");
        assert!(sj.attached_volumes.is_empty());
        // Neither does a malformed block cost us the rest of the file.
        let junk = r#"{"version":"1.0.2","metadata":{"name":"Batman"},"omnibus":{"attached_volumes":"nope"}}"#;
        assert!(parse_series_json(junk).expect("parses").attached_volumes.is_empty());
    }

    #[test]
    fn parse_series_json_skips_a_booktype_marked_as_our_guess() {
        // Our writer's "Print" default for an unclassified series: never read back, or it would
        // fill the blank bookType for good before a real source (Format tag, Metron) gets the chance.
        let guessed = r#"{"version":"1.0.2","metadata":{"name":"Saga","booktype":"Print"},"omnibus":{"booktype_guessed":true}}"#;
        assert!(parse_series_json(guessed).expect("parses").booktype.is_none());
        // Our own file with a real bookType, and a foreign file (no mark), keep theirs.
        let real = r#"{"version":"1.0.2","metadata":{"name":"Saga","booktype":"TPB"},"omnibus":{"attached_volumes":[]}}"#;
        assert_eq!(parse_series_json(real).expect("parses").booktype.as_deref(), Some("TPB"));
        let mylar = r#"{"version":"1.0.2","metadata":{"name":"Saga","booktype":"Print"}}"#;
        assert_eq!(parse_series_json(mylar).expect("parses").booktype.as_deref(), Some("Print"));
    }

    #[test]
    fn folder_identity_never_comes_from_an_annual_while_a_main_run_file_exists() {
        // The annual sorts first and its ComicInfo names the ATTACHED volume (49197). Reading the
        // folder's identity from it would re-point "Batman (2011)" at the annual volume.
        let files = vec![
            "/c/Batman/Batman Annual 001.cbz".to_string(),
            "/c/Batman/Batman 001.cbz".to_string(),
        ];
        let infos = vec![
            Some(ScanComicInfo { series: Some("Batman".into()), format: Some("Annual".into()), comic_vine_volume_id: Some("49197".into()), ..Default::default() }),
            Some(ScanComicInfo { series: Some("Batman".into()), comic_vine_volume_id: Some("42821".into()), ..Default::default() }),
        ];
        let picked = identity_info(&files, &infos).expect("an identity witness");
        assert_eq!(picked.comic_vine_volume_id.as_deref(), Some("42821"));

        // An all-annual folder has no main run to prefer — it speaks for itself.
        let only_annual = vec![files[0].clone()];
        let only_annual_infos = vec![Some(ScanComicInfo {
            series: Some("Batman".into()),
            format: Some("Annual".into()),
            comic_vine_volume_id: Some("49197".into()),
            ..Default::default()
        })];
        assert_eq!(
            identity_info(&only_annual, &only_annual_infos).and_then(|i| i.comic_vine_volume_id.as_deref()),
            Some("49197")
        );
    }

    /// A CBZ whose one page holds `page` (nothing on these paths decodes it) plus an optional ComicInfo.
    fn write_test_cbz(path: &Path, page: &[u8], comic_info: Option<&str>) {
        use std::io::Write as _;
        let f = File::create(path).expect("create fixture cbz");
        let mut zw = zip::ZipWriter::new(f);
        if let Some(xml) = comic_info {
            zw.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(xml.as_bytes()).unwrap();
        }
        zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
        zw.write_all(page).unwrap();
        zw.finish().unwrap();
    }

    /// #237's folder: ComicVine names the annual volume without "The", so Mylar's annual file sorts
    /// FIRST; a '96-style one-off (no Annual token in its name) sorts before the run's #1 too.
    fn asm_folder_with_annuals_first() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("omnibus_run_witness_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create fixture folder");
        write_test_cbz(&dir.join("Amazing Spider-Man Annual 001 (2026).cbz"), b"ANNUAL",
            Some("<ComicInfo><Number>1</Number><Format>Annual</Format><ComicVineVolumeId>170303</ComicVineVolumeId></ComicInfo>"));
        write_test_cbz(&dir.join("The Amazing Spider-Man '96 001 (1996).cbz"), b"ONEOFF",
            Some("<ComicInfo><Number>1</Number><Format>Annual</Format><ComicVineVolumeId>60436</ComicVineVolumeId></ComicInfo>"));
        write_test_cbz(&dir.join("The Amazing Spider-Man 001 (2025).cbz"), b"MAIN",
            Some("<ComicInfo><Number>1</Number><ComicVineVolumeId>163325</ComicVineVolumeId></ComicInfo>"));
        write_test_cbz(&dir.join("The Amazing Spider-Man 002 (2025).cbz"), b"MAIN2", None);
        std::fs::write(dir.join("notes.txt"), b"not a comic").unwrap();
        dir
    }

    #[test]
    fn folder_run_witness_skips_annuals_by_name_and_by_comicinfo() {
        let dir = asm_folder_with_annuals_first();
        let (path, info) = folder_run_witness(&dir).expect("a witness");
        assert_eq!(path.file_name().unwrap().to_string_lossy(), "The Amazing Spider-Man 001 (2025).cbz");
        assert_eq!(info.and_then(|i| i.comic_vine_volume_id), Some("163325".to_string()));

        // A folder of nothing but annuals has no run to prefer — it speaks for itself.
        let only = std::env::temp_dir().join(format!("omnibus_run_witness_only_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&only).unwrap();
        write_test_cbz(&only.join("Batman Annual 002 (2013).cbz"), b"A2", None);
        write_test_cbz(&only.join("Batman Annual 001 (2012).cbz"), b"A1", None);
        let (path, _) = folder_run_witness(&only).expect("a witness");
        assert_eq!(path.file_name().unwrap().to_string_lossy(), "Batman Annual 001 (2012).cbz");

        // No comics at all → no witness.
        let empty = std::env::temp_dir().join(format!("omnibus_run_witness_empty_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::write(empty.join("cover.jpg"), b"x").unwrap();
        assert!(folder_run_witness(&empty).is_none());

        for d in [dir, only, empty] { let _ = std::fs::remove_dir_all(d); }
    }

    #[test]
    fn cover_backfill_takes_the_runs_first_page_never_an_annuals() {
        // #237: the series wore its annual's cover in the library grid.
        let dir = asm_folder_with_annuals_first();
        let url = backfill_folder_cover(&dir).expect("a cover");
        assert_eq!(std::fs::read(dir.join("cover.jpg")).unwrap(), b"MAIN");
        assert!(url.starts_with("/api/library/cover?path="), "{url}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unmatched_sweep_evidence_never_comes_from_an_annual() {
        // The annual's ComicInfo names the ANNUAL volume (that's how #203 restores the link), so
        // reading the folder's identity from it would match "The Amazing Spider-Man (2025)" to
        // "Amazing Spider-Man Annual". allow_api = false: the evidence is the files alone.
        let dir = asm_folder_with_annuals_first();
        let db_file = dir.join("sweep.db");
        File::create(&db_file).expect("pre-create sqlite file");
        let db_url = format!("file:{}", db_file.to_string_lossy().replace('\\', "/"));
        let db = crate::db::Db::connect(&db_url, 1).await.expect("connect file-backed sqlite");

        let got = folder_match_evidence(&db, &reqwest::Client::new(), &dir, false).await;
        assert_eq!(got.map(|(source, id, _, _)| (source, id)), Some(("COMICVINE".to_string(), "163325".to_string())));

        db.pool.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ==== Discussion #182: local-first ingest — file-complete issues skip provider enrichment. ====

    #[test]
    fn scanned_issue_match_state_deep_syncs_credit_complete_files() {
        // No credits: the id is known but enrichment can still add value → MATCHED (lazy fetch stays).
        let fm = IssueFileMeta::default();
        assert_eq!(scanned_issue_match_state(&fm), "MATCHED");

        // Writers from ComicInfo → enrichment-complete; opening the issue must cost zero API calls.
        let fm = IssueFileMeta { writers: Some(r#"["Chip Zdarsky"]"#.to_string()), ..Default::default() };
        assert_eq!(scanned_issue_match_state(&fm), "DEEP_SYNCED");

        // Artists alone also count as creative credits.
        let fm = IssueFileMeta { artists: Some(r#"["Marco Checchetto"]"#.to_string()), ..Default::default() };
        assert_eq!(scanned_issue_match_state(&fm), "DEEP_SYNCED");

        // A summary without credits is NOT enrichment-complete.
        let fm = IssueFileMeta { description: Some("A synopsis".to_string()), ..Default::default() };
        assert_eq!(scanned_issue_match_state(&fm), "MATCHED");
    }

    #[test]
    fn compose_release_date_requires_year_and_month() {
        // Full Y/M/D → ISO date, zero-padded (lexical = chronological for the calendar index).
        assert_eq!(compose_release_date(Some(2011), Some(9), Some(21)).as_deref(), Some("2011-09-21"));
        // Missing/invalid day rounds to the 1st (cover-date convention; older ComicTagger omits Day).
        assert_eq!(compose_release_date(Some(2011), Some(9), None).as_deref(), Some("2011-09-01"));
        assert_eq!(compose_release_date(Some(2011), Some(9), Some(0)).as_deref(), Some("2011-09-01"));
        // Year alone is NOT a release date — taggers stamp <Year> with the series year on every
        // issue, and reading that back would fabricate per-issue dates.
        assert_eq!(compose_release_date(Some(2011), None, Some(21)), None);
        // Nonsense values never produce a date.
        assert_eq!(compose_release_date(Some(2011), Some(13), None), None);
        assert_eq!(compose_release_date(Some(0), Some(9), None), None);
        assert_eq!(compose_release_date(None, Some(9), Some(21)), None);
    }

    #[test]
    fn issue_file_meta_release_date_round_trips_embed_writer_output() {
        // The embed writer emits <Year>09</Year>-style zero-padded strings — they must parse back.
        let info = ScanComicInfo {
            year: Some("2016".to_string()),
            month: Some("03".to_string()),
            day: Some("09".to_string()),
            ..Default::default()
        };
        assert_eq!(issue_file_meta(Some(&info)).release_date.as_deref(), Some("2016-03-09"));
        // <Year> only (our own writer's series-year fallback) → no fabricated date.
        let year_only = ScanComicInfo { year: Some("2016".to_string()), ..Default::default() };
        assert!(issue_file_meta(Some(&year_only)).release_date.is_none());
    }

    #[test]
    fn issue_number_prefers_comicinfo_number_over_filename() {
        let with = |n: &str| ScanComicInfo { number: Some(n.to_string()), ..Default::default() };
        // ComicInfo <Number> is the tagger's ground truth — it outranks the filename guess.
        assert_eq!(issue_number_for_file(Some(&with("7")), "Saga 012.cbz", None), "7");
        // Normalized like the filename parser's output so is_same_issue dedupe matches both origins.
        assert_eq!(issue_number_for_file(Some(&with("007")), "x.cbz", None), "7");
        assert_eq!(issue_number_for_file(Some(&with("-001")), "x.cbz", None), "-1");
        assert_eq!(issue_number_for_file(Some(&with("00.5")), "x.cbz", None), "0.5");
        assert_eq!(issue_number_for_file(Some(&with("12a")), "x.cbz", None), "12a");
        assert_eq!(issue_number_for_file(Some(&with(" 4 ")), "x.cbz", None), "4");
        // Non-plain shapes are stored verbatim (the DB number column is a string).
        assert_eq!(issue_number_for_file(Some(&with("½")), "x.cbz", None), "½");
        assert_eq!(issue_number_for_file(Some(&with("1.MU")), "x.cbz", None), "1.MU");
        // Blank/absent <Number> falls back to filename parsing.
        assert_eq!(issue_number_for_file(Some(&with("  ")), "Saga 012.cbz", None), "12");
        assert_eq!(issue_number_for_file(None, "Saga 012.cbz", None), "12");
        assert_eq!(issue_number_for_file(Some(&ScanComicInfo::default()), "Batman #5.cbz", None), "5");
    }

    #[tokio::test]
    async fn restamp_promotes_only_matched_file_backed_credit_complete_issues() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(sqlx::any::install_default_drivers);
        let pool = sqlx::any::AnyPoolOptions::new()
            .max_connections(1) // each :memory: connection is its own DB — keep exactly one
            .connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, "libraryId" TEXT)"#)
            .execute(&pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "filePath" TEXT, "matchState" TEXT, "metadataId" TEXT, writers TEXT, artists TEXT)"#)
            .execute(&pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Series" (id, "libraryId") VALUES ('s1', 'lib1'), ('s2', 'lib2')"#)
            .execute(&pool).await.unwrap();

        for (id, sid, fp, ms, mid, w, a) in [
            // i1: MATCHED + file + real id + writers → PROMOTES (the pre-beta.090 scan shape).
            ("i1", "s1", Some("/a.cbz"), "MATCHED", "111", Some(r#"["Zdarsky"]"#), None::<&str>),
            // i2: artists alone also count as credits → PROMOTES.
            ("i2", "s1", Some("/b.cbz"), "MATCHED", "112", None, Some(r#"["Checchetto"]"#)),
            // i3: credits but an unmatched placeholder id → stays (no provider identity to trust).
            ("i3", "s1", Some("/c.cbz"), "MATCHED", "unmatched_x", Some(r#"["W"]"#), None),
            // i4: no credits → stays (enrichment can still add value).
            ("i4", "s1", Some("/d.cbz"), "MATCHED", "114", Some("[]"), Some("")),
            // i5: WANTED skeleton without a file → stays (never opened, not a lazy-fetch source).
            ("i5", "s1", None, "MATCHED", "115", Some(r#"["W"]"#), None),
            // i6: already DEEP_SYNCED → untouched.
            ("i6", "s1", Some("/e.cbz"), "DEEP_SYNCED", "116", Some(r#"["W"]"#), None),
            // i7: other library → out of scope for this scan.
            ("i7", "s2", Some("/f.cbz"), "MATCHED", "117", Some(r#"["W"]"#), None),
        ] {
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "filePath", "matchState", "metadataId", writers, artists) VALUES ($1, $2, $3, $4, $5, $6, $7)"#)
                .bind(id).bind(sid).bind(fp).bind(ms).bind(mid).bind(w).bind(a)
                .execute(&pool).await.unwrap();
        }

        let res = sqlx::query(restamp_credit_complete_sql()).bind("lib1").execute(&pool).await.unwrap();
        assert_eq!(res.rows_affected(), 2, "exactly i1 + i2 promote");
        let promoted: Vec<String> = sqlx::query(r#"SELECT id FROM "Issue" WHERE "matchState" = 'DEEP_SYNCED' ORDER BY id"#)
            .fetch_all(&pool).await.unwrap()
            .iter().map(|r| r.get::<String, _>("id")).collect();
        assert_eq!(promoted, vec!["i1", "i2", "i6"]);
    }

    // ==== #203, the beta.010 regression: the 5K twin heal deletes exactly the unattached rows that
    // share a file with an attached-lane row, in this library only. ====
    #[tokio::test]
    async fn attached_twin_heal_deletes_only_unattached_rows_sharing_an_attached_rows_file() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(sqlx::any::install_default_drivers);
        let pool = sqlx::any::AnyPoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, "libraryId" TEXT)"#).execute(&pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "filePath" TEXT, "attachedVolumeId" TEXT)"#).execute(&pool).await.unwrap();
        for (id, lib) in [("s1", "lib1"), ("s2", "lib1"), ("s3", "lib2")] {
            sqlx::query(r#"INSERT INTO "Series" (id, "libraryId") VALUES ($1, $2)"#).bind(id).bind(lib).execute(&pool).await.unwrap();
        }
        for (id, sid, fp, att) in [
            // s1: the claimed annual and the twin the old page sync made for the same file.
            ("claimed", "s1", Some("/c/s1/Annual 001.cbz"), Some("att1")),
            ("twin", "s1", Some("/c/s1/Annual 001.cbz"), None::<&str>),
            // s1: an unattached annual with its own file — nobody's twin.
            ("loner", "s1", Some("/c/s1/Annual 002.cbz"), None),
            // s1: a WANTED skeleton in the lane (no file) and a main-run file — untouched.
            ("skeleton", "s1", None::<&str>, Some("att1")),
            ("main", "s1", Some("/c/s1/001.cbz"), None),
            // s2: same path text as s1's annual but a different series — a twin only within ITS series.
            ("other_series", "s2", Some("/c/s1/Annual 001.cbz"), None),
            // s3 (other library): a real twin, but out of this scan's scope.
            ("foreign_claimed", "s3", Some("/c/s3/Annual 001.cbz"), Some("att3")),
            ("foreign_twin", "s3", Some("/c/s3/Annual 001.cbz"), None),
        ] {
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "filePath", "attachedVolumeId") VALUES ($1, $2, $3, $4)"#)
                .bind(id).bind(sid).bind(fp).bind(att).execute(&pool).await.unwrap();
        }

        let res = sqlx::query(attached_twin_heal_sql()).bind("lib1").execute(&pool).await.unwrap();
        assert_eq!(res.rows_affected(), 1, "exactly the twin goes");
        let left: Vec<String> = sqlx::query(r#"SELECT id FROM "Issue" ORDER BY id"#)
            .fetch_all(&pool).await.unwrap()
            .iter().map(|r| r.get::<String, _>("id")).collect();
        assert_eq!(left, vec!["claimed", "foreign_claimed", "foreign_twin", "loner", "main", "other_series", "skeleton"]);
    }

    #[tokio::test]
    async fn series_json_fill_blanks_never_clobbers_existing_values() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(sqlx::any::install_default_drivers);
        let pool = sqlx::any::AnyPoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, description TEXT, status TEXT, "bookType" TEXT, publisher TEXT, year INTEGER, "bookTypeSource" TEXT)"#)
            .execute(&pool).await.unwrap();
        // s1: everything blank (publisher at the scan default 'Other', year 0) → all fill.
        // s2: everything already set → NOTHING moves, even though the file offers values.
        sqlx::query(r#"INSERT INTO "Series" VALUES ('s1', NULL, '', NULL, 'Other', 0, NULL), ('s2', 'kept', 'Ongoing', 'TPB', 'Marvel', 1999, NULL)"#)
            .execute(&pool).await.unwrap();

        for sid in ["s1", "s2"] {
            sqlx::query(sqlx::AssertSqlSafe(series_json_fill_blanks_sql()))
                .bind(Some("The Dark Knight.")).bind(Some("Ended")).bind(Some("Print")).bind(Some("SERIES_JSON"))
                .bind(Some("DC Comics")).bind(Some(2011))
                .bind(sid)
                .execute(&pool).await.unwrap();
        }
        let rows = sqlx::query(r#"SELECT * FROM "Series" ORDER BY id"#).fetch_all(&pool).await.unwrap();
        let s1 = &rows[0];
        assert_eq!(s1.get::<String, _>("description"), "The Dark Knight.");
        assert_eq!(s1.get::<String, _>("status"), "Ended");
        assert_eq!(s1.get::<String, _>("bookType"), "Print");
        // Recorded as a series.json read-back, so a file's <Format> or Metron may still replace it.
        assert_eq!(s1.get::<String, _>("bookTypeSource"), "SERIES_JSON");
        assert_eq!(s1.get::<String, _>("publisher"), "DC Comics");
        assert_eq!(s1.get::<i64, _>("year"), 2011);
        let s2 = &rows[1];
        assert_eq!(s2.get::<String, _>("description"), "kept");
        assert_eq!(s2.get::<String, _>("status"), "Ongoing");
        assert_eq!(s2.get::<String, _>("bookType"), "TPB");
        assert_eq!(s2.get::<Option<String>, _>("bookTypeSource"), None);
        assert_eq!(s2.get::<String, _>("publisher"), "Marvel");
        assert_eq!(s2.get::<i64, _>("year"), 1999);

        // A series.json missing every field (all-None binds) leaves a blank row blank — the
        // trailing self-reference in each COALESCE keeps NULL instead of erroring or fabricating.
        sqlx::query(r#"INSERT INTO "Series" VALUES ('s3', NULL, NULL, NULL, '', NULL, NULL)"#)
            .execute(&pool).await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(series_json_fill_blanks_sql()))
            .bind(None::<String>).bind(None::<String>).bind(None::<String>).bind(None::<String>)
            .bind(None::<String>).bind(None::<i32>)
            .bind("s3")
            .execute(&pool).await.unwrap();
        let s3 = sqlx::query(r#"SELECT description, publisher FROM "Series" WHERE id = 's3'"#)
            .fetch_one(&pool).await.unwrap();
        assert_eq!(s3.get::<Option<String>, _>("description"), None);
        // The self-reference preserves the ORIGINAL blank ('' stays '', not NULL).
        assert_eq!(s3.get::<Option<String>, _>("publisher"), Some(String::new()));

        // A series.json value only fills a blank (book_type.rs): even a Print nobody chose stays,
        // for a file's <Format> or Metron to replace.
        sqlx::query(r#"INSERT INTO "Series" VALUES ('s4', 'kept', 'Ongoing', 'Print', 'DC', 2011, NULL)"#)
            .execute(&pool).await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(series_json_fill_blanks_sql()))
            .bind(None::<String>).bind(None::<String>).bind(Some("TPB")).bind(Some("SERIES_JSON"))
            .bind(None::<String>).bind(None::<i32>)
            .bind("s4")
            .execute(&pool).await.unwrap();
        let s4 = sqlx::query(r#"SELECT "bookType", "bookTypeSource" FROM "Series" WHERE id = 's4'"#)
            .fetch_one(&pool).await.unwrap();
        assert_eq!(s4.get::<Option<String>, _>("bookType").as_deref(), Some("Print"));
        assert_eq!(s4.get::<Option<String>, _>("bookTypeSource"), None);
    }

    /// Review of #233: through the REAL 5H SQL (candidates query + fill UPDATE), not just the pure
    /// book_type_from_comicinfo_format unit test -- a Series with a blank bookType and a real
    /// on-disk file carrying a <Format>One-Shot</Format> tag ends up classified after the fill
    /// step runs, exactly as a real scan would do it.
    #[tokio::test]
    async fn comicinfo_defaults_fill_classifies_book_type_from_a_real_files_format_tag() {
        use std::io::Write as _;
        use zip::{write::SimpleFileOptions, ZipWriter};

        let dir = std::env::temp_dir().join(format!("omnibus_5h_booktype_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cbz = dir.join("One-Shot 001.cbz");
        {
            let f = std::fs::File::create(&cbz).unwrap();
            let mut zw = ZipWriter::new(f);
            let opts: SimpleFileOptions = SimpleFileOptions::default();
            zw.start_file("ComicInfo.xml", opts).unwrap();
            zw.write_all(br#"<?xml version="1.0"?><ComicInfo><Series>Winter Soldier</Series><Format>One-Shot</Format></ComicInfo>"#).unwrap();
            zw.finish().unwrap();
        }

        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(sqlx::any::install_default_drivers);
        let pool = sqlx::any::AnyPoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
        sqlx::query(
            r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, "libraryId" TEXT, imprint TEXT, tags TEXT,
               format TEXT, "bookType" TEXT, "languageISO" TEXT, "ageRating" TEXT, "communityRating" REAL,
               "blackAndWhite" INTEGER, gtin TEXT, notes TEXT, "scanInformation" TEXT, review TEXT,
               "mainCharacterOrTeam" TEXT, "alternateSeries" TEXT, "alternateNumber" TEXT,
               "alternateCount" INTEGER, "storyArcNumber" TEXT, inker TEXT, editor TEXT, translator TEXT,
               "bookTypeSource" TEXT)"#,
        ).execute(&pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "filePath" TEXT, number TEXT,
               "attachedVolumeId" TEXT, "isAnnual" INTEGER NOT NULL DEFAULT 0)"#)
            .execute(&pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Series" (id, "libraryId") VALUES ('s233', 'lib1')"#).execute(&pool).await.unwrap();
        let cbz_str = cbz.to_string_lossy().replace('\\', "/");
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number) VALUES ('i233', 's233', $1, '500')"#)
            .bind(&cbz_str).execute(&pool).await.unwrap();
        // An attached collected edition and an annual are Issue rows of the same series too, and
        // number is text: "1" sorts ahead of "500". Neither is "the series' file" -- a TPB's own
        // <Format>TPB</Format> would otherwise classify the whole run as TPB, permanently.
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number, "attachedVolumeId") VALUES ('i_tpb', 's233', '/lib/Court of Owls TPB.cbz', '1', 'att_tpb')"#)
            .execute(&pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number, "isAnnual") VALUES ('i_ann', 's233', '/lib/Annual 001.cbz', '1', 1)"#)
            .execute(&pool).await.unwrap();

        // The real candidate query: a blank bookType (among other blanks) makes this series a hit.
        let candidates = sqlx::query(sqlx::AssertSqlSafe(comicinfo_defaults_candidates_sql())).bind("lib1").fetch_all(&pool).await.unwrap();
        assert_eq!(candidates.len(), 1);
        let fp: String = candidates[0].get("fp");
        assert_eq!(fp, cbz_str);

        // The real read + derive path, then the real fill UPDATE.
        let info = parse_comic_info(Path::new(&fp)).expect("parse the real archive");
        let d = comicinfo_series_defaults(&info);
        assert_eq!(d.book_type, Some("OneShot"));
        let bw = match d.black_and_white { Some(true) => "true", Some(false) => "false", None => "NULL" };
        sqlx::query(sqlx::AssertSqlSafe(comicinfo_defaults_fill_sql(bw)))
            .bind(&d.imprint).bind(&d.tags_json).bind(&d.format).bind(&d.language_iso).bind(&d.age_rating)
            .bind(d.community_rating).bind(&d.gtin).bind(&d.notes).bind(&d.scan_information).bind(&d.review)
            .bind(&d.main_character_or_team).bind(&d.alternate_series).bind(&d.alternate_number)
            .bind(d.alternate_count).bind(&d.story_arc_number).bind(&d.inker_json).bind(&d.editor_json)
            .bind(&d.translator_json).bind(d.book_type).bind(crate::book_type::source_for(d.book_type, "FILE")).bind("s233")
            .execute(&pool).await.unwrap();

        let row = sqlx::query(r#"SELECT "bookType", "bookTypeSource", format FROM "Series" WHERE id = 's233'"#).fetch_one(&pool).await.unwrap();
        assert_eq!(row.get::<Option<String>, _>("bookType"), Some("OneShot".to_string()));
        assert_eq!(row.get::<Option<String>, _>("bookTypeSource"), Some("FILE".to_string()));
        assert_eq!(row.get::<Option<String>, _>("format"), Some("One-Shot".to_string()));

        // Print follow-up (book_type.rs): the same file evidence replaces a Print nobody chose, and
        // leaves the admin's Print alone.
        sqlx::query(r#"INSERT INTO "Series" (id, "libraryId", "bookType", "bookTypeSource") VALUES ('s_legacy', 'lib1', 'Print', NULL), ('s_admin', 'lib1', 'Print', 'ADMIN')"#)
            .execute(&pool).await.unwrap();
        for sid in ["s_legacy", "s_admin"] {
            sqlx::query(sqlx::AssertSqlSafe(comicinfo_defaults_fill_sql(bw)))
                .bind(&d.imprint).bind(&d.tags_json).bind(&d.format).bind(&d.language_iso).bind(&d.age_rating)
                .bind(d.community_rating).bind(&d.gtin).bind(&d.notes).bind(&d.scan_information).bind(&d.review)
                .bind(&d.main_character_or_team).bind(&d.alternate_series).bind(&d.alternate_number)
                .bind(d.alternate_count).bind(&d.story_arc_number).bind(&d.inker_json).bind(&d.editor_json)
                .bind(&d.translator_json).bind(d.book_type).bind(crate::book_type::source_for(d.book_type, "FILE")).bind(sid)
                .execute(&pool).await.unwrap();
        }
        let types: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(
            r#"SELECT id, "bookType", "bookTypeSource" FROM "Series" WHERE id IN ('s_legacy', 's_admin') ORDER BY id"#,
        ).fetch_all(&pool).await.unwrap();
        assert_eq!(types, vec![
            ("s_admin".to_string(), Some("Print".to_string()), Some("ADMIN".to_string())),
            ("s_legacy".to_string(), Some("OneShot".to_string()), Some("FILE".to_string())),
        ]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Print follow-up (book_type.rs): a series stuck on a Print nobody chose is a 5H candidate even
    /// with every other default filled, so its files' <Format> reclassifies it on the next scan. The
    /// admin's own Print is not: nothing on disk may replace it.
    #[tokio::test]
    async fn comicinfo_candidates_include_a_print_nobody_chose_but_not_the_admins() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(sqlx::any::install_default_drivers);
        let pool = sqlx::any::AnyPoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
        sqlx::query(
            r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, "libraryId" TEXT, imprint TEXT, tags TEXT,
               format TEXT, "bookType" TEXT, "bookTypeSource" TEXT, "languageISO" TEXT, "ageRating" TEXT,
               "communityRating" REAL, "blackAndWhite" INTEGER, gtin TEXT, notes TEXT, "scanInformation" TEXT,
               review TEXT, "mainCharacterOrTeam" TEXT, "alternateSeries" TEXT, "alternateNumber" TEXT,
               "alternateCount" INTEGER, "storyArcNumber" TEXT, inker TEXT, editor TEXT, translator TEXT)"#,
        ).execute(&pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "filePath" TEXT, number TEXT,
               "attachedVolumeId" TEXT, "isAnnual" INTEGER NOT NULL DEFAULT 0)"#)
            .execute(&pool).await.unwrap();
        // Every other default filled, so only bookType can make a series a candidate.
        for (id, book_type, source) in [
            ("s_legacy", Some("Print"), None), ("s_guess", Some("Print"), Some("GUESS")),
            ("s_admin", Some("Print"), Some("ADMIN")), ("s_metron", Some("Print"), Some("METRON")), ("s_tpb", Some("TPB"), None),
        ] {
            sqlx::query(
                r#"INSERT INTO "Series" (id, "libraryId", imprint, tags, format, "bookType", "bookTypeSource", "languageISO",
                   "ageRating", "communityRating", "blackAndWhite", gtin, notes, "scanInformation", review,
                   "mainCharacterOrTeam", "alternateSeries", "alternateNumber", "alternateCount", "storyArcNumber",
                   inker, editor, translator)
                   VALUES ($1, 'lib1', 'x', '["x"]', 'x', $2, $3, 'en', 'Teen', 4.0, 0, 'x', 'x', 'x', 'x', 'x', 'x', 'x', 1, 'x',
                   '["x"]', '["x"]', '["x"]')"#,
            ).bind(id).bind(book_type).bind(source).execute(&pool).await.unwrap();
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number) VALUES ($1, $2, $3, '1')"#)
                .bind(format!("i_{id}")).bind(id).bind(format!("/lib/{id}.cbz")).execute(&pool).await.unwrap();
        }

        let mut ids: Vec<String> = sqlx::query(sqlx::AssertSqlSafe(comicinfo_defaults_candidates_sql())).bind("lib1").fetch_all(&pool).await.unwrap()
            .iter().map(|r| r.get::<String, _>("sid")).collect();
        ids.sort();
        assert_eq!(ids, vec!["s_guess", "s_legacy"]);
    }

    // ==== Discussion #177: trust embedded file metadata (Mylar-migrated libraries). ====

    // #199 read-side: the two all-caps serde renames (LanguageISO, GTIN) are the regression risk —
    // PascalCase alone would derive LanguageIso/Gtin and silently read nothing.
    #[test]
    fn parse_comicinfo_reads_199_series_default_tags() {
        let xml = r#"<?xml version="1.0"?>
<ComicInfo>
  <Series>X</Series>
  <Imprint>Vertigo</Imprint>
  <Tags>ninja, school life</Tags>
  <Editor>Ed One</Editor>
  <Translator>Tr One</Translator>
  <Format>TPB</Format>
  <LanguageISO>it</LanguageISO>
  <AgeRating>Mature 17+</AgeRating>
  <CommunityRating>4.5</CommunityRating>
  <BlackAndWhite>Yes</BlackAndWhite>
  <GTIN>9781234567890</GTIN>
  <ScanInformation>Scanned by X</ScanInformation>
  <Review>Great</Review>
  <MainCharacterOrTeam>Batman</MainCharacterOrTeam>
  <AlternateSeries>Alt</AlternateSeries>
  <AlternateNumber>7A</AlternateNumber>
  <AlternateCount>6</AlternateCount>
  <StoryArcNumber>2</StoryArcNumber>
</ComicInfo>"#;
        let info: ScanComicInfo = quick_xml::de::from_str(xml).expect("parse 199 tags");
        assert_eq!(info.language_iso.as_deref(), Some("it"));
        assert_eq!(info.gtin.as_deref(), Some("9781234567890"));
        assert_eq!(info.imprint.as_deref(), Some("Vertigo"));
        assert_eq!(info.age_rating.as_deref(), Some("Mature 17+"));

        let d = comicinfo_series_defaults(&info);
        assert_eq!(d.tags_json.as_deref(), Some(r#"["ninja","school life"]"#));
        assert_eq!(d.editor_json.as_deref(), Some(r#"["Ed One"]"#));
        assert_eq!(d.translator_json.as_deref(), Some(r#"["Tr One"]"#));
        assert_eq!(d.community_rating, Some(4.5));
        assert_eq!(d.black_and_white, Some(true));
        assert_eq!(d.alternate_count, Some(6));
        assert_eq!(d.story_arc_number.as_deref(), Some("2"));
        assert_eq!(d.format.as_deref(), Some("TPB"), "format keeps the file's raw tag text");
        assert_eq!(d.book_type, Some("TPB"), "an explicit collected-edition Format also classifies bookType");
        assert!(d.has_any());
    }

    #[test]
    fn book_type_from_comicinfo_format_classifies_known_collected_editions_only() {
        assert_eq!(book_type_from_comicinfo_format("One-Shot"), Some("OneShot"));
        assert_eq!(book_type_from_comicinfo_format("one shot"), Some("OneShot"));
        assert_eq!(book_type_from_comicinfo_format("TPB"), Some("TPB"));
        assert_eq!(book_type_from_comicinfo_format("Trade Paper Back"), Some("TPB"));
        assert_eq!(book_type_from_comicinfo_format("Graphic Novel"), Some("GN"));
        // Review of #233: these are real collected editions too, not ordinary periodicals.
        assert_eq!(book_type_from_comicinfo_format("Hardcover"), Some("TPB"));
        assert_eq!(book_type_from_comicinfo_format("HC"), Some("TPB"));
        assert_eq!(book_type_from_comicinfo_format("Omnibus"), Some("TPB"));
        assert_eq!(book_type_from_comicinfo_format("Deluxe"), Some("TPB"));
        // Other real spellings: ComicRack writes "Hard-Cover", Metron's series_type says "Hard Cover".
        assert_eq!(book_type_from_comicinfo_format("Hard-Cover"), Some("TPB"));
        assert_eq!(book_type_from_comicinfo_format("Hard Cover"), Some("TPB"));
        assert_eq!(book_type_from_comicinfo_format("Hardback"), Some("TPB"));
        assert_eq!(book_type_from_comicinfo_format("Original Graphic Novel"), Some("GN"));
        // An unrecognized Format (or no tag at all) is not evidence of anything specific -- stays
        // unclassified rather than defaulting to Print, same as a missing tag. `format` itself
        // always keeps the raw text regardless ("Director's Cut" is never lost).
        assert_eq!(book_type_from_comicinfo_format("Director's Cut"), None);
        assert_eq!(book_type_from_comicinfo_format("Limited Series"), None);
        assert_eq!(book_type_from_comicinfo_format("Annual"), None);
        assert_eq!(book_type_from_comicinfo_format(""), None);
    }

    #[test]
    fn comicinfo_series_defaults_no_format_tag_leaves_book_type_unclassified() {
        let xml = r#"<?xml version="1.0"?><ComicInfo><Series>X</Series><Imprint>Vertigo</Imprint></ComicInfo>"#;
        let info: ScanComicInfo = quick_xml::de::from_str(xml).expect("parse");
        let d = comicinfo_series_defaults(&info);
        assert_eq!(d.format, None);
        assert_eq!(d.book_type, None);
    }

    #[test]
    fn comicinfo_series_defaults_validation_and_junk_notes() {
        let info = ScanComicInfo {
            black_and_white: Some("Unknown".to_string()),
            community_rating: Some("9.9".to_string()),
            alternate_count: Some("six".to_string()),
            notes: Some("Tagged with ComicTagger 1.6 using info from Comic Vine".to_string()),
            ..Default::default()
        };
        let d = comicinfo_series_defaults(&info);
        assert_eq!(d.black_and_white, None, "Unknown never becomes a stored claim");
        assert_eq!(d.community_rating, Some(5.0), "clamped to ComicInfo's 0-5 range");
        assert_eq!(d.alternate_count, None, "garbage int stays unset");
        assert_eq!(d.notes, None, "tagger fingerprints never become the series note");

        let info2 = ScanComicInfo {
            black_and_white: Some("No".to_string()),
            notes: Some("A real curated note".to_string()),
            ..Default::default()
        };
        let d2 = comicinfo_series_defaults(&info2);
        assert_eq!(d2.black_and_white, Some(false), "an explicit foreign No is honored");
        assert_eq!(d2.notes.as_deref(), Some("A real curated note"));
    }

    #[test]
    fn parse_comic_info_reads_rar_archives() {
        // ComicInfo.xml must be readable from CBR/RAR too — a CBR-only tagged library previously got
        // NOTHING from ComicInfo at scan (zip-only reader), leaving series.json as the only evidence.
        // Fixture: tests/fixtures/comicinfo_pack.cbr (real RAR: ComicInfo.xml + one page). Skips when
        // unrar isn't on PATH (CI installs it; the Docker image ships it).
        if !crate::converter::test_support::unrar_or_skip() {
            return;
        }
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/comicinfo_pack.cbr");
        let info = parse_comic_info(&fixture).expect("ComicInfo should parse out of the RAR");
        assert_eq!(info.series.as_deref(), Some("Wolverine"));
        assert_eq!(info.title.as_deref(), Some("Trial by Fire"));
        assert_eq!(info.characters.as_deref(), Some("Wolverine, Nightcrawler"));

        let d = derive_meta(&info);
        // The Web URL issue id (4000-1071543) resolves; Notes corroborates it.
        assert_eq!(d.cv_issue_id, Some(1071543));
        assert_eq!(d.metadata_source, "COMICVINE");
    }

    #[test]
    fn parse_comic_info_reads_7z_archives() {
        // ComicInfo.xml must read out of a native .cb7 too (no conversion). Fixture
        // comicinfo_pack.cb7 carries the SAME ComicInfo.xml bytes as its .cbr twin, so the
        // assertions match. NO skip guard: the 7z decoder is pure Rust (sevenz-rust2).
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/comicinfo_pack.cb7");
        let info = parse_comic_info(&fixture).expect("ComicInfo should parse out of the 7z");
        assert_eq!(info.series.as_deref(), Some("Wolverine"));
        assert_eq!(info.title.as_deref(), Some("Trial by Fire"));
        assert_eq!(info.characters.as_deref(), Some("Wolverine, Nightcrawler"));

        let d = derive_meta(&info);
        assert_eq!(d.cv_issue_id, Some(1071543));
        assert_eq!(d.metadata_source, "COMICVINE");
    }

    #[test]
    fn series_json_parses_mylar_spec() {
        // The exact shape Omnibus's own metadata_writer exports (Mylar v1.0.2) — guaranteed round-trip.
        let mylar = r#"{
            "version": "1.0.2",
            "metadata": {
                "type": "comicSeries",
                "publisher": "DC Comics",
                "imprint": null,
                "name": "Batman",
                "comicid": 796,
                "year": 2011,
                "description_text": "The Dark Knight.",
                "description_formatted": null,
                "volume": null,
                "booktype": "Print",
                "age_rating": null,
                "collects": null,
                "comic_image": "",
                "total_issues": 57,
                "publication_run": "2011 - 2016",
                "status": "Ended"
            }
        }"#;
        let sj = parse_series_json(mylar).unwrap();
        assert_eq!(sj.comicid, Some(796));
        assert_eq!(sj.name.as_deref(), Some("Batman"));
        assert_eq!(sj.publisher.as_deref(), Some("DC Comics"));
        assert_eq!(sj.year, Some(2011));
        assert_eq!(sj.description.as_deref(), Some("The Dark Knight."));
        assert_eq!(sj.booktype.as_deref(), Some("Print"));
        assert_eq!(sj.status.as_deref(), Some("Ended"));

        // Mylar-in-the-wild variants: comicid as a string; "Continuing" maps to Ongoing.
        let cont = r#"{"metadata": {"comicid": "12345", "status": "Continuing"}}"#;
        let sj = parse_series_json(cont).unwrap();
        assert_eq!(sj.comicid, Some(12345));
        assert_eq!(sj.status.as_deref(), Some("Ongoing"));

        // Garbage / missing metadata object → None (never a half-parsed identity).
        assert!(parse_series_json("not json").is_none());
        assert!(parse_series_json(r#"{"version": "1.0.2"}"#).is_none());
        // comicid 0 / negative is not a real id.
        assert!(parse_series_json(r#"{"metadata": {"comicid": 0}}"#).unwrap().comicid.is_none());
    }

    #[test]
    fn notes_issue_ids_extract_comictagger_and_mylar_patterns() {
        // ComicTagger / Mylar long form (Comic Vine): "[Issue ID 123456]"
        assert_eq!(
            notes_issue_ids("Tagged with ComicTagger 1.6.0 using info from Comic Vine on 2023-01-01 12:00:00. [Issue ID 123456]"),
            (Some(123456), None)
        );
        // Newer ComicTagger short form: "[CVDB987]"
        assert_eq!(notes_issue_ids("Tagged with the ninjas.walk.alone fork [CVDB987]"), (Some(987), None));
        // Metron-tagged files own the plain "Issue ID" form when the notes name Metron.
        assert_eq!(notes_issue_ids("Tagged with ComicTagger using info from Metron on 2024-05-05. [Issue ID 55]"), (None, Some(55)));
        // No recognizable ids.
        assert_eq!(notes_issue_ids("hand-tagged, no provider"), (None, None));
    }

    #[test]
    fn derive_meta_falls_back_to_notes_issue_id() {
        // Files tagged with Notes-but-no-Web (older ComicTagger) must still resolve an issue id.
        let info = ScanComicInfo {
            notes: Some("Tagged with ComicTagger using info from Comic Vine [Issue ID 4242]".to_string()),
            ..Default::default()
        };
        let d = derive_meta(&info);
        assert_eq!(d.cv_issue_id, Some(4242));
        assert_eq!(d.metadata_source, "COMICVINE");
        assert_eq!(d.metadata_issue_id.as_deref(), Some("4242"));

        // Dedicated tags and the Web URL still outrank Notes.
        let info = ScanComicInfo {
            comic_vine_issue_id: Some("1".to_string()),
            notes: Some("[CVDB2]".to_string()),
            ..Default::default()
        };
        assert_eq!(derive_meta(&info).cv_issue_id, Some(1));
    }

    // ==== Issue #194 (c2): folder-level embedded-id collision guard ====

    #[test]
    fn folder_conflicted_ids_detect_cross_numbered_dupes() {
        let pairs = vec![
            (Some("821401".to_string()), "1".to_string()),
            (Some("821401".to_string()), "4".to_string()),   // same id under a different number → conflicted
            (Some("819000".to_string()), "2".to_string()),
            (Some("819000".to_string()), "002".to_string()), // padding-equivalent numbers → NOT a conflict
            (None, "3".to_string()),
        ];
        let c = folder_conflicted_issue_ids(&pairs);
        assert!(c.contains("821401"));
        assert!(!c.contains("819000"));
        assert_eq!(c.len(), 1);
    }

    #[test]
    fn issue_file_meta_maps_comicinfo_narrative_fields() {
        let info = ScanComicInfo {
            title: Some("The Long Halloween".to_string()),
            summary: Some("A killer strikes on holidays.".to_string()),
            genre: Some("Crime, Super-Hero".to_string()),
            writer: Some("Jeph Loeb".to_string()),
            penciller: Some("Tim Sale".to_string()),
            inker: Some("Tim Sale, Someone Else".to_string()),
            cover_artist: Some("Tim Sale".to_string()),
            colorist: Some("Gregory Wright".to_string()),
            letterer: Some("Richard Starkings".to_string()),
            characters: Some("Batman, Harvey Dent".to_string()),
            teams: Some("GCPD".to_string()),
            locations: Some("Gotham City".to_string()),
            story_arc: Some("The Long Halloween".to_string()),
            ..Default::default()
        };
        let m = issue_file_meta(Some(&info));
        assert_eq!(m.name.as_deref(), Some("The Long Halloween"));
        assert_eq!(m.description.as_deref(), Some("A killer strikes on holidays."));
        assert_eq!(m.genres.as_deref(), Some(r#"["Crime","Super-Hero"]"#));
        assert_eq!(m.writers.as_deref(), Some(r#"["Jeph Loeb"]"#));
        // Call-3 Beta A: Penciller and Inker are separate buckets now — the old merge would
        // double-credit inkers once the embed emits a real <Inker> tag from the issue.
        assert_eq!(m.artists.as_deref(), Some(r#"["Tim Sale"]"#));
        assert_eq!(m.inker.as_deref(), Some(r#"["Tim Sale","Someone Else"]"#));
        assert_eq!(m.cover_artists.as_deref(), Some(r#"["Tim Sale"]"#));
        assert_eq!(m.colorists.as_deref(), Some(r#"["Gregory Wright"]"#));
        assert_eq!(m.letterers.as_deref(), Some(r#"["Richard Starkings"]"#));
        assert_eq!(m.characters.as_deref(), Some(r#"["Batman","Harvey Dent"]"#));
        assert_eq!(m.teams.as_deref(), Some(r#"["GCPD"]"#));
        assert_eq!(m.locations.as_deref(), Some(r#"["Gotham City"]"#));
        assert_eq!(m.story_arcs.as_deref(), Some(r#"["The Long Halloween"]"#));
        // Editor/Translator flow per-issue too (blank here → None, pinned below).
        assert!(m.editor.is_none() && m.translator.is_none());

        // Beta B: the per-issue remainder converts with the 5H rules (parse/clamp/tri-state)…
        let info_b = ScanComicInfo {
            tags: Some("noir, one-shot".to_string()),
            gtin: Some("9791234567897".to_string()),
            notes: Some("Tagged with ComicTagger 1.6".to_string()),
            alternate_series: Some("Legends of the Dark Knight".to_string()),
            alternate_number: Some("19B".to_string()),
            alternate_count: Some("6".to_string()),
            story_arc_number: Some("2".to_string()),
            scan_information: Some("ScanGroup v2".to_string()),
            review: Some("A classic.".to_string()),
            main_character_or_team: Some("Batman".to_string()),
            black_and_white: Some("No".to_string()),
            community_rating: Some("9.9".to_string()),
            ..Default::default()
        };
        let b = issue_file_meta(Some(&info_b));
        assert_eq!(b.tags.as_deref(), Some(r#"["noir","one-shot"]"#));
        assert_eq!(b.gtin.as_deref(), Some("9791234567897"));
        // Per-issue notes KEEP tagger fingerprints — that's the file's own provenance (unlike the
        // 5H series fill, which filters them as per-file noise).
        assert_eq!(b.notes.as_deref(), Some("Tagged with ComicTagger 1.6"));
        assert_eq!(b.alternate_series.as_deref(), Some("Legends of the Dark Knight"));
        assert_eq!(b.alternate_number.as_deref(), Some("19B"));
        assert_eq!(b.alternate_count, Some(6));
        assert_eq!(b.story_arc_number.as_deref(), Some("2"));
        assert_eq!(b.scan_information.as_deref(), Some("ScanGroup v2"));
        assert_eq!(b.review.as_deref(), Some("A classic."));
        assert_eq!(b.main_character_or_team.as_deref(), Some("Batman"));
        assert_eq!(b.black_and_white, Some(false), "an explicit No is honored per-issue");
        assert_eq!(b.community_rating, Some(5.0), "clamped to ComicInfo's 0-5 range");

        // Absent fields stay None — never a literal '[]' (the provider-sync fill policies key on NULL).
        let empty = issue_file_meta(Some(&ScanComicInfo::default()));
        assert!(empty.name.is_none() && empty.writers.is_none() && empty.genres.is_none());
        let none = issue_file_meta(None);
        assert!(none.name.is_none() && none.characters.is_none());
    }

    #[test]
    fn strip_series_prefix_does_not_panic_on_non_ascii_file_names() {
        // Slicing the &str at a token's byte length used to panic when that offset fell inside a
        // multi-byte char ("end byte index 2 is not a char boundary; it is inside 'á'"), aborting
        // the whole library scan. Comparing bytes keeps the match ASCII-only and never splits a char.
        assert_eq!(strip_series_prefix("Pá 01.cbz", "Pa"), None);
        assert_eq!(strip_series_prefix("Ré #2.cbz", "Re"), None);
        assert_eq!(strip_series_prefix("Ángel 001.cbz", "An"), None);
        assert_eq!(strip_series_prefix("Saga 001 – Café.cbz", "Saga").as_deref(), Some(" 001 – Café.cbz"));
    }

    #[test]
    fn strip_leading_zeros_matches_js() {
        assert_eq!(strip_leading_zeros("007"), "7");
        assert_eq!(strip_leading_zeros("0"), "0");
        assert_eq!(strip_leading_zeros("00"), "0");
        assert_eq!(strip_leading_zeros("0.5"), "0.5");
        assert_eq!(strip_leading_zeros("00.5"), "0.5");
        assert_eq!(strip_leading_zeros("012a"), "12a");
        assert_eq!(strip_leading_zeros("12"), "12");
    }

    #[test]
    fn issue_number_skips_years() {
        // The core C-7 regression: a bare 4-digit year must never become the issue number.
        assert_eq!(issue_number_from_filename("Saga 2014 012.cbz", None), "12");
        assert_eq!(issue_number_from_filename("X-Men 1991 05.cbz", None), "5");
        assert_eq!(issue_number_from_filename("Batman 001 (2011).cbz", None), "1");
        assert_eq!(issue_number_from_filename("Series 2020.cbz", None), "1"); // only a year -> default
    }

    #[test]
    fn issue_number_ignores_cover_counts_292() {
        // Parity with the Node #292 extractor tests.
        for (name, expected) in [
            ("Series A 001 (2 Covers).cbz", "1"),
            ("Series B 003 (4 covers).cbz", "3"),
            ("Series C 01 of 02 covers.cbz", "1"),
            ("Series A 001 (2016) (2 Covers) (Digital).cbz", "1"),
            ("Batman 01 of 06.cbz", "1"),
            ("Series C 05 of 06 covers.cbz", "5"),
            ("Series B 003 [4 covers].cbz", "3"),
            ("Series B 003 (2 Variant Covers).cbz", "3"),
            ("Series B 003 (1 of 2 Covers).cbz", "3"),
            ("Series #007 Covers (of 12).cbz", "7"),
            ("Series Issue 007 Covers.cbz", "7"),
            ("Series Issue #-007 Covers.cbz", "-7"),
            ("Series Annual 007 Covers.cbz", "7"),
            ("Series 003 2 Covers_Alt.cbz", "3"),
            ("Series 003 2\tVariant\tCoversé.cbz", "3"),
            ("Series 003 [1 Covers_Chapter Notes].cbz", "3"),
            ("Series 003 [1 Covers2 Chapter Notes].cbz", "1"),
            ("Series 02 of 3.5.cbz", "3.5"),
            ("Series 2020 of 2021.cbz", "1"),
            ("Series 02\tof\t03.cbz", "2"),
            ("Series 02\u{00a0}of 03.cbz", "3"),
        ] {
            assert_eq!(issue_number_from_filename(name, None), expected, "{name}");
        }
    }

    #[test]
    fn issue_number_markers() {
        assert_eq!(issue_number_from_filename("Spider-Man #15.cbz", None), "15");
        assert_eq!(issue_number_from_filename("Series #0.5.cbz", None), "0.5");
        // Issue #200: fraction filenames parse instead of defaulting to "1" (which collided a
        // renamed half-issue with the real #1). Parity with the Node #200 extractor tests.
        assert_eq!(issue_number_from_filename("X-Men #½ (1998).cbz", None), "0.5");
        assert_eq!(issue_number_from_filename("X-Men #½ (1998).cbz", Some("X-Men")), "0.5");
        assert_eq!(issue_number_from_filename("Wizard #1½.cbz", None), "1.5");
        assert_eq!(issue_number_from_filename("Chapter 7.cbz", None), "7");
        assert_eq!(issue_number_from_filename("Vol 3.cbz", None), "3");
        assert_eq!(issue_number_from_filename("007.cbz", None), "7");
        assert_eq!(issue_number_from_filename("Amazing Series 12a.cbz", None), "12a");
    }

    // #205 (BeepbopbeepityBop): a numeric tail is never an extension — "Bone (1991) 13.5" handed
    // over without its extension must not lose the ".5" to the extension strip. Only a known
    // archive extension is stripped. Parity with the Node #205 extractor tests.
    #[test]
    fn issue_number_keeps_a_decimal_when_the_name_has_no_extension() {
        assert_eq!(issue_number_from_filename("Bone (1991) 13.5", None), "13.5");
        assert_eq!(issue_number_from_filename("Bone (1991) 13.5", Some("Bone")), "13.5");
        assert_eq!(issue_number_from_filename("Wizard #1½", None), "1.5");
        // Real extensions still go, whatever their case; a dotted title is not an extension.
        assert_eq!(issue_number_from_filename("Bone (1991) 13.5.cbz", None), "13.5");
        assert_eq!(issue_number_from_filename("Batman 001.CBR", None), "1");
        assert_eq!(issue_number_from_filename("Saga 012.cb7", None), "12");
        assert_eq!(issue_number_from_filename("Mr. Punch 003", None), "3");
        assert_eq!(issue_number_from_filename("Kaiju No. 8 v02", Some("Kaiju No. 8")), "2");
    }

    // Mirrors Node __tests__/lib/utils/issue-parser.test.ts (beta.023/035 negative-number support).
    #[test]
    fn issue_number_explicit_negatives() {
        assert_eq!(issue_number_from_filename("Spider-Man #-1.cbz", None), "-1");
        assert_eq!(issue_number_from_filename("Deadpool Issue -005.cbz", None), "-5");
        assert_eq!(issue_number_from_filename("X-Men Vol -2.cbz", None), "-2");
        assert_eq!(issue_number_from_filename("Batman (2016) Issue -1.cbz", None), "-1");
    }

    #[test]
    fn issue_number_title_separators_stay_positive() {
        assert_eq!(issue_number_from_filename("Spider-Man - 1.cbz", None), "1");
        assert_eq!(issue_number_from_filename("Batman - 002.cbz", None), "2");
        assert_eq!(issue_number_from_filename("Batman 2016 #001.cbz", None), "1");
    }

    // Worklist item 9 (Kaiju No. 8): the series-name hint keeps TITLE digits out of the issue
    // number. Without it, "Kaiju No.8 v01" parsed as issue 8 — the vol token was removed, the
    // bare-number sweep found the title's 8, and every volume collapsed into one dup-flagged row.
    #[test]
    fn series_hint_strips_title_digits_before_extraction() {
        assert_eq!(issue_number_from_filename("Kaiju No.8 v01.cbz", Some("Kaiju No. 8")), "1");
        assert_eq!(issue_number_from_filename("Kaiju No. 8 v02.cbz", Some("Kaiju No. 8")), "2");
        assert_eq!(issue_number_from_filename("Kaiju No. 8 - Chapter 105.cbz", Some("Kaiju No. 8")), "105");
        assert_eq!(issue_number_from_filename("Kaiju No.8 008.cbz", Some("Kaiju No. 8")), "8");
        // A file named exactly like the series is a one-shot, not the title digit.
        assert_eq!(issue_number_from_filename("Kaiju No. 8.cbz", Some("Kaiju No. 8")), "1");
        // Status quo without the hint (documents the pre-fix behavior for unhinted callers).
        assert_eq!(issue_number_from_filename("Kaiju No.8 v01.cbz", None), "8");
        // Not a prefix / glue guard: "No" must not half-consume "Nova"; unrelated hints no-op.
        assert_eq!(issue_number_from_filename("Nova 003.cbz", Some("No")), "3");
        assert_eq!(issue_number_from_filename("Batman 005.cbz", Some("Superman")), "5");
        assert_eq!(issue_number_from_filename("Batman 005 (2016).cbz", Some("Batman")), "5");
    }

    #[test]
    fn issue_number_prefers_trailing_numbers_over_volume_tokens() {
        assert_eq!(issue_number_from_filename("Uncanny X-Men-V1-001.cbz", None), "1");
        assert_eq!(issue_number_from_filename("Uncanny X-Men-V1-023.cbz", None), "23");
        assert_eq!(issue_number_from_filename("Uncanny X-Men-V1-066.cbz", None), "66");
        assert_eq!(issue_number_from_filename("Spider-Man v2 #5.cbz", None), "5");
        assert_eq!(issue_number_from_filename("Batman Vol 2 Issue 12.cbz", None), "12");
        // Volume only as the LAST resort.
        assert_eq!(issue_number_from_filename("Batman Vol 4.cbz", None), "4");
    }

    // #239: a series kept as its own by a COLLECTED attachment names its books with the collected
    // pattern. Such a file must still map back to its #1 on a rescan, and the parent's name rule can
    // never claim it (the attachment carries the parent's own name, which never matches).
    #[test]
    fn a_retained_childs_collected_named_file_maps_back_to_its_number() {
        let file = "Absolute Batman Vol. 001 (2025).cbz";
        assert_eq!(issue_number_from_filename(file, Some("Absolute Batman")), "1");
        assert_eq!(issue_number_from_filename(file, None), "1");
        let parent_lane = [crate::attached_volumes::AttachmentNameRef { id: "att".into(), name: "Absolute Batman".into(), kind: "COLLECTED".into() }];
        assert!(crate::attached_volumes::attachment_for_filename(file, "Absolute Batman", &parent_lane).is_none());
    }

    // #203 Phase 0: annuals are their own numbering domain — "Batman Annual 001" used to parse as
    // plain issue "1" and collide with the real #1. Mirrors the Node describeIssueFromFilename tests.
    #[test]
    fn annual_descriptor_flags_and_numbers() {
        let d = |f: &str, h: Option<&str>| issue_descriptor_from_filename(f, h);
        assert_eq!(d("Batman Annual 001 (2012).cbz", None), ("1".to_string(), true));
        assert_eq!(d("Batman Annual #3.cbz", None), ("3".to_string(), true));
        assert_eq!(d("Detective Comics Annual 011 (2023) (Webrip).cbz", None), ("11".to_string(), true));
        // Year-labeled one-shot forms land as Annual #1 via the default.
        assert_eq!(d("Superman 2021 Annual.cbz", None), ("1".to_string(), true));
        assert_eq!(d("Superman Annual (2021).cbz", None), ("1".to_string(), true));
        // Regular issues stay unflagged — including bracketed annual CROSS-REFERENCES, which the
        // cross-ref stripper owns ("[Annual 2]" is a tie-in pointer, not this file's identity).
        assert_eq!(d("Batman 005 (2013).cbz", None), ("5".to_string(), false));
        assert_eq!(d("Batman 005 [Annual 2] (2013).cbz", None), ("5".to_string(), false));
        // Whole-word only.
        assert_eq!(d("Annualized Returns 003.cbz", None), ("3".to_string(), false));
        // The series-name hint carries the flag through; a series literally NAMED "… Annual"
        // consumes the token as its own prefix — no main run to collide with, so unflagged.
        assert_eq!(d("Batman Annual 001 (2012).cbz", Some("Batman")), ("1".to_string(), true));
        assert_eq!(d("Batman Annual 001 (2012).cbz", Some("Batman Annual")), ("1".to_string(), false));
    }

    // #203: ComicInfo signals — <Format> names the domain, an "Annual N"-shaped <Number> both
    // names it and numbers it, and the FILENAME token still flags a file whose ComicInfo number
    // is plain (the Mylar shape: "Batman Annual #001.cbz" tagged with Number=1, no Format).
    #[test]
    fn annual_descriptor_for_file_reads_comicinfo_signals() {
        let num = |n: &str| ScanComicInfo { number: Some(n.to_string()), ..Default::default() };
        assert_eq!(
            issue_descriptor_for_file(Some(&ScanComicInfo { number: Some("2".to_string()), format: Some("Annual".to_string()), ..Default::default() }), "x.cbz", None),
            ("2".to_string(), true)
        );
        assert_eq!(issue_descriptor_for_file(Some(&num("Annual 3")), "x.cbz", None), ("3".to_string(), true));
        assert_eq!(issue_descriptor_for_file(Some(&num("Annual")), "x.cbz", None), ("1".to_string(), true));
        assert_eq!(
            issue_descriptor_for_file(Some(&num("001")), "Batman Annual 001 (2012).cbz", None),
            ("1".to_string(), true)
        );
        // Plain everything stays plain.
        assert_eq!(issue_descriptor_for_file(Some(&num("007")), "Batman 007.cbz", None), ("7".to_string(), false));
        assert_eq!(issue_descriptor_for_file(None, "Batman 007.cbz", None), ("7".to_string(), false));
    }

    #[test]
    fn derive_meta_from_comicvine_web() {
        let info = ScanComicInfo {
            web: Some("https://comicvine.gamespot.com/spider-man/4050-12345/".to_string()),
            ..Default::default()
        };
        let d = derive_meta(&info);
        assert_eq!(d.cv_id, Some(12345));
        assert_eq!(d.metadata_source, "COMICVINE");
        assert_eq!(d.metadata_id.as_deref(), Some("12345"));
        assert!(!d.is_manga);
    }

    #[test]
    fn derive_meta_metron_and_manga_tag() {
        let info = ScanComicInfo {
            manga: Some("YesAndRightToLeft".to_string()),
            metron_id: Some("999".to_string()),
            comic_vine_volume_id: Some("4050".to_string()),
            ..Default::default()
        };
        let d = derive_meta(&info);
        assert!(d.is_manga);
        assert_eq!(d.metron_id, Some(999));
        // Metron takes precedence over ComicVine for source + metadata_id.
        assert_eq!(d.metadata_source, "METRON");
        assert_eq!(d.metadata_id.as_deref(), Some("999"));
    }

    #[test]
    fn pick_metron_series_prefers_exact_name_and_year() {
        let results: Vec<serde_json::Value> = vec![
            serde_json::json!({ "id": 10, "name": "Batman", "year_began": 1940 }),
            serde_json::json!({ "id": 20, "name": "Batman", "year_began": 2016 }),
            serde_json::json!({ "id": 30, "name": "Batman Beyond", "year_began": 2016 }),
        ];
        // Exact name + year (±1 variance) wins over the earlier plain name match.
        assert_eq!(pick_metron_series(&results, "Batman", Some(2016)), Some(20));
        assert_eq!(pick_metron_series(&results, "Batman", Some(2017)), Some(20)); // 1-year variance
        // No year → first name match.
        assert_eq!(pick_metron_series(&results, "Batman", None), Some(10));
        // No name match at all → first result.
        assert_eq!(pick_metron_series(&results, "Superman", Some(1986)), Some(10));
        // String ids (Metron sometimes serializes them) still parse.
        let stringy = vec![serde_json::json!({ "id": "77", "series": "X-Men" })];
        assert_eq!(pick_metron_series(&stringy, "X-Men", None), Some(77));
        assert_eq!(pick_metron_series(&[], "X-Men", None), None);
    }

    #[test]
    fn recompute_resolved_after_dynamic_resolution() {
        // A file carrying only a CV issue id starts COMICVINE but with no series metadata id...
        let info = ScanComicInfo { comic_vine_issue_id: Some("555".to_string()), ..Default::default() };
        let mut d = derive_meta(&info);
        assert_eq!(d.metadata_source, "COMICVINE");
        assert_eq!(d.cv_issue_id, Some(555));
        assert!(d.metadata_id.is_none());

        // ...and once resolution supplies the volume id, the series id fills in.
        d.cv_id = Some(4050);
        d.recompute_resolved();
        assert_eq!(d.metadata_id.as_deref(), Some("4050"));
        assert_eq!(d.metadata_source, "COMICVINE");

        // Metron precedence survives recompute (metron id outranks cv id).
        d.metron_id = Some(9);
        d.recompute_resolved();
        assert_eq!(d.metadata_id.as_deref(), Some("9"));
        assert_eq!(d.metadata_source, "METRON");
    }

    #[test]
    fn derive_meta_volume_year_fallback() {
        let info = ScanComicInfo { volume: Some("2019".to_string()), ..Default::default() };
        assert_eq!(derive_meta(&info).parsed_year, Some(2019));
        // Volume "0" (or non-numeric) falls back to <Year>.
        let info2 = ScanComicInfo {
            volume: Some("0".to_string()),
            year: Some("2021".to_string()),
            ..Default::default()
        };
        assert_eq!(derive_meta(&info2).parsed_year, Some(2021));
    }

    // ------------------------------------------------------------------
    // Dual-backend spike: the same end-to-end scan → re-scan → metadata-sync/embed flow runs
    // against a real Prisma-created database on EITHER backend through the Any pool.
    // Env-gated so normal `cargo test` runs skip them:
    //   OMNIBUS_SPIKE_DB     — SQLite file path (`prisma db push` of the sqlite-provider schema)
    //   OMNIBUS_SPIKE_LIB    — scratch library root for the SQLite run
    //   OMNIBUS_SPIKE_PG     — postgres:// URL (`prisma db push` of this repo's schema), e.g. a
    //                          throwaway container:
    //                          docker run --name omnibus-spike-pg -e POSTGRES_USER=spike \
    //                            -e POSTGRES_PASSWORD=spike -e POSTGRES_DB=spike \
    //                            -p 127.0.0.1:55432:5432 -d postgres:15-alpine
    //   OMNIBUS_SPIKE_PG_LIB — scratch library root for the Postgres run
    // Proves: Any-driver connect, $N binds, bool/i64/String/NULL decode, ON CONFLICT, the
    // per-dialect now/now-UTC/ISO expressions, scan idempotency, and the embed pipeline.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn sqlite_spike_end_to_end_scan() {
        let (Ok(db_path), Ok(lib_dir)) = (std::env::var("OMNIBUS_SPIKE_DB"), std::env::var("OMNIBUS_SPIKE_LIB")) else {
            eprintln!("OMNIBUS_SPIKE_DB / OMNIBUS_SPIKE_LIB unset — skipping SQLite spike test");
            return;
        };
        spike_end_to_end(&format!("file:{}", db_path), &lib_dir, crate::db::Dialect::Sqlite).await;
    }

    #[tokio::test]
    async fn postgres_spike_end_to_end_scan() {
        let (Ok(url), Ok(lib_dir)) = (std::env::var("OMNIBUS_SPIKE_PG"), std::env::var("OMNIBUS_SPIKE_PG_LIB")) else {
            eprintln!("OMNIBUS_SPIKE_PG / OMNIBUS_SPIKE_PG_LIB unset — skipping Postgres spike test");
            return;
        };
        spike_end_to_end(&url, &lib_dir, crate::db::Dialect::Postgres).await;
    }

    async fn spike_end_to_end(db_url: &str, lib_dir: &str, expected_dialect: crate::db::Dialect) {
        // Fixture: <lib>/Spike Series (2020)/Spike Series 001 (2020).cbz — a zip whose 3 image-named
        // entries make count_zip_pages report 3 (it counts entries, it never decodes).
        let series_dir = Path::new(lib_dir).join("Spike Series (2020)");
        std::fs::create_dir_all(&series_dir).expect("create fixture series dir");
        let cbz = series_dir.join("Spike Series 001 (2020).cbz");
        {
            use std::io::Write as _;
            let f = File::create(&cbz).expect("create fixture cbz");
            let mut zw = zip::ZipWriter::new(f);
            for name in ["01.jpg", "02.jpg", "03.jpg"] {
                zw.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
                zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            }
            zw.finish().unwrap();
        }

        let db = crate::db::Db::connect(db_url, 2).await.expect("Any-driver connect");
        assert_eq!(db.dialect, expected_dialect);
        let lib_dir = lib_dir.to_string();

        // Seed the Library row the scan reads its isManga baseline from. isManga=true exercises the
        // bool decode AND short-circuits manga detection before its AniList network tier.
        sqlx::query(
            r#"INSERT INTO "Library" (id, name, path, "isManga", "isDefault", "defaultAccess")
               VALUES ($1, $2, $3, true, false, false) ON CONFLICT DO NOTHING"#,
        )
        .bind("spike_lib")
        .bind("Spike Library")
        .bind(&lib_dir)
        .execute(&db.pool)
        .await
        .expect("seed Library row");

        scan_library(db.clone(), lib_dir.clone(), "spike_lib".to_string(), None).await.expect("first scan");

        let series_count: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "Series" WHERE "libraryId" = 'spike_lib'"#)
            .fetch_one(&db.pool).await.unwrap();
        assert_eq!(series_count, 1, "exactly one series indexed");

        // isManga/createdAt are CAST for the Any driver: SQLite's BOOLEAN- and DATETIME-declared
        // columns have no Any mapping (same reason as the isManga read in scan_library). createdAt
        // is read as epoch-ms TEXT via a per-dialect expression: SQLite stores Prisma DateTime as
        // epoch-ms already; Postgres converts its timestamp with EXTRACT(EPOCH ...).
        let created_expr = match db.dialect {
            crate::db::Dialect::Sqlite => r#"CAST("createdAt" AS TEXT)"#,
            crate::db::Dialect::Postgres => r#"CAST(CAST(EXTRACT(EPOCH FROM "createdAt") * 1000 AS BIGINT) AS TEXT)"#,
        };
        let row = sqlx::query(sqlx::AssertSqlSafe(format!(r#"SELECT id, name, CAST("isManga" AS INTEGER) AS "isManga", "matchState", {created_expr} AS "createdAt" FROM "Series" WHERE "libraryId" = 'spike_lib'"#)))
            .fetch_one(&db.pool).await.unwrap();
        assert_eq!(row.get::<String, _>("name"), "Spike Series");
        assert_eq!(row.get::<i64, _>("isManga"), 1, "isManga reads back as 1 through CAST");
        assert_eq!(row.get::<String, _>("matchState"), "UNMATCHED");
        // now_expr() must have written a sane "now" (sanity: within a day of the host clock).
        let created_ms: i64 = row.get::<String, _>("createdAt").parse().expect("createdAt is an integer");
        let sys_now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        assert!((sys_now_ms - created_ms).abs() < 24 * 3600 * 1000, "createdAt is epoch-ms, got {}", created_ms);

        let issue = sqlx::query(r#"SELECT number, status, "pageCount" FROM "Issue" WHERE "seriesId" = $1"#)
            .bind(row.get::<String, _>("id"))
            .fetch_one(&db.pool).await.unwrap();
        assert_eq!(issue.get::<String, _>("number"), "1");
        assert_eq!(issue.get::<String, _>("status"), "DOWNLOADED");
        assert_eq!(issue.get::<i64, _>("pageCount"), 3);

        // NULL round-trip through Any (sqlx >= 0.8 required): the ghost sweep reads Option columns
        // that are NULL on real libraries (Series.seriesGroup here, NULL for a ComicInfo-less
        // fixture). On sqlx 0.7 this errored with "Option<T> is not compatible with SQL type NULL".
        let group: Option<String> = sqlx::query_scalar(r#"SELECT "seriesGroup" FROM "Series" WHERE "libraryId" = 'spike_lib'"#)
            .fetch_one(&db.pool).await.expect("Option<String> read of a NULL column");
        assert_eq!(group, None);

        // Second scan: idempotent (dedupe via existing filePath map) and exercises the ghost-sweep
        // read paths (Series bool/Option<bool> reads, Issue joins) against live rows.
        scan_library(db.clone(), lib_dir.clone(), "spike_lib".to_string(), None).await.expect("second scan");
        let series_count2: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "Series" WHERE "libraryId" = 'spike_lib'"#)
            .fetch_one(&db.pool).await.unwrap();
        let issue_count2: i64 = sqlx::query_scalar(
            r#"SELECT COUNT(*) FROM "Issue" i JOIN "Series" s ON i."seriesId" = s.id WHERE s."libraryId" = 'spike_lib'"#,
        )
        .fetch_one(&db.pool).await.unwrap();
        assert_eq!(series_count2, 1, "re-scan must not duplicate the series");
        assert_eq!(issue_count2, 1, "re-scan must not duplicate the issue");

        // Ported metadata pipeline, no network needed: a LOCAL-source series skips the
        // provider fetch but still runs the CAST/ISO series select, the embed job (a REAL
        // ComicInfo.xml injection into the fixture cbz via metadata_writer), and the
        // updatedAt/lastMetadataSync bump through the per-dialect now/now-UTC expressions.
        let series_id_owned: String = row.get("id");
        crate::metadata::sync_metadata(db.clone(), Some(vec![series_id_owned.clone()]), false, None)
            .await
            .expect("sync_metadata through the Any pool");

        let last_sync: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            r#"SELECT {} FROM "Series" WHERE id = $1"#,
            db.iso_utc_expr(r#""lastMetadataSync""#)
        )))
        .bind(&series_id_owned)
        .fetch_one(&db.pool)
        .await
        .expect("read lastMetadataSync via iso_utc_expr");
        let iso = last_sync.expect("lastMetadataSync set by sync_metadata");
        assert!(
            iso.len() == 20 && iso.ends_with('Z') && iso.contains('T'),
            "ISO-8601Z shape from iso_utc_expr, got {}",
            iso
        );

        let f = File::open(&cbz).unwrap();
        let mut za = ZipArchive::new(f).unwrap();
        let has_comicinfo = (0..za.len()).any(|i| {
            za.by_index(i).map(|e| e.name().is_ok_and(|n| n.eq_ignore_ascii_case("comicinfo.xml"))).unwrap_or(false)
        });
        assert!(has_comicinfo, "embed job wrote ComicInfo.xml into the fixture cbz");
    }

    // ------------------------------------------------------------------
    // #203 field report (anacronismo): rows born from the Node series-page reconciler carry only
    // number/domain/filePath — no narrative fields — so an annual's own ComicInfo.xml was never
    // read and views fell back to the series synopsis. Scan step 5I heals every such bare
    // file-backed row by reading its file's ComicInfo, fill-blank; filled rows are never touched.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn bare_row_heal_reads_comicinfo_fill_blank_only() {
        let base = std::env::temp_dir().join(format!("omnibus_5i_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let series_dir = base.join("Batman (2011)");
        std::fs::create_dir_all(&series_dir).expect("create fixture series dir");

        // The annual cbz carries its OWN ComicInfo (the Mylar shape) — title, synopsis, writer.
        let annual_cbz = series_dir.join("Batman Annual 001 (2012).cbz");
        {
            use std::io::Write as _;
            let f = File::create(&annual_cbz).expect("create annual cbz");
            let mut zw = zip::ZipWriter::new(f);
            zw.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(br#"<?xml version="1.0"?><ComicInfo><Title>First Annual</Title><Number>1</Number><Format>Annual</Format><Summary>The annual's own synopsis.</Summary><Writer>Scott Snyder</Writer><Year>2012</Year><Month>5</Month></ComicInfo>"#).unwrap();
            zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.finish().unwrap();
        }
        // A second file whose ComicInfo must NOT overwrite its already-filled row.
        let filled_cbz = series_dir.join("Batman 001 (2011).cbz");
        {
            use std::io::Write as _;
            let f = File::create(&filled_cbz).expect("create filled cbz");
            let mut zw = zip::ZipWriter::new(f);
            zw.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(br#"<?xml version="1.0"?><ComicInfo><Title>WRONG</Title><Summary>WRONG</Summary><Writer>WRONG</Writer></ComicInfo>"#).unwrap();
            zw.finish().unwrap();
        }

        let db_file = base.join("heal.db");
        File::create(&db_file).expect("pre-create sqlite file");
        let db_url = format!("file:{}", db_file.to_string_lossy().replace('\\', "/"));
        let db = crate::db::Db::connect(&db_url, 2).await.expect("connect file-backed sqlite");
        for ddl in [
            r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, "libraryId" TEXT, "folderPath" TEXT, name TEXT)"#,
            r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, number TEXT, "isAnnual" INTEGER DEFAULT 0,
                "filePath" TEXT, name TEXT, description TEXT, "releaseDate" TEXT, genres TEXT, writers TEXT, artists TEXT,
                "coverArtists" TEXT, colorists TEXT, letterers TEXT, characters TEXT, teams TEXT, locations TEXT,
                "storyArcs" TEXT, inker TEXT, editor TEXT, translator TEXT, tags TEXT, "mainCharacterOrTeam" TEXT,
                "alternateSeries" TEXT, "alternateNumber" TEXT, "alternateCount" INTEGER, "storyArcNumber" TEXT,
                gtin TEXT, notes TEXT, "scanInformation" TEXT, review TEXT, "communityRating" REAL,
                "blackAndWhite" INTEGER, "updatedAt" TEXT)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.expect("create schema");
        }
        sqlx::query(r#"INSERT INTO "Series" (id, "libraryId", "folderPath", name) VALUES ('s1', 'lib1', $1, 'Batman')"#)
            .bind(series_dir.to_string_lossy().to_string()).execute(&db.pool).await.unwrap();
        // Bare row (the reconciler shape): number + domain + file, nothing narrative.
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, "isAnnual", "filePath") VALUES ('i_annual', 's1', '1', 1, $1)"#)
            .bind(annual_cbz.to_string_lossy().to_string()).execute(&db.pool).await.unwrap();
        // Filled row: every narrative-core field present — must be untouched.
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, "isAnnual", "filePath", name, description, writers) VALUES ('i_filled', 's1', '1', 0, $1, 'Real Name', 'Real Desc', '["Real Writer"]')"#)
            .bind(filled_cbz.to_string_lossy().to_string()).execute(&db.pool).await.unwrap();

        let healed = heal_bare_issue_rows(&db, "lib1", 2).await;
        assert_eq!(healed, 1, "exactly the bare row heals");

        let row = sqlx::query(r#"SELECT name, description, writers, "releaseDate" FROM "Issue" WHERE id = 'i_annual'"#)
            .fetch_one(&db.pool).await.unwrap();
        assert_eq!(row.get::<String, _>("name"), "First Annual");
        assert_eq!(row.get::<String, _>("description"), "The annual's own synopsis.");
        assert!(row.get::<String, _>("writers").contains("Scott Snyder"));
        assert_eq!(row.get::<String, _>("releaseDate"), "2012-05-01");

        let filled = sqlx::query(r#"SELECT name, description, writers FROM "Issue" WHERE id = 'i_filled'"#)
            .fetch_one(&db.pool).await.unwrap();
        assert_eq!(filled.get::<String, _>("name"), "Real Name");
        assert_eq!(filled.get::<String, _>("description"), "Real Desc");
        assert_eq!(filled.get::<String, _>("writers"), r#"["Real Writer"]"#);

        // Idempotent: the healed row no longer matches the bare predicate.
        assert_eq!(heal_bare_issue_rows(&db, "lib1", 2).await, 0, "second pass is a no-op");

        let _ = std::fs::remove_dir_all(&base);
    }

    /// Minimal Prisma-shaped schema — just the columns the scan/embed/export paths touch. Shared by
    /// the round trip and the #255 scan tests.
    async fn scan_schema(db: &crate::db::Db) {
    for ddl in [
        r#"CREATE TABLE "Library" (id TEXT PRIMARY KEY, name TEXT, path TEXT, "isManga" INTEGER DEFAULT 0)"#,
        r#"CREATE TABLE "Request" ("volumeId" TEXT, status TEXT)"#,
        r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#,
        r#"CREATE TABLE "ReadProgress" ("issueId" TEXT)"#,
        r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, "folderPath" TEXT, name TEXT, year INTEGER, publisher TEXT,
            "metadataId" TEXT, "metadataSource" TEXT, "matchState" TEXT, "cvId" INTEGER, "metronId" INTEGER,
            "isManga" INTEGER DEFAULT 0, "mangaType" TEXT, "seriesGroup" TEXT, "libraryId" TEXT, description TEXT, status TEXT,
            "bookType" TEXT, "bookTypeSource" TEXT, genres TEXT, universe TEXT, monitored INTEGER DEFAULT 0, "coverUrl" TEXT,
            "remoteCoverUrl" TEXT, "hasCustomCover" INTEGER DEFAULT 0, "seriesJsonWritten" INTEGER DEFAULT 0,
            writers TEXT, artists TEXT, "coverArtists" TEXT, colorists TEXT, letterers TEXT, characters TEXT,
            teams TEXT, locations TEXT, "storyArcs" TEXT, inker TEXT, editor TEXT, translator TEXT,
            imprint TEXT, tags TEXT, format TEXT, "languageISO" TEXT, "ageRating" TEXT,
            "communityRating" REAL, "blackAndWhite" INTEGER, gtin TEXT, notes TEXT, "scanInformation" TEXT,
            review TEXT, "mainCharacterOrTeam" TEXT, "alternateSeries" TEXT, "alternateNumber" TEXT,
            "alternateCount" INTEGER, "storyArcNumber" TEXT,
            "createdAt" TEXT, "updatedAt" TEXT, UNIQUE("metadataSource", "metadataId"))"#,
        r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataId" TEXT, "metadataSource" TEXT,
            "matchState" TEXT, number TEXT, "isAnnual" INTEGER DEFAULT 0, status TEXT, "filePath" TEXT, "pageCount" INTEGER DEFAULT 0,
            name TEXT, description TEXT, "releaseDate" TEXT, genres TEXT, writers TEXT, artists TEXT,
            "coverArtists" TEXT, colorists TEXT, letterers TEXT, characters TEXT, teams TEXT, locations TEXT,
            "storyArcs" TEXT, inker TEXT, editor TEXT, translator TEXT,
            tags TEXT, "mainCharacterOrTeam" TEXT, "alternateSeries" TEXT, "alternateNumber" TEXT,
            "alternateCount" INTEGER, "storyArcNumber" TEXT, gtin TEXT, notes TEXT,
            "scanInformation" TEXT, review TEXT, "communityRating" REAL, "blackAndWhite" INTEGER,
            universe TEXT, "hasCustomMetadata" INTEGER DEFAULT 0, "hasCustomCover" INTEGER DEFAULT 0,
            "coverUrl" TEXT, "attachedVolumeId" TEXT, "fileAddedAt" INTEGER, "createdAt" TEXT, "updatedAt" TEXT)"#,
        // #203 Phase 1: the round-trip's embed + series.json legs both reach for it.
        r#"CREATE TABLE "AttachedVolume" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataSource" TEXT,
            "volumeId" TEXT, kind TEXT, name TEXT, "startYear" INTEGER, "issueCount" INTEGER DEFAULT 0,
            "retained" BOOLEAN NOT NULL DEFAULT false, "lastSyncedAt" TEXT, "createdAt" TEXT, "updatedAt" TEXT)"#,
    ] {
        sqlx::query(ddl).execute(&db.pool).await.expect("create schema");
    }
    }

    /// A series folder of its own with one library, for the 5B repoint tests below (item 31).
    async fn repoint_fixture(tag: &str) -> (std::path::PathBuf, std::path::PathBuf, crate::db::Db) {
        let base = std::env::temp_dir().join(format!("omnibus_{}_{}", tag, Uuid::new_v4()));
        let series_dir = base.join("BOOM! Studios").join("Power Rangers Prime (2024)");
        std::fs::create_dir_all(&series_dir).unwrap();
        let db_file = base.join("repoint.db");
        File::create(&db_file).unwrap();
        let db = crate::db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        scan_schema(&db).await;
        sqlx::query(r#"INSERT INTO "Library" (id, name, path) VALUES ('lib', 'Comics', $1)"#)
            .bind(base.to_string_lossy().replace('\\', "/")).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Series" (id, "folderPath", name, year, publisher, "metadataId", "metadataSource", "matchState", "libraryId")
                       VALUES ('prp', $1, 'Power Rangers Prime', 2024, 'BOOM! Studios', '161049', 'COMICVINE', 'MATCHED', 'lib')"#)
            .bind(series_dir.to_string_lossy().replace('\\', "/")).execute(&db.pool).await.unwrap();
        (base, series_dir, db)
    }

    fn page_cbz(dir: &Path, name: &str) -> String {
        use std::io::Write as _;
        let p = dir.join(name);
        let mut zw = zip::ZipWriter::new(File::create(&p).unwrap());
        zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
        zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
        zw.finish().unwrap();
        p.to_string_lossy().replace('\\', "/")
    }

    async fn files_for_number(db: &crate::db::Db, number: &str) -> Vec<(String, Option<String>)> {
        sqlx::query_as(r#"SELECT id, "filePath" FROM "Issue" WHERE number = $1 ORDER BY id"#)
            .bind(number).fetch_all(&db.pool).await.unwrap()
    }

    // beta.037: the shared table (also read by __tests__/lib/utils/manga-issue-parity.test.ts): manga
    // mode reads each name as the table says, and comic mode is today's wherever the twins agree.
    #[test]
    fn manga_mode_reads_the_shared_parity_table() {
        #[derive(serde::Deserialize)]
        struct Case { file: String, hint: Option<String>, comic: Option<String>, manga: String }
        #[derive(serde::Deserialize)]
        struct Table { cases: Vec<Case> }
        let table: Table = serde_json::from_str(include_str!("../tests/fixtures/manga_issue_parity.json")).expect("manga_issue_parity.json parses");
        assert!(table.cases.len() >= 20);
        for c in &table.cases {
            assert_eq!(descriptor_from_filename(&c.file, c.hint.as_deref(), true), (c.manga.clone(), false), "manga mode: {} (hint {:?})", c.file, c.hint);
            if let Some(comic) = &c.comic {
                assert_eq!(issue_descriptor_from_filename(&c.file, c.hint.as_deref()), (comic.clone(), false), "comic mode: {} (hint {:?})", c.file, c.hint);
                assert_eq!(descriptor_from_filename(&c.file, c.hint.as_deref(), false), (comic.clone(), false), "comic mode: {}", c.file);
            }
        }
    }

    #[test]
    fn manga_mode_keeps_explicit_markers_and_annuals() {
        assert_eq!(descriptor_from_filename("Berserk v03 #7.cbz", None, true).0, "7");
        assert_eq!(descriptor_from_filename("Berserk Issue 7 c025.cbz", None, true).0, "7");
        assert_eq!(descriptor_from_filename("Berserk Annual 2 v03.cbz", None, true), ("2".to_string(), true));
        assert_eq!(descriptor_from_filename("Berserk v05-01.cbz", None, true).0, "5");
        assert_eq!(descriptor_from_filename("Berserk v03 c025-017.cbz", None, true).0, "25");
        assert_eq!(descriptor_from_filename("Berserk Vol. 2 – 4.cbz", None, true).0, "2");
        assert_eq!(descriptor_from_filename("Berserk Vol. 3 Chapters 17~25.cbz", None, true).0, "3");
        assert_eq!(descriptor_from_filename("Berserk Vol. 1234 c7.cbz", None, true).0, "7");
        assert_eq!(descriptor_from_filename("Berserk c2100.cbz", None, true).0, "2100");
        assert_eq!(descriptor_from_filename("Berserk Chapter 2000.cbz", None, true).0, "2000");
        assert_eq!(descriptor_from_filename("烈火 第１２卷.cbz", None, true).0, "12");
        assert_eq!(descriptor_from_filename("烈火 第５话.cbz", None, true).0, "5");
        // A guard that fails moves the search on by one byte, as the twin's lookbehind does.
        assert_eq!(descriptor_from_filename("Berserk xv3-v05.cbz", None, true).0, "5");
        assert_eq!(descriptor_from_filename("Berserk c2c3.cbz", None, true).0, "3");
        assert_eq!(descriptor_from_filename("Berserk Arch5.cbz", None, true).0, "1");
        // A volume range outranks a lone chapter beside it.
        assert_eq!(descriptor_from_filename("Berserk v01-05 c003.cbz", None, true).0, "1");
        // Fullwidth 0 and 9, the ends of the range.
        assert_eq!(descriptor_from_filename("ベルセルク 第１０巻.cbz", None, true).0, "10");
        assert_eq!(descriptor_from_filename("ベルセルク 第１９話.cbz", None, true).0, "19");
    }

    /// A library of its own (comic or manga) for the beta.037 scans below.
    async fn manga_scan_fixture(tag: &str, library_is_manga: bool) -> (std::path::PathBuf, crate::db::Db) {
        let base = std::env::temp_dir().join(format!("omnibus_{}_{}", tag, Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let db_file = base.join("manga.db");
        File::create(&db_file).unwrap();
        let db = crate::db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        scan_schema(&db).await;
        sqlx::query(r#"INSERT INTO "Library" (id, name, path, "isManga") VALUES ('lib', 'Library', $1, $2)"#)
            .bind(base.to_string_lossy().replace('\\', "/")).bind(i64::from(library_is_manga)).execute(&db.pool).await.unwrap();
        (base, db)
    }

    async fn series_numbers(db: &crate::db::Db, series_id: &str) -> Vec<(String, String)> {
        let rows: Vec<(String, Option<String>)> = sqlx::query_as(r#"SELECT number, "filePath" FROM "Issue" WHERE "seriesId" = $1 ORDER BY "filePath""#)
            .bind(series_id).fetch_all(&db.pool).await.unwrap();
        rows.into_iter().map(|(n, f)| (n, f.map(|f| Path::new(&f).file_name().unwrap().to_string_lossy().to_string()).unwrap_or_default())).collect()
    }

    // beta.038: the scanner's comic readers (orphan evidence, attached volumes, every caller that isn't a
    // manga series' file) never read in manga mode - "Swamp Thing v2 021" is #21, not volume 2.
    #[test]
    fn the_comic_readers_never_use_manga_mode() {
        assert_eq!(issue_descriptor_for_file(None, "Swamp Thing v2 021.cbz", Some("Swamp Thing")).0, "21");
        assert_eq!(issue_descriptor_for_file(None, "Daredevil v6 001 (2019).cbz", None).0, "1");
        assert_eq!(issue_descriptor_from_filename("Superman v3 018 (2012).cbz", Some("Superman")).0, "18");
    }

    // beta.038: a new folder in a comic library, from a Western publisher, is read as comics at both
    // places the scan reads its names: the rows (#21 and #22, not volume 2 twice) and the #194 check
    // (two files sharing one embedded id under two numbers - the id is distrusted, as before; read as
    // manga both would be "2" and the shared id would be trusted).
    #[tokio::test]
    async fn a_new_comic_folder_is_read_as_comics_not_manga() {
        let (base, db) = manga_scan_fixture("m038_comic_folder", false).await;
        let dir = base.join("DC Comics").join("Swamp Thing (1982)");
        std::fs::create_dir_all(&dir).unwrap();
        for n in ["021", "022"] {
            use std::io::Write as _;
            let mut zw = zip::ZipWriter::new(File::create(dir.join(format!("Swamp Thing v2 {n}.cbz"))).unwrap());
            zw.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(br#"<?xml version="1.0"?><ComicInfo><Series>Swamp Thing</Series><Publisher>DC Comics</Publisher><Notes>Tagged with ComicTagger using info from Comic Vine [Issue ID 4242]</Notes></ComicInfo>"#).unwrap();
            zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.finish().unwrap();
        }
        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");
        let (sid, manga): (String, i64) = sqlx::query_as(r#"SELECT id, CAST("isManga" AS INTEGER) FROM "Series" WHERE name = 'Swamp Thing'"#)
            .fetch_one(&db.pool).await.unwrap();
        assert_eq!(manga, 0, "a DC Comics folder in a comic library is a comic");
        assert_eq!(series_numbers(&db, &sid).await, vec![
            ("21".to_string(), "Swamp Thing v2 021.cbz".to_string()),
            ("22".to_string(), "Swamp Thing v2 022.cbz".to_string()),
        ]);
        let ids: Vec<Option<String>> = sqlx::query_scalar(r#"SELECT "metadataId" FROM "Issue" WHERE "seriesId" = $1 ORDER BY number"#)
            .bind(&sid).fetch_all(&db.pool).await.unwrap();
        assert_eq!(ids.len(), 2);
        assert!(ids.iter().all(|id| id.as_deref() != Some("4242")), "one id under #21 and #22 is the #194 mistag: neither row trusts it: {ids:?}");
        db.pool.close().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    // beta.071: a title AniList didn't answer for (it is paused here) comes in as a comic, and one with a
    // provider match is kept as undecided for the background job. A Western publisher's is decided.
    #[tokio::test]
    async fn a_scan_keeps_the_titles_anilist_did_not_decide() {
        use std::io::Write as _;
        let (base, db) = manga_scan_fixture("undecided", false).await;
        sqlx::query(r#"CREATE TABLE "MangaVerdict" (id TEXT PRIMARY KEY, "metadataSource" TEXT NOT NULL, "volumeId" TEXT NOT NULL, verdict TEXT NOT NULL, source TEXT NOT NULL, "mangaType" TEXT, evidence TEXT, "checkedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE("metadataSource", "volumeId"))"#)
            .execute(&db.pool).await.unwrap();
        let end = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64 + 600_000;
        sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('lookup_pause_anilist', $1)"#)
            .bind(format!(r#"{{"blockedUntil":{end},"reason":"rate_limited","since":1,"strikes":1,"updatedAt":1}}"#)).execute(&db.pool).await.unwrap();
        for (name, publisher, tag) in [
            ("Unplaced", "Nobody Knows Press", "<ComicVineVolumeId>71</ComicVineVolumeId>"),
            ("Swamp Thing", "DC Comics", "<ComicVineVolumeId>72</ComicVineVolumeId>"),
            ("Untagged", "Nobody Knows Press", ""),
        ] {
            let dir = base.join(publisher).join(name);
            std::fs::create_dir_all(&dir).unwrap();
            let mut zw = zip::ZipWriter::new(File::create(dir.join(format!("{name} 001.cbz"))).unwrap());
            zw.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(format!("<ComicInfo><Series>{name}</Series><Publisher>{publisher}</Publisher>{tag}</ComicInfo>").as_bytes()).unwrap();
            zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.finish().unwrap();
        }
        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");
        let series: Vec<(String, i64)> = sqlx::query_as(r#"SELECT name, CAST("isManga" AS INTEGER) FROM "Series" ORDER BY name"#).fetch_all(&db.pool).await.unwrap();
        assert_eq!(series, [("Swamp Thing".to_string(), 0), ("Unplaced".to_string(), 0), ("Untagged".to_string(), 0)]);
        let kept: Vec<(String, String, String, String)> = sqlx::query_as(r#"SELECT "metadataSource", "volumeId", verdict, source FROM "MangaVerdict""#).fetch_all(&db.pool).await.unwrap();
        assert_eq!(kept, [("COMICVINE".to_string(), "71".to_string(), "UNKNOWN".to_string(), "ANILIST".to_string())]);
        db.pool.close().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    // beta.071: a number the file doesn't name is no number - the scan's #1 is only where it is filed.
    #[test]
    fn a_file_without_a_number_says_so() {
        let stated = |info: Option<&ScanComicInfo>, f: &str, hint: Option<&str>, manga: bool| stated_descriptor_for_file(info, f, hint, manga);
        assert_eq!(stated(None, "Nova.cbz", None, false), (None, false));
        assert_eq!(stated(None, "Nova.cbz", Some("Nova"), false), (None, false));
        assert_eq!(stated(None, "Nova (2013).cbz", Some("Nova"), false), (None, false));
        assert_eq!(stated(None, "Kaiju No. 8 (2020).cbz", Some("Kaiju No. 8"), true), (None, false));
        assert_eq!(stated(None, "Superman 2021 Annual.cbz", None, false), (None, true));
        assert_eq!(stated(None, "Nova 001.cbz", None, false), (Some("1".to_string()), false));
        assert_eq!(stated(None, "Nova Vol. 1.cbz", None, false), (Some("1".to_string()), false));
        assert_eq!(stated(Some(&ScanComicInfo { number: Some("1".into()), ..Default::default() }), "Nova.cbz", None, false), (Some("1".to_string()), false));
        // Filed as before.
        assert_eq!(descriptor_for_file(None, "Nova.cbz", None, false), ("1".to_string(), false));
        assert_eq!(descriptor_for_file(None, "Superman 2021 Annual.cbz", None, false), ("1".to_string(), true));
    }

    // beta.037: a new folder of chapter files in a manga library used to collapse onto #1 (a bare "c"
    // read as no number) - one row, the rest left unlinked. Each chapter now has its own.
    #[tokio::test]
    async fn a_new_manga_folder_of_chapter_files_gives_each_its_own_number() {
        let (base, db) = manga_scan_fixture("m3_new_folder", true).await;
        let dir = base.join("Dark Horse").join("Berserk (1989)");
        std::fs::create_dir_all(&dir).unwrap();
        for n in ["001", "002", "003"] {
            page_cbz(&dir, &format!("Berserk c{n}.cbz"));
        }
        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");
        let sid: String = sqlx::query_scalar(r#"SELECT id FROM "Series" WHERE name = 'Berserk'"#).fetch_one(&db.pool).await.unwrap();
        assert_eq!(series_numbers(&db, &sid).await, vec![
            ("1".to_string(), "Berserk c001.cbz".to_string()),
            ("2".to_string(), "Berserk c002.cbz".to_string()),
            ("3".to_string(), "Berserk c003.cbz".to_string()),
        ]);
        db.pool.close().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    // beta.037: a new file in an EXISTING series is read in manga mode when the series is manga - by its
    // own flag, or its library's - and the title's digits are no longer its number ("Mob Psycho 100
    // v05" is volume 5, not #100). A comic series beside it keeps today's reading.
    #[tokio::test]
    async fn a_new_file_in_an_existing_manga_series_is_read_as_its_volume() {
        for (library_is_manga, series_is_manga, comic_reads) in [(false, 1_i64, "100"), (true, 0_i64, "5")] {
            let (base, db) = manga_scan_fixture("m3_existing", library_is_manga).await;
            for (id, name, manga) in [("mob", "Mob Psycho 100", series_is_manga), ("comic", "Psycho Comic 100", 0)] {
                let dir = base.join("Viz").join(format!("{name} (2012)"));
                std::fs::create_dir_all(&dir).unwrap();
                sqlx::query(r#"INSERT INTO "Series" (id, "folderPath", name, year, publisher, "metadataId", "metadataSource", "matchState", "libraryId", "isManga")
                               VALUES ($1, $2, $3, 2012, 'Viz', $1, 'COMICVINE', 'MATCHED', 'lib', $4)"#)
                    .bind(id).bind(dir.to_string_lossy().replace('\\', "/")).bind(name).bind(manga).execute(&db.pool).await.unwrap();
                page_cbz(&dir, &format!("{name} v05.cbz"));
            }
            scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");
            assert_eq!(series_numbers(&db, "mob").await, vec![("5".to_string(), "Mob Psycho 100 v05.cbz".to_string())], "library manga: {library_is_manga}");
            assert_eq!(series_numbers(&db, "comic").await, vec![(comic_reads.to_string(), "Psycho Comic 100 v05.cbz".to_string())], "library manga: {library_is_manga}");
            db.pool.close().await;
            let _ = std::fs::remove_dir_all(&base);
        }
    }

    // Item 31: two copies of one issue in a series folder (one with the row, one a scan found
    // beside it) used to trade the row on every scan - the "new" copy took it, which made the
    // other one new for the next scan. A row whose file is still on disk keeps it; the copy stays
    // unlinked (Diagnostics' Orphaned Files lists it as an issue the series already has).
    #[tokio::test]
    async fn two_copies_of_one_issue_never_trade_the_row_between_scans() {
        let (base, series_dir, db) = repoint_fixture("item31_copies").await;
        let kept = page_cbz(&series_dir, "Power Rangers Prime #001.cbz");
        page_cbz(&series_dir, "Power Rangers Prime 001 (2024).cbz");
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, status, "filePath", "metadataId", "metadataSource", "matchState")
                       VALUES ('issue_1', 'prp', '1', 'DOWNLOADED', $1, '1083785', 'COMICVINE', 'MATCHED')"#)
            .bind(&kept).execute(&db.pool).await.unwrap();

        for scan in 1..=2 {
            scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");
            assert_eq!(files_for_number(&db, "1").await, vec![("issue_1".to_string(), Some(kept.clone()))],
                "scan {scan}: the row keeps the file it had, and the copy gets no row");
        }
        db.pool.close().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    // The repoint stays for what it is for: a file renamed on disk takes its row back.
    #[tokio::test]
    async fn a_renamed_file_takes_its_row_back() {
        let (base, series_dir, db) = repoint_fixture("item31_renamed").await;
        let gone = series_dir.join("Power Rangers Prime #002 (old name).cbz").to_string_lossy().replace('\\', "/");
        let renamed = page_cbz(&series_dir, "Power Rangers Prime #002.cbz");
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, status, "filePath", "metadataId", "metadataSource", "matchState")
                       VALUES ('issue_2', 'prp', '2', 'DOWNLOADED', $1, '1083786', 'COMICVINE', 'MATCHED')"#)
            .bind(&gone).execute(&db.pool).await.unwrap();

        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");

        assert_eq!(files_for_number(&db, "2").await, vec![("issue_2".to_string(), Some(renamed))]);
        db.pool.close().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    // A folder scan (an import's, a Move into series') skips the ghost pass, so the row still holds
    // the old, missing path when 5B sees the renamed file: the file on disk is what decides.
    #[tokio::test]
    async fn a_renamed_file_takes_its_row_back_in_a_folder_scan_too() {
        let (base, series_dir, db) = repoint_fixture("item31_renamed_folder").await;
        let gone = series_dir.join("Power Rangers Prime #002 (old name).cbz").to_string_lossy().replace('\\', "/");
        let renamed = page_cbz(&series_dir, "Power Rangers Prime #002.cbz");
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, status, "filePath", "metadataId", "metadataSource", "matchState")
                       VALUES ('issue_2', 'prp', '2', 'DOWNLOADED', $1, '1083786', 'COMICVINE', 'MATCHED')"#)
            .bind(&gone).execute(&db.pool).await.unwrap();

        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(),
            Some(series_dir.to_string_lossy().replace('\\', "/"))).await.expect("folder scan");

        assert_eq!(files_for_number(&db, "2").await, vec![("issue_2".to_string(), Some(renamed))]);
        db.pool.close().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    // Two new copies of one number in a single scan: the first gets the new row, the second no
    // longer takes it over within the same scan - so the next scan finds nothing to trade.
    #[tokio::test]
    async fn two_new_copies_in_one_scan_settle_on_one_row_and_stay() {
        let (base, series_dir, db) = repoint_fixture("item31_new").await;
        page_cbz(&series_dir, "Power Rangers Prime #003.cbz");
        page_cbz(&series_dir, "Power Rangers Prime 003 (2024).cbz");

        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");
        let first = files_for_number(&db, "3").await;
        assert_eq!(first.len(), 1, "one row for #3: {first:?}");
        assert!(first[0].1.as_deref().is_some_and(|f| Path::new(f).is_file()), "{first:?}");

        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("rescan");
        assert_eq!(files_for_number(&db, "3").await, first, "the next scan leaves it where it is");
        db.pool.close().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    // #257: a series folder holding the run's issues AND a local collected edition's books. New
    // files land in it: the run's "#001" and the edition's "Vol. 002". Each must take its OWN slot —
    // the single never repoints the trade's "Vol. 1" row (it used to: same number, same series), and
    // the trade's book never repoints the run's "#2"; the edition's new book joins its lane at once.
    #[tokio::test]
    async fn new_files_beside_a_collected_edition_never_repoint_each_others_rows() {
        let base = std::env::temp_dir().join(format!("omnibus_lane257_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let series_dir = base.join("BOOM! Studios").join("Power Rangers Prime (2024)");
        std::fs::create_dir_all(&series_dir).unwrap();
        let cbz = |name: &str| -> String {
            use std::io::Write as _;
            let p = series_dir.join(name);
            let mut zw = zip::ZipWriter::new(File::create(&p).unwrap());
            zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.finish().unwrap();
            p.to_string_lossy().replace('\\', "/")
        };
        let tpb1 = cbz("Power Rangers Prime TPB Vol. 001 (2025).cbz");
        let run2 = cbz("Power Rangers Prime #002.cbz");
        let run1_new = cbz("Power Rangers Prime #001.cbz");
        let tpb2_new = cbz("Power Rangers Prime TPB Vol. 002 (2025).cbz");

        let db_file = base.join("lane.db");
        File::create(&db_file).unwrap();
        let db = crate::db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        scan_schema(&db).await;
        let folder = series_dir.to_string_lossy().replace('\\', "/");
        sqlx::query(r#"INSERT INTO "Library" (id, name, path) VALUES ('lib', 'Comics', $1)"#)
            .bind(base.to_string_lossy().replace('\\', "/")).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Series" (id, "folderPath", name, year, publisher, "metadataId", "metadataSource", "matchState", "libraryId")
                       VALUES ('prp', $1, 'Power Rangers Prime', 2024, 'BOOM! Studios', '161049', 'COMICVINE', 'MATCHED', 'lib')"#)
            .bind(&folder).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name)
                       VALUES ('att_tpb', 'prp', 'LOCAL', 'local_x', 'COLLECTED', 'Power Rangers Prime TPB')"#)
            .execute(&db.pool).await.unwrap();
        for (id, number, file, lane, meta) in [
            ("book_1", "1", &tpb1, Some("att_tpb"), "local_att_tpb_1"),
            ("issue_2", "2", &run2, None, "1083786"),
        ] {
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, status, "filePath", "attachedVolumeId", "metadataId", "metadataSource", "matchState")
                           VALUES ($1, 'prp', $2, 'DOWNLOADED', $3, $4, $5, 'COMICVINE', 'MATCHED')"#)
                .bind(id).bind(number).bind(file).bind(lane).bind(meta).execute(&db.pool).await.unwrap();
        }

        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");

        let rows = sqlx::query(r#"SELECT id, number, "filePath", "attachedVolumeId", "metadataId", "metadataSource", name FROM "Issue" ORDER BY "filePath""#)
            .fetch_all(&db.pool).await.unwrap();
        let by_file = |f: &str| rows.iter().find(|r| r.get::<Option<String>, _>("filePath").as_deref() == Some(f))
            .unwrap_or_else(|| panic!("no row for {f}"));
        assert_eq!(rows.len(), 4, "every file has its own row");
        // The trade's book keeps its row; the new single gets a row of its own on the run.
        assert_eq!(by_file(&tpb1).get::<String, _>("id"), "book_1");
        let single = by_file(&run1_new);
        assert_ne!(single.get::<String, _>("id"), "book_1");
        assert_eq!(single.get::<String, _>("number"), "1");
        assert!(single.get::<Option<String>, _>("attachedVolumeId").is_none(), "the single is the run's #1");
        // The run's #2 keeps its file; the edition's new book is bound to its lane as Vol. 2.
        assert_eq!(by_file(&run2).get::<String, _>("id"), "issue_2");
        let book2 = by_file(&tpb2_new);
        assert_eq!(book2.get::<String, _>("number"), "2");
        assert_eq!(book2.get::<Option<String>, _>("attachedVolumeId").as_deref(), Some("att_tpb"));
        assert_eq!(book2.get::<String, _>("metadataId"), "local_att_tpb_2");
        assert_eq!(book2.get::<String, _>("metadataSource"), "LOCAL");
        assert_eq!(book2.get::<Option<String>, _>("name").as_deref(), Some("Vol. 2"));

        // Wipe and rebuild from the files alone: series.json lists the edition, the books restore
        // onto it by NAME (5A) — none comes back as the run's #1 or #2.
        assert!(crate::metadata_writer::write_series_json(&db, "prp").await, "series.json written");
        for t in ["Issue", "Series", "AttachedVolume"] {
            sqlx::query(sqlx::AssertSqlSafe(format!(r#"DELETE FROM "{t}""#))).execute(&db.pool).await.unwrap();
        }
        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("rescan");
        let lane_id: String = sqlx::query_scalar(r#"SELECT id FROM "AttachedVolume" WHERE name = 'Power Rangers Prime TPB' AND "metadataSource" = 'LOCAL'"#)
            .fetch_one(&db.pool).await.expect("the edition is restored from series.json");
        let rows = sqlx::query(r#"SELECT number, "filePath", "attachedVolumeId", "metadataId", "metadataSource" FROM "Issue""#)
            .fetch_all(&db.pool).await.unwrap();
        assert_eq!(rows.len(), 4, "every file has its own row after the rebuild");
        for (file, number, on_lane) in [(&tpb1, "1", true), (&tpb2_new, "2", true), (&run1_new, "1", false), (&run2, "2", false)] {
            let r = rows.iter().find(|r| r.get::<Option<String>, _>("filePath").as_deref() == Some(file.as_str()))
                .unwrap_or_else(|| panic!("no row for {file}"));
            assert_eq!(r.get::<String, _>("number"), number, "{file}");
            let lane = r.get::<Option<String>, _>("attachedVolumeId");
            if on_lane {
                assert_eq!(lane.as_deref(), Some(lane_id.as_str()), "{file} is back on its edition");
                assert_eq!(r.get::<String, _>("metadataId"), format!("local_{}_{}", lane_id, number));
                assert_eq!(r.get::<String, _>("metadataSource"), "LOCAL");
            } else {
                assert!(lane.is_none(), "{file} is back on the run");
            }
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    // #257: an Annual token never hides an edition's name. "X-Men Annual Collection Vol. 001"
    // dropped into a series with an "X-Men Annual Collection" edition carries the Annual token, so it
    // parses as an annual, yet its name says whose book it is: it joins the edition. A real annual
    // ("X-Men Annual 001") is still an annual. ("Annuals" is no token: the s glues it to a word.)
    #[tokio::test]
    async fn an_editions_book_with_an_annual_token_joins_the_edition() {
        let base = std::env::temp_dir().join(format!("omnibus_annlane257_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let series_dir = base.join("Marvel").join("X-Men (2019)");
        std::fs::create_dir_all(&series_dir).unwrap();
        let cbz = |name: &str| -> String {
            use std::io::Write as _;
            let p = series_dir.join(name);
            let mut zw = zip::ZipWriter::new(File::create(&p).unwrap());
            zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.finish().unwrap();
            p.to_string_lossy().replace('\\', "/")
        };
        let run1 = cbz("X-Men #001.cbz");
        let book1 = cbz("X-Men Annual Collection Vol. 001 (2020).cbz");
        let annual1 = cbz("X-Men Annual 001 (2020).cbz");

        let db_file = base.join("annlane.db");
        File::create(&db_file).unwrap();
        let db = crate::db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        scan_schema(&db).await;
        let folder = series_dir.to_string_lossy().replace('\\', "/");
        sqlx::query(r#"INSERT INTO "Library" (id, name, path) VALUES ('lib', 'Comics', $1)"#)
            .bind(base.to_string_lossy().replace('\\', "/")).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Series" (id, "folderPath", name, year, publisher, "metadataId", "metadataSource", "matchState", "libraryId")
                       VALUES ('xm', $1, 'X-Men', 2019, 'Marvel', '120000', 'COMICVINE', 'MATCHED', 'lib')"#)
            .bind(&folder).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name)
                       VALUES ('att_ann', 'xm', 'LOCAL', 'local_y', 'COLLECTED', 'X-Men Annual Collection')"#)
            .execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", number, status, "filePath", "metadataId", "metadataSource", "matchState")
                       VALUES ('issue_1', 'xm', '1', 'DOWNLOADED', $1, '700001', 'COMICVINE', 'MATCHED')"#)
            .bind(&run1).execute(&db.pool).await.unwrap();

        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");

        let rows = sqlx::query(r#"SELECT id, number, "filePath", "attachedVolumeId", "metadataId", CAST("isAnnual" AS INTEGER) AS "isAnnual" FROM "Issue""#)
            .fetch_all(&db.pool).await.unwrap();
        let by_file = |f: &str| rows.iter().find(|r| r.get::<Option<String>, _>("filePath").as_deref() == Some(f))
            .unwrap_or_else(|| panic!("no row for {f}"));
        assert_eq!(rows.len(), 3, "every file has its own row");
        let book = by_file(&book1);
        assert_eq!(book.get::<Option<String>, _>("attachedVolumeId").as_deref(), Some("att_ann"), "the edition's book joins the edition");
        assert_eq!(book.get::<i64, _>("isAnnual"), 0, "a book on a collected edition is not an annual");
        assert_eq!(book.get::<String, _>("number"), "1");
        assert_eq!(book.get::<String, _>("metadataId"), "local_att_ann_1");
        let annual = by_file(&annual1);
        assert!(annual.get::<Option<String>, _>("attachedVolumeId").is_none(), "a real annual is nobody's book");
        assert_eq!(annual.get::<i64, _>("isAnnual"), 1);
        assert_eq!(by_file(&run1).get::<String, _>("id"), "issue_1");
        let _ = std::fs::remove_dir_all(&base);
    }

    // #271: the one Annual signal a mislabelled row feeds back to itself is <Format> — Omnibus' own
    // writer stamps it. An "Annual…" <Number> or the filename token is the file speaking for itself.
    #[test]
    fn annual_by_format_only_is_the_format_signal_alone() {
        assert!(annual_by_format_only(Some("Annual"), Some("2"), "Batman-Superman Worlds Finest #002 (2022).cbz"));
        assert!(annual_by_format_only(Some("Annual"), None, "Worlds Finest 002.cbz"));
        assert!(!annual_by_format_only(Some("Annual"), Some("Annual 2"), "x.cbz"), "the number says it too");
        assert!(!annual_by_format_only(Some("Annual"), Some("2"), "Batman Annual 002 (2012).cbz"), "the name says it too");
        assert!(!annual_by_format_only(None, Some("2"), "Worlds Finest 002.cbz"));
        assert!(!annual_by_format_only(Some("Series"), Some("2"), "Worlds Finest 002.cbz"));
        assert!(!annual_by_format_only(Some("Annualized"), Some("2"), "Worlds Finest 002.cbz"), "word-bounded, like every annual check");
    }

    // #271: a real annual carries its ANNUAL volume's issue ids; one of the run's ids on a file of the
    // same number proves it is that run issue. Provider and number must both agree, and the row must
    // be the run's own (an annual or lane row holding the id proves nothing about the run).
    #[test]
    fn main_run_holds_issue_id_needs_a_main_run_row_with_the_same_provider_id_and_number() {
        let rows = vec![
            ("COMICVINE".to_string(), "911244".to_string(), "2".to_string(), true),
            ("COMICVINE".to_string(), "999001".to_string(), "1".to_string(), false),
        ];
        assert!(main_run_holds_issue_id(Some(("COMICVINE", "911244")), "2", &rows));
        assert!(main_run_holds_issue_id(Some(("COMICVINE", "911244")), "002", &rows), "numbers compare as issues");
        assert!(!main_run_holds_issue_id(Some(("COMICVINE", "911244")), "3", &rows), "a different number is the #194 mistag, not proof");
        assert!(!main_run_holds_issue_id(Some(("METRON", "911244")), "2", &rows), "another provider's id");
        assert!(!main_run_holds_issue_id(Some(("COMICVINE", "123")), "2", &rows));
        assert!(!main_run_holds_issue_id(Some(("COMICVINE", "999001")), "1", &rows), "an annual row's id is no run issue");
        assert!(!main_run_holds_issue_id(None, "2", &rows));
    }

    #[test]
    fn further_progress_prefers_a_finished_read_then_the_later_page() {
        assert!(further_progress((3, true), (10, false)), "finished beats any page");
        assert!(!further_progress((10, false), (3, true)));
        assert!(further_progress((12, false), (10, false)));
        assert!(!further_progress((10, false), (10, false)), "a tie keeps the run row's own");
        assert!(!further_progress((5, false), (10, false)));
    }

    /// The tables that point at an issue, as Prisma creates them on SQLite (#271 repair fixtures).
    async fn issue_children_schema(db: &crate::db::Db) {
        for ddl in [
            r#"CREATE TABLE "ReadProgress" (id TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "issueId" TEXT NOT NULL,
                "currentPage" INTEGER NOT NULL DEFAULT 0, "totalPages" INTEGER NOT NULL DEFAULT 0,
                "isCompleted" BOOLEAN NOT NULL DEFAULT false, "updatedAt" DATETIME NOT NULL, UNIQUE("userId", "issueId"))"#,
            r#"CREATE TABLE "Bookmark" (id TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "issueId" TEXT NOT NULL, "pageIndex" INTEGER NOT NULL,
                note TEXT, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE("userId", "issueId", "pageIndex"))"#,
            r#"CREATE TABLE "DailyIssueRead" (id TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "issueId" TEXT NOT NULL, date DATETIME NOT NULL,
                "pagesRead" INTEGER NOT NULL DEFAULT 0, UNIQUE("userId", "issueId", date))"#,
            r#"CREATE TABLE "KoreaderDocument" (id TEXT PRIMARY KEY, digest TEXT NOT NULL, method TEXT NOT NULL, "issueId" TEXT NOT NULL,
                "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(digest, "issueId"))"#,
            r#"CREATE TABLE "ReadingListItem" (id TEXT PRIMARY KEY, "listId" TEXT NOT NULL, "issueId" TEXT, "cvIssueId" INTEGER,
                "metadataSource" TEXT NOT NULL DEFAULT 'COMICVINE', title TEXT NOT NULL, "order" INTEGER NOT NULL)"#,
        ] {
            sqlx::query(ddl).execute(&db.pool).await.expect("create child table");
        }
    }

    // #271 (anacronismo): World's Finest #2-#56 sat on unattached ANNUAL rows that carried the run's
    // own ComicVine issue ids, while the run's rows went WANTED. The repair hands each file back to
    // the run's row — the row that holds the reading history from before the split — moves what the
    // annual twin gathered since, and drops the twin. Everything that isn't provably that shape is
    // left alone.
    #[tokio::test]
    async fn the_repair_hands_a_split_file_back_to_the_runs_row_with_its_history() {
        let base = std::env::temp_dir().join(format!("omnibus_split271_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let db_file = base.join("split.db");
        File::create(&db_file).unwrap();
        let db = crate::db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, "libraryId" TEXT, name TEXT)"#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataId" TEXT, "metadataSource" TEXT,
            number TEXT, "isAnnual" BOOLEAN NOT NULL DEFAULT false, "attachedVolumeId" TEXT, status TEXT, "filePath" TEXT,
            "pageCount" INTEGER NOT NULL DEFAULT 0, name TEXT, "fileAddedAt" DATETIME, "updatedAt" DATETIME)"#).execute(&db.pool).await.unwrap();
        issue_children_schema(&db).await;
        for (id, lib) in [("wf", "lib"), ("other", "lib2")] {
            sqlx::query(r#"INSERT INTO "Series" (id, "libraryId", name) VALUES ($1, $2, 'Batman/Superman: World''s Finest')"#)
                .bind(id).bind(lib).execute(&db.pool).await.unwrap();
        }
        // (id, series, metadataId, number, annual, lane, status, file, pages, name, fileAddedAt)
        type Row<'a> = (&'a str, &'a str, &'a str, &'a str, bool, Option<&'a str>, &'a str, Option<&'a str>, i64, Option<&'a str>, Option<i64>);
        let rows: Vec<Row> = vec![
            // The split: the run's #2 lost its file to an annual twin with the same id.
            ("run_2", "wf", "911244", "2", false, None, "WANTED", None, 0, Some("Strange Visitor"), Some(1_000)),
            ("ann_2", "wf", "911244", "2", true, None, "DOWNLOADED", Some("/lib/WF/Worlds Finest #002 (2022).cbz"), 22, Some("Strange Visitor"), Some(2_000)),
            // Both rows have a file: nothing proves which is wrong — left alone.
            ("run_3", "wf", "911245", "3", false, None, "DOWNLOADED", Some("/lib/WF/Worlds Finest #003 (2022).cbz"), 20, None, None),
            ("ann_3", "wf", "911245", "3", true, None, "DOWNLOADED", Some("/lib/WF/Worlds Finest Annual #003.cbz"), 20, None, None),
            // Same id, different number: the #194 mistag, not this repair's — left alone.
            ("run_4", "wf", "911246", "4", false, None, "WANTED", None, 0, None, None),
            ("ann_9", "wf", "911246", "9", true, None, "DOWNLOADED", Some("/lib/WF/Worlds Finest Annual #009.cbz"), 20, None, None),
            // An attached annual and a placeholder id never pair.
            ("run_5", "wf", "911247", "5", false, None, "WANTED", None, 0, None, None),
            ("lane_5", "wf", "911247", "5", true, Some("att_2024"), "DOWNLOADED", Some("/lib/WF/Worlds Finest 2024 Annual #005.cbz"), 20, None, None),
            ("run_6", "wf", "unmatched_x", "6", false, None, "WANTED", None, 0, None, None),
            ("ann_6", "wf", "unmatched_x", "6", true, None, "DOWNLOADED", Some("/lib/WF/Worlds Finest #006.cbz"), 20, None, None),
            // Another library's series is another scan's.
            ("o_run_2", "other", "911244", "2", false, None, "WANTED", None, 0, None, None),
            ("o_ann_2", "other", "911244", "2", true, None, "DOWNLOADED", Some("/lib2/WF/Worlds Finest #002.cbz"), 20, None, None),
        ];
        for (id, sid, mid, num, annual, lane, status, file, pages, name, added) in &rows {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "Issue" (id, "seriesId", "metadataId", "metadataSource", number, "isAnnual", "attachedVolumeId", status, "filePath", "pageCount", name, "fileAddedAt")
                   VALUES ($1, $2, $3, 'COMICVINE', $4, {}, $5, $6, $7, $8, $9, $10)"#,
                if *annual { "true" } else { "false" }
            )))
            .bind(id).bind(sid).bind(mid).bind(num).bind(lane).bind(status).bind(file).bind(pages).bind(name).bind(added)
            .execute(&db.pool).await.unwrap();
        }
        // History: u1 read the run's #2 before the split (page 10) and the twin since (page 5) — the
        // run's further read stays; u2 read only the twin — it moves; u3 finished the twin after
        // reaching page 3 on the run — the finished read wins.
        for (id, user, issue, page, done) in [
            ("rp1", "u1", "run_2", 10, false), ("rp2", "u1", "ann_2", 5, false),
            ("rp3", "u2", "ann_2", 7, false),
            ("rp4", "u3", "run_2", 3, false), ("rp5", "u3", "ann_2", 22, true),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "ReadProgress" (id, "userId", "issueId", "currentPage", "totalPages", "isCompleted", "updatedAt") VALUES ($1, $2, $3, $4, 22, {}, 1000)"#,
                if done { "true" } else { "false" }
            ))).bind(id).bind(user).bind(issue).bind(page).execute(&db.pool).await.unwrap();
        }
        for (id, user, issue, page) in [("b1", "u1", "ann_2", 4), ("b2", "u1", "ann_2", 6), ("b3", "u1", "run_2", 6)] {
            sqlx::query(r#"INSERT INTO "Bookmark" (id, "userId", "issueId", "pageIndex", note) VALUES ($1, $2, $3, $4, $1)"#)
                .bind(id).bind(user).bind(issue).bind(page).execute(&db.pool).await.unwrap();
        }
        for (id, user, issue, date, pages) in [("d1", "u1", "run_2", 86_400_000_i64, 3), ("d2", "u1", "ann_2", 86_400_000, 4), ("d3", "u2", "ann_2", 172_800_000, 7)] {
            sqlx::query(r#"INSERT INTO "DailyIssueRead" (id, "userId", "issueId", date, "pagesRead") VALUES ($1, $2, $3, $4, $5)"#)
                .bind(id).bind(user).bind(issue).bind(date).bind(pages).execute(&db.pool).await.unwrap();
        }
        sqlx::query(r#"INSERT INTO "KoreaderDocument" (id, digest, method, "issueId") VALUES ('k1', 'abc123', 'binary', 'ann_2')"#)
            .execute(&db.pool).await.unwrap();
        for (id, list, issue) in [("li1", "L1", "ann_2"), ("li2", "L2", "ann_2"), ("li3", "L2", "run_2")] {
            sqlx::query(r#"INSERT INTO "ReadingListItem" (id, "listId", "issueId", title, "order") VALUES ($1, $2, $3, 'WF #2', 1)"#)
                .bind(id).bind(list).bind(issue).execute(&db.pool).await.unwrap();
        }

        assert_eq!(repair_main_run_splits(&db, "lib").await, ["run_2"], "exactly the one split pair is repaired");

        let ids: Vec<String> = sqlx::query_scalar(r#"SELECT id FROM "Issue" ORDER BY id"#).fetch_all(&db.pool).await.unwrap();
        assert!(!ids.contains(&"ann_2".to_string()), "the annual twin is gone");
        for kept in ["run_3", "ann_3", "run_4", "ann_9", "run_5", "lane_5", "run_6", "ann_6", "o_run_2", "o_ann_2"] {
            assert!(ids.contains(&kept.to_string()), "{kept} is left alone");
        }
        let run2 = sqlx::query(r#"SELECT "filePath", status, "pageCount", name, CAST("isAnnual" AS INTEGER) AS annual, CAST("fileAddedAt" AS INTEGER) AS added FROM "Issue" WHERE id = 'run_2'"#)
            .fetch_one(&db.pool).await.unwrap();
        assert_eq!(run2.get::<Option<String>, _>("filePath").as_deref(), Some("/lib/WF/Worlds Finest #002 (2022).cbz"));
        assert_eq!(run2.get::<String, _>("status"), "DOWNLOADED");
        assert_eq!(run2.get::<i64, _>("pageCount"), 22);
        assert_eq!(run2.get::<i64, _>("annual"), 0);
        assert_eq!(run2.get::<Option<String>, _>("name").as_deref(), Some("Strange Visitor"));
        assert_eq!(run2.get::<Option<i64>, _>("added"), Some(1_000), "the file arrived when the run's row first had it");
        let o_run2: Option<String> = sqlx::query_scalar(r#"SELECT "filePath" FROM "Issue" WHERE id = 'o_run_2'"#).fetch_one(&db.pool).await.unwrap();
        assert!(o_run2.is_none(), "another library is untouched");

        let progress: Vec<(String, String, i64, i64)> = sqlx::query_as(r#"SELECT "userId", "issueId", "currentPage", CAST("isCompleted" AS INTEGER) FROM "ReadProgress" ORDER BY "userId""#)
            .fetch_all(&db.pool).await.unwrap();
        assert_eq!(progress, vec![
            ("u1".to_string(), "run_2".to_string(), 10, 0),
            ("u2".to_string(), "run_2".to_string(), 7, 0),
            ("u3".to_string(), "run_2".to_string(), 22, 1),
        ]);
        let marks: Vec<(String, String)> = sqlx::query_as(r#"SELECT id, "issueId" FROM "Bookmark" ORDER BY id"#).fetch_all(&db.pool).await.unwrap();
        assert_eq!(marks, vec![("b1".to_string(), "run_2".to_string()), ("b3".to_string(), "run_2".to_string())], "a clashing bookmark keeps the run's own");
        let daily: Vec<(String, String, i64)> = sqlx::query_as(r#"SELECT "userId", "issueId", "pagesRead" FROM "DailyIssueRead" ORDER BY "userId""#)
            .fetch_all(&db.pool).await.unwrap();
        assert_eq!(daily, vec![("u1".to_string(), "run_2".to_string(), 7), ("u2".to_string(), "run_2".to_string(), 7)], "one day's pages add up");
        let ko: Vec<String> = sqlx::query_scalar(r#"SELECT "issueId" FROM "KoreaderDocument""#).fetch_all(&db.pool).await.unwrap();
        assert_eq!(ko, vec!["run_2".to_string()], "the file's KOReader ids follow the file");
        let items: Vec<(String, Option<String>)> = sqlx::query_as(r#"SELECT id, "issueId" FROM "ReadingListItem" ORDER BY id"#).fetch_all(&db.pool).await.unwrap();
        assert_eq!(items, vec![("li1".to_string(), Some("run_2".to_string())), ("li3".to_string(), Some("run_2".to_string()))], "a list holding both keeps one entry");

        assert_eq!(repair_main_run_splits(&db, "lib").await, Vec::<String>::new(), "a second pass finds nothing");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A cbz in `dir` holding one page and, when given, a ComicInfo.xml.
    fn cbz_271(dir: &Path, name: &str, comic_info: Option<&str>) -> String {
        use std::io::Write as _;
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

    // beta.030 (#271 leftover): a twin whose rescan lost the run's id carries a placeholder, so the id
    // can't pair it. It pairs on a strict key only - same number, same page count or name, one to one,
    // the run's row once had a file (real id + arrival stamp), and an Annual <Format> as the file's only
    // annual sign. Every look-alike stays as it is.
    #[tokio::test]
    async fn a_placeholder_twin_pairs_only_on_the_strict_one_to_one_key() {
        let base = std::env::temp_dir().join(format!("omnibus_ph271_{}", uuid::Uuid::new_v4()));
        let dir = base.join("WF");
        std::fs::create_dir_all(&dir).unwrap();
        let db_file = base.join("ph.db");
        File::create(&db_file).unwrap();
        let db = crate::db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, "libraryId" TEXT, name TEXT)"#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "seriesId" TEXT, "metadataId" TEXT, "metadataSource" TEXT,
            number TEXT, "isAnnual" BOOLEAN NOT NULL DEFAULT false, "attachedVolumeId" TEXT, status TEXT, "filePath" TEXT,
            "pageCount" INTEGER NOT NULL DEFAULT 0, name TEXT, "fileAddedAt" DATETIME, "updatedAt" DATETIME)"#).execute(&db.pool).await.unwrap();
        issue_children_schema(&db).await;
        sqlx::query(r#"INSERT INTO "Series" (id, "libraryId", name) VALUES ('wf', 'lib', 'World''s Finest')"#).execute(&db.pool).await.unwrap();

        let annual_ci = |n: &str| format!("<?xml version=\"1.0\"?><ComicInfo><Series>World's Finest</Series><Number>{n}</Number><Format>Annual</Format></ComicInfo>");
        let f10 = cbz_271(&dir, "Worlds Finest #010 (2022).cbz", Some(&annual_ci("10")));
        let f11 = cbz_271(&dir, "Worlds Finest #011 (2022).cbz", Some(&annual_ci("11")));
        let f12 = cbz_271(&dir, "Worlds Finest #012 (2022).cbz", Some(&annual_ci("12")));
        let f13 = cbz_271(&dir, "Worlds Finest Annual #013 (2022).cbz", Some(&annual_ci("13")));
        let f14 = cbz_271(&dir, "Worlds Finest #014 (2022).cbz", Some(&annual_ci("14")));
        let f15a = cbz_271(&dir, "Worlds Finest #015 (2022).cbz", Some(&annual_ci("15")));
        let f15b = cbz_271(&dir, "Worlds Finest #015 (2022) (copy 1).cbz", Some(&annual_ci("15")));
        let f16 = cbz_271(&dir, "Worlds Finest #016 (2022).cbz", None);
        let f17 = cbz_271(&dir, "Worlds Finest #017 (2022).cbz", Some(&annual_ci("Annual 17")));
        let f18 = cbz_271(&dir, "Worlds Finest #018 (2022).cbz", Some(&annual_ci("18")));
        let f19 = cbz_271(&dir, "Worlds Finest #019 (2022).cbz", Some(&annual_ci("19")));
        let f20 = cbz_271(&dir, "Worlds Finest #020 (2022).cbz", Some(&annual_ci("20")));
        let f21 = cbz_271(&dir, "Worlds Finest #021 (2022).cbz", Some(&annual_ci("21")));

        // (id, metadataId, number, annual, file, pages, name, fileAddedAt)
        type Row<'a> = (&'a str, &'a str, &'a str, bool, Option<&'a str>, i64, Option<&'a str>, Option<i64>);
        let rows: Vec<Row> = vec![
            // Tied by page count.
            ("run_10", "911250", "10", false, None, 22, None, Some(1_000)),
            ("ann_10", "unmatched_a", "10", true, Some(&f10), 22, None, None),
            // Tied by name (case and spaces aside), the page counts differing.
            ("run_11", "911251", "11", false, None, 0, Some("Eleven"), Some(1_000)),
            ("ann_11", "unmatched_b", "11", true, Some(&f11), 20, Some(" eleven "), None),
            // Look-alike: a real Format-only annual beside a WANTED run issue that never had a file.
            ("run_12", "911252", "12", false, None, 20, Some("Twelve"), None),
            ("ann_12", "unmatched_c", "12", true, Some(&f12), 20, Some("Twelve"), None),
            // The file's name says Annual: a real annual.
            ("run_13", "911253", "13", false, None, 20, None, Some(1_000)),
            ("ann_13", "unmatched_d", "13", true, Some(&f13), 20, None, None),
            // Nothing beyond the number ties them.
            ("run_14", "911254", "14", false, None, 18, Some("A"), Some(1_000)),
            ("ann_14", "unmatched_e", "14", true, Some(&f14), 20, Some("B"), None),
            // Two twins for one run row: not one to one.
            ("run_15", "911255", "15", false, None, 20, None, Some(1_000)),
            ("ann_15a", "unmatched_f", "15", true, Some(&f15a), 20, None, None),
            ("ann_15b", "unmatched_g", "15", true, Some(&f15b), 20, None, None),
            // No ComicInfo to show where the annual flag came from.
            ("run_16", "911256", "16", false, None, 20, None, Some(1_000)),
            ("ann_16", "unmatched_h", "16", true, Some(&f16), 20, None, None),
            // An "Annual" <Number>: a real annual's.
            ("run_17", "911257", "17", false, None, 20, None, Some(1_000)),
            ("ann_17", "unmatched_i", "17", true, Some(&f17), 20, None, None),
            // One twin, two run rows it could fill: not one to one.
            ("run_18a", "911258", "18", false, None, 20, None, Some(1_000)),
            ("run_18b", "911259", "18", false, None, 20, None, Some(1_000)),
            ("ann_18", "unmatched_j", "18", true, Some(&f18), 20, None, None),
            // The run's row has a placeholder id of its own: not a run issue that lost its file.
            ("run_19", "unmatched_k", "19", false, None, 20, None, Some(1_000)),
            ("ann_19", "unmatched_l", "19", true, Some(&f19), 20, None, None),
            // No page count on either side and different names: nothing ties them.
            ("run_20", "911260", "20", false, None, 0, Some("X"), Some(1_000)),
            ("ann_20", "unmatched_m", "20", true, Some(&f20), 0, Some("Y"), None),
            // Neither has a name and the page counts differ: two blanks are no match.
            ("run_21", "911261", "21", false, None, 18, None, Some(1_000)),
            ("ann_21", "unmatched_n", "21", true, Some(&f21), 20, None, None),
        ];
        for (id, mid, num, annual, file, pages, name, added) in &rows {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "Issue" (id, "seriesId", "metadataId", "metadataSource", number, "isAnnual", status, "filePath", "pageCount", name, "fileAddedAt")
                   VALUES ($1, 'wf', $2, 'COMICVINE', $3, {}, $4, $5, $6, $7, $8)"#,
                if *annual { "true" } else { "false" }
            )))
            .bind(id).bind(mid).bind(num).bind(if file.is_some() { "DOWNLOADED" } else { "WANTED" }).bind(file).bind(pages).bind(name).bind(added)
            .execute(&db.pool).await.unwrap();
        }

        assert_eq!(repair_main_run_splits(&db, "lib").await, ["run_10", "run_11"]);

        let file_of = |id: &'static str| {
            let pool = db.pool.clone();
            async move {
                sqlx::query_scalar::<_, Option<String>>(r#"SELECT "filePath" FROM "Issue" WHERE id = $1"#).bind(id).fetch_optional(&pool).await.unwrap().flatten()
            }
        };
        assert_eq!(file_of("run_10").await.as_deref(), Some(f10.as_str()));
        assert_eq!(file_of("run_11").await.as_deref(), Some(f11.as_str()));
        let ids: Vec<String> = sqlx::query_scalar(r#"SELECT id FROM "Issue" ORDER BY id"#).fetch_all(&db.pool).await.unwrap();
        assert!(!ids.contains(&"ann_10".to_string()) && !ids.contains(&"ann_11".to_string()), "the paired twins are gone");
        for (run, twin) in [("run_12", "ann_12"), ("run_13", "ann_13"), ("run_14", "ann_14"), ("run_15", "ann_15a"), ("run_16", "ann_16"),
                            ("run_17", "ann_17"), ("run_18a", "ann_18"), ("run_18b", "ann_18"), ("run_19", "ann_19"), ("run_20", "ann_20"), ("run_21", "ann_21")] {
            assert_eq!(file_of(run).await, None, "{run} keeps no file");
            assert!(file_of(twin).await.is_some(), "{twin} keeps its file");
        }
        assert!(file_of("ann_15b").await.is_some());
        assert_eq!(repair_main_run_splits(&db, "lib").await, Vec::<String>::new(), "a second pass finds nothing");
        db.pool.close().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    // beta.030 (#271 leftover): the file a repair gave back still said <Format>Annual</Format> until
    // its next embed. With ComicInfo writing on (the default) it is rewritten as the run's at once;
    // with it off it is left as it is.
    #[tokio::test]
    async fn a_repaired_file_is_rewritten_as_the_runs_when_comicinfo_writing_is_on() {
        for setting in [None, Some("false")] {
            let base = std::env::temp_dir().join(format!("omnibus_re271_{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&base).unwrap();
            let stale = "<?xml version=\"1.0\"?><ComicInfo><Series>World's Finest</Series><Number>2</Number><Format>Annual</Format></ComicInfo>";
            let file = cbz_271(&base, "Worlds Finest #002 (2022).cbz", Some(stale));
            let before = std::fs::read(&file).unwrap();
            let db_file = base.join("re.db");
            File::create(&db_file).unwrap();
            let db = crate::db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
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
                sqlx::query(ddl).execute(&db.pool).await.unwrap();
            }
            sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('export_series_json', 'false')"#).execute(&db.pool).await.unwrap();
            if let Some(value) = setting {
                sqlx::query(r#"INSERT INTO "SystemSetting" (key, value) VALUES ('metadata_write_comicinfo', $1)"#).bind(value).execute(&db.pool).await.unwrap();
            }
            sqlx::query(r#"INSERT INTO "Series" (id, name, publisher, year, "metadataId", "metadataSource") VALUES ('wf', 'World''s Finest', 'DC Comics', 2022, '141907', 'COMICVINE')"#)
                .execute(&db.pool).await.unwrap();
            sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "filePath", number, "metadataId", "metadataSource") VALUES ('run_2', 'wf', $1, '2', '911244', 'COMICVINE')"#)
                .bind(&file).execute(&db.pool).await.unwrap();

            reembed_repaired(&db, vec!["run_2".to_string()]).await;

            if setting == Some("false") {
                assert_eq!(std::fs::read(&file).unwrap(), before, "ComicInfo writing off: left as it is");
            } else {
                let xml = crate::metadata_writer::read_comicinfo_from_zip(Path::new(&file)).unwrap().expect("ComicInfo.xml");
                assert!(!xml.contains("<Format>Annual</Format>"), "no longer an annual's:\n{xml}");
                assert!(xml.contains("911244"), "the run issue's own id:\n{xml}");
            }
            db.pool.close().await;
            let _ = std::fs::remove_dir_all(&base);
        }
    }

    // #271 through a real scan: a renamed run file whose ComicInfo says <Format>Annual</Format> (the
    // stamp an annual row's embed leaves) but carries the run's own issue id is the run's issue — it
    // fills the run's row instead of becoming an annual. A real annual, and a Format-only annual with
    // no run issue's id, stay annuals. And the scan repairs a split it finds (the step runs).
    #[tokio::test]
    async fn a_scan_gives_a_format_only_annual_with_a_run_issues_id_back_to_the_run() {
        let base = std::env::temp_dir().join(format!("omnibus_wf271_{}", uuid::Uuid::new_v4()));
        let series_dir = base.join("DC Comics").join("BatmanSuperman World's Finest (2022)");
        std::fs::create_dir_all(&series_dir).unwrap();
        let cbz = |name: &str, comic_info: Option<&str>| -> String {
            use std::io::Write as _;
            let p = series_dir.join(name);
            let mut zw = zip::ZipWriter::new(File::create(&p).unwrap());
            if let Some(xml) = comic_info {
                zw.start_file("ComicInfo.xml", zip::write::SimpleFileOptions::default()).unwrap();
                zw.write_all(xml.as_bytes()).unwrap();
            }
            zw.start_file("01.jpg", zip::write::SimpleFileOptions::default()).unwrap();
            zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            zw.finish().unwrap();
            p.to_string_lossy().replace('\\', "/")
        };
        let ci = |number: &str, issue_id: &str| format!(
            r#"<?xml version="1.0"?><ComicInfo><Series>Batman/Superman: World's Finest</Series><Number>{number}</Number><Format>Annual</Format><Web>https://comicvine.gamespot.com/x/4000-{issue_id}/</Web></ComicInfo>"#
        );
        let run2 = cbz("Batman-Superman Worlds Finest #002 (2022).cbz", Some(&ci("2", "911244")));
        let fmt_only3 = cbz("Batman-Superman Worlds Finest #003 (2022).cbz", Some(&ci("3", "555555")));
        let annual1 = cbz("Batman-Superman Worlds Finest 2024 Annual #001 (2024).cbz", Some(&ci("1", "999001")));
        let split5 = cbz("Batman-Superman Worlds Finest #005 (2022).cbz", None);
        // A Special's lane row holds this id: a lane's id is no run issue's, so the Format decides.
        let lane_id7 = cbz("Batman-Superman Worlds Finest #007 (2022).cbz", Some(&ci("7", "911249")));

        let db_file = base.join("wf.db");
        File::create(&db_file).unwrap();
        let db = crate::db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        scan_schema(&db).await;
        sqlx::query(r#"DROP TABLE "ReadProgress""#).execute(&db.pool).await.unwrap();
        issue_children_schema(&db).await;
        sqlx::query(r#"INSERT INTO "Library" (id, name, path) VALUES ('lib', 'Comics', $1)"#)
            .bind(base.to_string_lossy().replace('\\', "/")).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Series" (id, "folderPath", name, year, publisher, "metadataId", "metadataSource", "matchState", "libraryId")
                       VALUES ('wf', $1, 'Batman/Superman: World''s Finest', 2022, 'DC Comics', '141907', 'COMICVINE', 'MATCHED', 'lib')"#)
            .bind(series_dir.to_string_lossy().replace('\\', "/")).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name)
                       VALUES ('att_sp', 'wf', 'COMICVINE', '170000', 'SPECIAL', 'Superman Special')"#)
            .execute(&db.pool).await.unwrap();
        // The run's #2 and #3 lost their files (the old names are gone); #5 is already split.
        for (id, number, mid, annual, file, lane) in [
            ("run_2", "2", "911244", false, None, None),
            ("run_3", "3", "911245", false, None, None),
            ("run_5", "5", "911247", false, None, None),
            ("ann_5", "5", "911247", true, Some(&split5), None),
            ("sp_7", "7", "911249", false, None, Some("att_sp")),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"INSERT INTO "Issue" (id, "seriesId", number, "isAnnual", status, "filePath", "metadataId", "metadataSource", "matchState", "attachedVolumeId")
                   VALUES ($1, 'wf', $2, {}, $3, $4, $5, 'COMICVINE', 'MATCHED', $6)"#,
                if annual { "true" } else { "false" }
            )))
            .bind(id).bind(number).bind(if file.is_some() { "DOWNLOADED" } else { "WANTED" }).bind(file).bind(mid).bind(lane)
            .execute(&db.pool).await.unwrap();
        }

        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");

        let rows = sqlx::query(r#"SELECT id, number, "filePath", CAST("isAnnual" AS INTEGER) AS annual FROM "Issue""#)
            .fetch_all(&db.pool).await.unwrap();
        let by_file = |f: &str| rows.iter().find(|r| r.get::<Option<String>, _>("filePath").as_deref() == Some(f))
            .unwrap_or_else(|| panic!("no row for {f}"));
        let r2 = by_file(&run2);
        assert_eq!(r2.get::<String, _>("id"), "run_2", "the run's #2 takes its file back");
        assert_eq!(r2.get::<i64, _>("annual"), 0);
        let r3 = by_file(&fmt_only3);
        assert_eq!(r3.get::<i64, _>("annual"), 1, "no run issue's id: the Format still decides");
        assert_ne!(r3.get::<String, _>("id"), "run_3");
        assert_eq!(by_file(&annual1).get::<i64, _>("annual"), 1, "a real annual stays an annual");
        let r5 = by_file(&split5);
        assert_eq!(r5.get::<String, _>("id"), "run_5", "the scan repaired the split it found");
        assert_eq!(r5.get::<i64, _>("annual"), 0);
        assert!(rows.iter().all(|r| r.get::<String, _>("id") != "ann_5"), "and dropped the twin");
        // beta.030: and wrote the repaired file's ComicInfo.xml as the run's #5 (writing is on by default).
        let xml5 = crate::metadata_writer::read_comicinfo_from_zip(Path::new(&split5)).unwrap();
        assert!(xml5.as_deref().is_some_and(|x| x.contains("911247") && !x.contains("<Format>Annual</Format>")), "the repaired file is the run's now: {xml5:?}");
        let r7 = by_file(&lane_id7);
        assert_ne!(r7.get::<String, _>("id"), "sp_7", "a Special's row is not the run's");
        assert_eq!(r7.get::<i64, _>("annual"), 1, "a lane row's id proves nothing: the Format decides");
        let _ = std::fs::remove_dir_all(&base);
    }

    // #271 guard B, read side: a <Format> naming Annual never becomes the SERIES' format — every embed
    // would then stamp the whole run "Annual" and every rescan read it back as annuals.
    #[test]
    fn comicinfo_series_defaults_never_take_an_annual_format() {
        for format in ["Annual", "annual", "Annual Series"] {
            let info = ScanComicInfo { format: Some(format.to_string()), ..Default::default() };
            assert_eq!(comicinfo_series_defaults(&info).format, None, "{format}");
        }
        let info = ScanComicInfo { format: Some("Limited Series".to_string()), ..Default::default() };
        assert_eq!(comicinfo_series_defaults(&info).format.as_deref(), Some("Limited Series"), "any other format is kept as it is");
    }

    // ------------------------------------------------------------------
    // Discussion #182 Phase 3 acceptance: the full local-first round trip.
    //
    // A provider-synced library that has been embedded (ComicInfo.xml) and exported (series.json)
    // must survive a complete DB wipe — a rescan rebuilds the same series and issue rows from the
    // FILES ALONE, and the rebuilt series is file-complete so the scheduled sync never spends
    // provider calls on it. "Zero API" is structural: the test DB carries no provider credentials
    // (any accidental fetch would fail loudly), and the embedded ComicInfo carries the volume id,
    // so the scanner never even attempts dynamic resolution. Self-contained — a real file-backed
    // SQLite DB (a :memory: pool would give every connection its own database) and a real cbz.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn round_trip_embed_export_wipe_rescan_rebuilds_identically_with_zero_api() {
        let base = std::env::temp_dir().join(format!("omnibus_rt_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let series_dir = base.join("Batman (2011)");
        std::fs::create_dir_all(&series_dir).expect("create fixture series dir");

        // The filename deliberately says "001" while the DB (and therefore the embedded
        // ComicInfo <Number>) says "5" — the rescan must trust the tag, not the filename.
        let cbz = series_dir.join("Batman 001 (2011).cbz");
        {
            use std::io::Write as _;
            let f = File::create(&cbz).expect("create fixture cbz");
            let mut zw = zip::ZipWriter::new(f);
            for name in ["01.jpg", "02.jpg", "03.jpg"] {
                zw.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
                zw.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
            }
            zw.finish().unwrap();
        }

        let db_file = base.join("rt.db");
        File::create(&db_file).expect("pre-create sqlite file");
        let db_url = format!("file:{}", db_file.to_string_lossy().replace('\\', "/"));
        let db = crate::db::Db::connect(&db_url, 2).await.expect("connect file-backed sqlite");

        scan_schema(&db).await;

        // Seed the state a provider sync would have left behind. Publisher "DC Comics" is in the
        // default western list, so manga detection short-circuits before its AniList network tier.
        let folder_str = series_dir.to_string_lossy().replace('\\', "/");
        let cbz_str = cbz.to_string_lossy().replace('\\', "/");
        sqlx::query(r#"INSERT INTO "Library" (id, name, path) VALUES ('rt_lib', 'RT', $1)"#)
            .bind(base.to_string_lossy().replace('\\', "/"))
            .execute(&db.pool).await.unwrap();
        sqlx::query(
            r#"INSERT INTO "Series" (id, "folderPath", name, year, publisher, "metadataId", "metadataSource",
                   "matchState", "cvId", "libraryId", description, status, "bookType", genres,
                   imprint, "ageRating", "communityRating", "blackAndWhite", tags, editor, "languageISO",
                   "storyArcNumber", notes)
               VALUES ('rt_series', $1, 'Batman', 2011, 'DC Comics', '796', 'COMICVINE',
                   'MATCHED', 796, 'rt_lib', 'The Dark Knight returns.', 'Ended', 'Print', '["Crime","Super-Hero"]',
                   'Black Label', 'Mature 17+', 4.5, 1, '["noir"]', '["Mark Doyle"]', 'en',
                   '2', 'Curated series note')"#,
        )
        .bind(&folder_str)
        .execute(&db.pool).await.unwrap();
        sqlx::query(
            r#"INSERT INTO "Issue" (id, "seriesId", "metadataId", "metadataSource", "matchState", number, status,
                   "filePath", "pageCount", name, description, "releaseDate", genres, writers, artists,
                   "coverArtists", colorists, letterers, characters, teams, locations, "storyArcs", inker,
                   gtin, "alternateNumber", "scanInformation")
               VALUES ('rt_issue', 'rt_series', '900001', 'COMICVINE', 'DEEP_SYNCED', '5', 'DOWNLOADED',
                   $1, 3, 'Night of the Owls', 'A conspiracy of owls.', '2012-05-09', '["Crime","Super-Hero"]',
                   '["Scott Snyder"]', '["Greg Capullo"]', '["Greg Capullo"]', '["FCO Plascencia"]',
                   '["Richard Starkings"]', '["Batman"]', '["Court of Owls"]', '["Gotham City"]',
                   '["Night of the Owls"]', '["Jonathan Glapion"]',
                   '9791234567897', '19B', 'ScanGroup v2')"#,
        )
        .bind(&cbz_str)
        .execute(&db.pool).await.unwrap();
        // #239: two attachments with no books in the lane — one the admin chose to keep as its own
        // series ("Leave it as its own series"), one ordinary. The choice must survive the wipe.
        sqlx::query(
            r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name, "startYear", retained, "createdAt")
               VALUES ('rt_att_kept', 'rt_series', 'COMICVINE', '7001', 'COLLECTED', 'Batman: The Court of Owls', 2012, true, '2026-01-01'),
                      ('rt_att_plain', 'rt_series', 'COMICVINE', '7002', 'ANNUAL', 'Batman Annual', 2012, false, '2026-01-02')"#,
        )
        .execute(&db.pool).await.unwrap();

        // -- 1. Embed + export. NO export_series_json row exists: this also proves the flipped
        //       default (absent = ON) end-to-end — the embed job must still write series.json.
        let (ok, fail, sj_count) = crate::metadata_writer::process_embed_job(
            db.clone(),
            crate::metadata_writer::EmbedRequest { series_id: Some("rt_series".to_string()), issue_ids: None },
        )
        .await
        .expect("embed job");
        assert_eq!((ok, fail, sj_count), (1, 0, 1), "ComicInfo embedded + series.json exported (default ON)");

        let sj_raw = std::fs::read_to_string(series_dir.join("series.json")).expect("series.json written");
        let sj: serde_json::Value = serde_json::from_str(&sj_raw).unwrap();
        assert_eq!(sj["metadata"]["comicid"], 796);
        assert_eq!(sj["metadata"]["status"], "Ended");
        // #199: the Mylar-spec slots now carry the Series defaults instead of hardcoded nulls.
        assert_eq!(sj["metadata"]["imprint"], "Black Label");
        assert_eq!(sj["metadata"]["age_rating"], "Mature 17+");
        // publication_run derives from Issue.releaseDate — the Phase 2 round-trip feeding this file.
        assert_eq!(sj["metadata"]["publication_run"], "May 2012 - May 2012");
        // #239: only the kept attachment carries the flag; the ordinary one's entry is unchanged.
        let avs = sj["omnibus"]["attached_volumes"].as_array().expect("attached_volumes block");
        assert_eq!(avs.len(), 2);
        assert_eq!(avs[0]["volume_id"], "7001");
        assert_eq!(avs[0]["retained"], true);
        assert_eq!(avs[1]["volume_id"], "7002");
        assert!(avs[1].get("retained").is_none(), "an ordinary attachment's entry has no retained key");

        // -- 2. Wipe the database. The files are now the only source of truth.
        sqlx::query(r#"DELETE FROM "Issue""#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"DELETE FROM "Series""#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"DELETE FROM "AttachedVolume""#).execute(&db.pool).await.unwrap();

        // -- 3. Rescan from disk alone.
        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "rt_lib".to_string(), None)
            .await
            .expect("rescan after wipe");

        // Issue.fileAddedAt (#206 follow-up): a file the scan indexes is an arrival, stamped in
        // Prisma's SQLite form (INTEGER epoch-ms) so it sorts with every Node-written stamp.
        let fa = sqlx::query(r#"SELECT "fileAddedAt" AS fa, typeof("fileAddedAt") AS t FROM "Issue""#)
            .fetch_one(&db.pool).await.expect("the rebuilt issue");
        assert_eq!(fa.get::<String, _>("t"), "integer", "fileAddedAt is epoch-ms like Prisma writes it");
        let fa_ms: i64 = fa.get("fa");
        let sys_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        assert!((sys_ms - fa_ms).abs() < 3_600_000, "stamped at scan time, got {}", fa_ms);

        // -- 4. The series came back identical, from ComicInfo + series.json.
        let s = sqlx::query(
            r#"SELECT id, name, year, publisher, "metadataId", "metadataSource", "matchState",
                      description, status, "bookType", genres FROM "Series" WHERE "libraryId" = 'rt_lib'"#,
        )
        .fetch_one(&db.pool).await.expect("exactly one rebuilt series");
        assert_eq!(s.get::<String, _>("name"), "Batman");
        assert_eq!(s.get::<i64, _>("year"), 2011);
        assert_eq!(s.get::<String, _>("publisher"), "DC Comics");
        assert_eq!(s.get::<Option<String>, _>("metadataId").as_deref(), Some("796"));
        assert_eq!(s.get::<String, _>("metadataSource"), "COMICVINE");
        assert_eq!(s.get::<String, _>("matchState"), "MATCHED");
        assert_eq!(s.get::<Option<String>, _>("description").as_deref(), Some("The Dark Knight returns."));
        assert_eq!(s.get::<Option<String>, _>("status").as_deref(), Some("Ended"));
        assert_eq!(s.get::<Option<String>, _>("bookType").as_deref(), Some("Print"));
        // Series genres re-aggregate from the issues' ComicInfo (scan 5E).
        assert_eq!(s.get::<Option<String>, _>("genres").as_deref(), Some(r#"["Crime","Super-Hero"]"#));

        // #199 read-side (5H): the series-wide ComicInfo defaults ALSO survive the wipe — the embed
        // wrote them into the file's ComicInfo, the rescan read them back, and fill-blank restored
        // the columns. This is the durability half of the beta.012 feature.
        let ci = sqlx::query(
            r#"SELECT imprint, "ageRating", CAST("communityRating" AS TEXT) AS cr,
                      CAST("blackAndWhite" AS INTEGER) AS bw, tags, editor, "languageISO",
                      "storyArcNumber", notes
               FROM "Series" WHERE "libraryId" = 'rt_lib'"#,
        )
        .fetch_one(&db.pool).await.expect("rebuilt series ComicInfo defaults");
        assert_eq!(ci.get::<Option<String>, _>("imprint").as_deref(), Some("Black Label"));
        assert_eq!(ci.get::<Option<String>, _>("ageRating").as_deref(), Some("Mature 17+"));
        assert_eq!(ci.get::<Option<String>, _>("cr").as_deref(), Some("4.5"));
        assert_eq!(ci.get::<Option<i64>, _>("bw"), Some(1));
        assert_eq!(ci.get::<Option<String>, _>("tags").as_deref(), Some(r#"["noir"]"#));
        assert_eq!(ci.get::<Option<String>, _>("editor").as_deref(), Some(r#"["Mark Doyle"]"#));
        assert_eq!(ci.get::<Option<String>, _>("languageISO").as_deref(), Some("en"));
        assert_eq!(ci.get::<Option<String>, _>("storyArcNumber").as_deref(), Some("2"));
        assert_eq!(ci.get::<Option<String>, _>("notes").as_deref(), Some("Curated series note"));

        // -- 5. The issue came back identical, from its own ComicInfo.
        let series_id: String = s.get("id");
        let i = sqlx::query(
            r#"SELECT number, "matchState", "metadataId", "metadataSource", status, "pageCount",
                      name, description, "releaseDate", genres, writers, artists, "coverArtists",
                      colorists, letterers, characters, teams, locations, "storyArcs", inker, editor, translator,
                      gtin, "alternateNumber", "scanInformation", tags, notes
               FROM "Issue" WHERE "seriesId" = $1"#,
        )
        .bind(&series_id)
        .fetch_one(&db.pool).await.expect("exactly one rebuilt issue");
        assert_eq!(i.get::<String, _>("number"), "5", "ComicInfo <Number> beat the '001' in the filename");
        assert_eq!(i.get::<Option<String>, _>("releaseDate").as_deref(), Some("2012-05-09"), "Y/M/D round-tripped");
        assert_eq!(i.get::<String, _>("matchState"), "DEEP_SYNCED", "credits from file → no lazy fetch on open");
        assert_eq!(i.get::<Option<String>, _>("metadataId").as_deref(), Some("900001"));
        assert_eq!(i.get::<String, _>("metadataSource"), "COMICVINE");
        assert_eq!(i.get::<String, _>("status"), "DOWNLOADED");
        assert_eq!(i.get::<i64, _>("pageCount"), 3);
        assert_eq!(i.get::<Option<String>, _>("name").as_deref(), Some("Night of the Owls"));
        assert_eq!(i.get::<Option<String>, _>("description").as_deref(), Some("A conspiracy of owls."));
        assert_eq!(i.get::<Option<String>, _>("genres").as_deref(), Some(r#"["Crime","Super-Hero"]"#));
        assert_eq!(i.get::<Option<String>, _>("writers").as_deref(), Some(r#"["Scott Snyder"]"#));
        // Call-3 Beta A: the split holds through the loop — pencillers stay clean of inkers…
        assert_eq!(i.get::<Option<String>, _>("artists").as_deref(), Some(r#"["Greg Capullo"]"#));
        // …the issue's own inker round-trips via its <Inker> tag…
        assert_eq!(i.get::<Option<String>, _>("inker").as_deref(), Some(r#"["Jonathan Glapion"]"#));
        // …and the series-default editor comes back ON THE ISSUE too: ComicInfo is per-file, so the
        // embedded <Editor> fallback reads back as the issue's own value. Understood + accepted —
        // the file genuinely lists that editor, and the next embed emits the identical XML.
        assert_eq!(i.get::<Option<String>, _>("editor").as_deref(), Some(r#"["Mark Doyle"]"#));
        assert_eq!(i.get::<Option<String>, _>("translator"), None::<String>);
        // Beta B: the issue's own per-file fields survive the wipe via their ComicInfo tags…
        assert_eq!(i.get::<Option<String>, _>("gtin").as_deref(), Some("9791234567897"));
        assert_eq!(i.get::<Option<String>, _>("alternateNumber").as_deref(), Some("19B"));
        assert_eq!(i.get::<Option<String>, _>("scanInformation").as_deref(), Some("ScanGroup v2"));
        // …and series-sourced defaults read back per-issue like editor above (per-file semantics).
        assert_eq!(i.get::<Option<String>, _>("tags").as_deref(), Some(r#"["noir"]"#));
        assert_eq!(i.get::<Option<String>, _>("notes").as_deref(), Some("Curated series note"));
        assert_eq!(i.get::<Option<String>, _>("coverArtists").as_deref(), Some(r#"["Greg Capullo"]"#));
        assert_eq!(i.get::<Option<String>, _>("colorists").as_deref(), Some(r#"["FCO Plascencia"]"#));
        assert_eq!(i.get::<Option<String>, _>("letterers").as_deref(), Some(r#"["Richard Starkings"]"#));
        assert_eq!(i.get::<Option<String>, _>("characters").as_deref(), Some(r#"["Batman"]"#));
        assert_eq!(i.get::<Option<String>, _>("teams").as_deref(), Some(r#"["Court of Owls"]"#));
        assert_eq!(i.get::<Option<String>, _>("locations").as_deref(), Some(r#"["Gotham City"]"#));
        assert_eq!(i.get::<Option<String>, _>("storyArcs").as_deref(), Some(r#"["Night of the Owls"]"#));

        // #239: both attachments came back from series.json, and "kept as its own series" with them —
        // a rebuilt library must not ask the admin again (or recreate the parent's skeletons).
        let restored: Vec<(String, String, i64)> = sqlx::query(
            r#"SELECT "volumeId", kind, CAST(retained AS INTEGER) AS retained FROM "AttachedVolume" ORDER BY "volumeId""#,
        )
        .fetch_all(&db.pool).await.unwrap()
        .iter()
        .map(|r| (r.get("volumeId"), r.get("kind"), r.get("retained")))
        .collect();
        assert_eq!(restored, vec![
            ("7001".to_string(), "COLLECTED".to_string(), 1),
            ("7002".to_string(), "ANNUAL".to_string(), 0),
        ]);

        // -- 6. Zero recurring cost: the rebuilt series is file-complete, so the scheduled
        //       metadata sweep excludes it — browsing AND idling spend no provider calls.
        let complete: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            r#"SELECT COUNT(*) FROM "Series" WHERE "metadataId" IS NOT NULL AND {}"#,
            crate::metadata::file_complete_predicate()
        )))
        .fetch_one(&db.pool).await.unwrap();
        assert_eq!(complete, 1, "the rebuilt series is excluded from the scheduled provider sweep");

        // -- 7. #239, the other restore path (5J): the series is ALREADY in the database when its
        //       series.json arrives — only the attachments are gone, and it holds an unattached
        //       annual file. The kept choice must come back here too.
        sqlx::query(r#"DELETE FROM "AttachedVolume""#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"UPDATE "Issue" SET "isAnnual" = 1, "attachedVolumeId" = NULL"#).execute(&db.pool).await.unwrap();
        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "rt_lib".to_string(), None)
            .await
            .expect("rescan with the series still in place");
        let restored: Vec<(String, i64)> = sqlx::query(
            r#"SELECT "volumeId", CAST(retained AS INTEGER) AS retained FROM "AttachedVolume" WHERE "seriesId" = $1 ORDER BY "volumeId""#,
        )
        .bind(&series_id)
        .fetch_all(&db.pool).await.unwrap()
        .iter()
        .map(|r| (r.get("volumeId"), r.get("retained")))
        .collect();
        assert_eq!(restored, vec![("7001".to_string(), 1), ("7002".to_string(), 0)]);

        drop(db);
        let _ = std::fs::remove_dir_all(&base);
    }
    // ==== #255: a Special's file in its parent's folder ====

    /// Absolute Batman (2024) with Absolute Batman: Ark-M attached as a SPECIAL, the run's #1 on disk
    /// and indexed. Returns the db, the library root and the series folder.
    async fn special_fixture(tag: &str) -> (crate::db::Db, std::path::PathBuf, std::path::PathBuf) {
        let base = std::env::temp_dir().join(format!("omnibus_sp255_{}_{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir = base.join("Absolute Batman (2024)");
        std::fs::create_dir_all(&dir).unwrap();
        let db_file = base.join("sp.db");
        File::create(&db_file).unwrap();
        let db = crate::db::Db::connect(&format!("file:{}", db_file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        scan_schema(&db).await;
        sqlx::query(r#"INSERT INTO "Library" (id, name, path) VALUES ('lib', 'Comics', $1)"#)
            .bind(base.to_string_lossy().replace('\\', "/")).execute(&db.pool).await.unwrap();
        (db, base, dir)
    }

    #[tokio::test]
    async fn a_specials_file_landing_in_its_parent_joins_its_lane_and_never_takes_the_runs_number() {
        let (db, base, dir) = special_fixture("existing").await;
        let d = dir.to_string_lossy().replace('\\', "/");
        let run = dir.join("Absolute Batman #001 (2024).cbz");
        write_test_cbz(&run, b"RUN", Some("<ComicInfo><Series>Absolute Batman</Series><Number>1</Number><Publisher>DC Comics</Publisher><ComicVineVolumeId>160294</ComicVineVolumeId></ComicInfo>"));
        sqlx::query(r#"INSERT INTO "Series" (id, "folderPath", name, year, publisher, "metadataId", "metadataSource", "matchState", "libraryId") VALUES ('parent', $1, 'Absolute Batman', 2024, 'DC Comics', '160294', 'COMICVINE', 'MATCHED', 'lib')"#)
            .bind(&d).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name) VALUES ('att_sp', 'parent', 'COMICVINE', '169970', 'SPECIAL', 'Absolute Batman: Ark-M')"#)
            .execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "metadataId", "metadataSource", number, status, "filePath") VALUES ('p1', 'parent', '9100001', 'COMICVINE', '1', 'DOWNLOADED', $1)"#)
            .bind(run.to_string_lossy().replace('\\', "/")).execute(&db.pool).await.unwrap();
        // The lane's skeleton for its #1, and two of the Special's files: one known by its name alone,
        // one by the volume id its ComicInfo carries.
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "metadataId", "metadataSource", number, status, "attachedVolumeId") VALUES ('sp1', 'parent', '1151955', 'COMICVINE', '1', 'WANTED', 'att_sp')"#)
            .execute(&db.pool).await.unwrap();
        write_test_cbz(&dir.join("Absolute Batman Ark-M #001 (2026).cbz"), b"SPECIAL", None);
        write_test_cbz(&dir.join("Ark-M Variant 002.cbz"), b"SPECIAL2", Some("<ComicInfo><Series>Absolute Batman: Ark-M</Series><Number>2</Number><ComicVineVolumeId>169970</ComicVineVolumeId></ComicInfo>"));
        // Known by its name alone, with no lane row for its number yet: unbound, for the lane's name claim.
        write_test_cbz(&dir.join("Absolute Batman Ark-M #003 (2026).cbz"), b"SPECIAL3", None);

        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");

        type Row = (String, String, Option<String>, Option<String>, i64); // id, number, lane, file, isAnnual
        let rows: Vec<Row> = sqlx::query(
            r#"SELECT id, number, "attachedVolumeId", "filePath", CAST("isAnnual" AS INTEGER) AS annual FROM "Issue" ORDER BY "attachedVolumeId", number"#,
        )
        .fetch_all(&db.pool).await.unwrap().iter()
        .map(|r| (r.get("id"), r.get("number"), r.get("attachedVolumeId"), r.get("filePath"), r.get("annual")))
        .collect();
        let path_of = |id: &str| rows.iter().find(|r| r.0 == id).and_then(|r| r.3.clone()).unwrap_or_default();
        // The run's #1 keeps its own file.
        assert!(path_of("p1").ends_with("Absolute Batman #001 (2024).cbz"), "{rows:?}");
        // The Special's #1 file fills the lane's own row; its #2 joins the lane as a new row.
        assert!(path_of("sp1").ends_with("Absolute Batman Ark-M #001 (2026).cbz"), "{rows:?}");
        let lane: Vec<_> = rows.iter().filter(|r| r.2.as_deref() == Some("att_sp")).map(|r| (r.1.as_str(), r.4)).collect();
        assert_eq!(lane, vec![("1", 0), ("2", 0)], "{rows:?}");
        let unbound: Vec<_> = rows.iter().filter(|r| r.2.is_none() && r.0 != "p1").map(|r| (r.1.as_str(), r.3.clone().unwrap_or_default())).collect();
        assert_eq!(unbound.len(), 1, "{rows:?}");
        assert_eq!(unbound[0].0, "3", "parsed under the Special's own name: {rows:?}");
        assert!(unbound[0].1.ends_with("Absolute Batman Ark-M #003 (2026).cbz"));
        assert_eq!(rows.len(), 4, "no twin rows: {rows:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn a_rebuild_restores_a_specials_file_onto_its_lane_by_its_embedded_volume() {
        let (db, base, dir) = special_fixture("rebuild").await;
        std::fs::write(dir.join("series.json"), r#"{
            "version": "1.0.2",
            "metadata": { "name": "Absolute Batman", "comicid": 160294, "year": 2024, "publisher": "DC Comics" },
            "omnibus": { "attached_volumes": [
                { "source": "COMICVINE", "volume_id": "169970", "kind": "SPECIAL", "name": "Absolute Batman: Ark-M", "start_year": 2026 }
            ] }
        }"#).unwrap();
        write_test_cbz(&dir.join("Absolute Batman #001 (2024).cbz"), b"RUN", Some("<ComicInfo><Series>Absolute Batman</Series><Number>1</Number><Publisher>DC Comics</Publisher><ComicVineVolumeId>160294</ComicVineVolumeId></ComicInfo>"));
        write_test_cbz(&dir.join("Absolute Batman Ark-M #001 (2026).cbz"), b"SPECIAL", Some("<ComicInfo><Series>Absolute Batman</Series><Number>1</Number><Publisher>DC Comics</Publisher><ComicVineVolumeId>169970</ComicVineVolumeId></ComicInfo>"));

        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");

        let rows: Vec<(String, Option<String>, i64)> = sqlx::query(
            r#"SELECT i."filePath", av.kind, CAST(i."isAnnual" AS INTEGER) AS annual FROM "Issue" i LEFT JOIN "AttachedVolume" av ON av.id = i."attachedVolumeId" ORDER BY i."filePath""#,
        )
        .fetch_all(&db.pool).await.unwrap().iter()
        .map(|r| (r.get::<Option<String>, _>("filePath").unwrap_or_default(), r.get("kind"), r.get("annual")))
        .collect();
        assert_eq!(rows.len(), 2, "{rows:?}");
        assert!(rows[0].0.ends_with("Absolute Batman #001 (2024).cbz") && rows[0].1.is_none(), "the run's #1 stays the run's: {rows:?}");
        assert!(rows[1].0.ends_with("Absolute Batman Ark-M #001 (2026).cbz"), "{rows:?}");
        assert_eq!((rows[1].1.as_deref(), rows[1].2), (Some("SPECIAL"), 0), "the Special's file is back on its lane, not an annual: {rows:?}");
        let _ = std::fs::remove_dir_all(&base);
    }
    #[tokio::test]
    async fn a_run_file_never_fills_a_specials_row_and_a_bare_one_shot_is_its_own_number() {
        let (db, base, dir) = special_fixture("guards").await;
        let d = dir.to_string_lossy().replace('\\', "/");
        sqlx::query(r#"INSERT INTO "Series" (id, "folderPath", name, year, publisher, "metadataId", "metadataSource", "matchState", "libraryId") VALUES ('parent', $1, 'Batman', 2016, 'DC Comics', '91273', 'COMICVINE', 'MATCHED', 'lib')"#)
            .bind(&d).execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "AttachedVolume" (id, "seriesId", "metadataSource", "volumeId", kind, name) VALUES ('att_arkm', 'parent', 'COMICVINE', '169970', 'SPECIAL', 'Batman: Ark-M'), ('att_y100', 'parent', 'COMICVINE', '18166', 'SPECIAL', 'Batman: Year 100')"#)
            .execute(&db.pool).await.unwrap();
        // The Special's skeleton for its #1 comes FIRST, then the run's own #1 skeleton.
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "metadataId", "metadataSource", number, status, "attachedVolumeId") VALUES ('sp1', 'parent', '1151955', 'COMICVINE', '1', 'WANTED', 'att_arkm')"#)
            .execute(&db.pool).await.unwrap();
        sqlx::query(r#"INSERT INTO "Issue" (id, "seriesId", "metadataId", "metadataSource", number, status) VALUES ('p1', 'parent', '9100001', 'COMICVINE', '1', 'WANTED')"#)
            .execute(&db.pool).await.unwrap();
        write_test_cbz(&dir.join("Batman #001 (2016).cbz"), b"RUN", None);
        // A one-shot named only after its volume: the name rule's #1, though "100" is the only number in it.
        write_test_cbz(&dir.join("Batman Year 100 (2006).cbz"), b"Y100", None);

        scan_library(db.clone(), base.to_string_lossy().replace('\\', "/"), "lib".to_string(), None).await.expect("scan");

        type Row = (String, String, Option<String>, Option<String>); // id, number, lane, file
        let rows: Vec<Row> = sqlx::query(r#"SELECT id, number, "attachedVolumeId", "filePath" FROM "Issue" ORDER BY id"#)
            .fetch_all(&db.pool).await.unwrap().iter()
            .map(|r| (r.get("id"), r.get("number"), r.get("attachedVolumeId"), r.get("filePath")))
            .collect();
        let file_of = |id: &str| rows.iter().find(|r| r.0 == id).and_then(|r| r.3.clone()).unwrap_or_default();
        assert!(file_of("p1").ends_with("Batman #001 (2016).cbz"), "the run's #1 fills the run's row: {rows:?}");
        assert_eq!(file_of("sp1"), "", "never the Special's row: {rows:?}");
        let one_shot = rows.iter().find(|r| r.3.as_deref().is_some_and(|f| f.ends_with("Batman Year 100 (2006).cbz"))).expect("indexed");
        assert_eq!((one_shot.1.as_str(), one_shot.2.as_deref()), ("1", None), "its own #1, unbound for the lane's claim: {rows:?}");
        let _ = std::fs::remove_dir_all(&base);
    }
}
