use anyhow::{Context, Result};
use image::DynamicImage;
use rayon::prelude::*;
use std::fs::{self, File};
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use crate::db::Db;
use sqlx::Row;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use webp::Encoder;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

/// Represents a processed page ready to be zipped
struct ProcessedPage {
    filename: String,
    data: Vec<u8>,
}

/// Numeric-aware, case-insensitive comparison so `page2` sorts before `page10`
/// (parity with Node's `localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })`).
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let a = a.to_lowercase();
    let b = b.to_lowercase();
    let mut ai = a.chars().peekable();
    let mut bi = b.chars().peekable();
    loop {
        match (ai.peek().copied(), bi.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(ca), Some(cb)) => {
                if ca.is_ascii_digit() && cb.is_ascii_digit() {
                    let mut na = String::new();
                    while let Some(&c) = ai.peek() {
                        if c.is_ascii_digit() { na.push(c); ai.next(); } else { break; }
                    }
                    let mut nb = String::new();
                    while let Some(&c) = bi.peek() {
                        if c.is_ascii_digit() { nb.push(c); bi.next(); } else { break; }
                    }
                    let va = na.trim_start_matches('0');
                    let vb = nb.trim_start_matches('0');
                    // Longer (after stripping leading zeros) = larger number; else compare lexically.
                    let ord = va.len().cmp(&vb.len()).then_with(|| va.cmp(vb));
                    if ord != Ordering::Equal { return ord; }
                } else {
                    if ca != cb { return ca.cmp(&cb); }
                    ai.next();
                    bi.next();
                }
            }
        }
    }
}

// ============================================================================
// Native OS extraction (parity with Node converter.ts beta.028-034)
//
// Official `unrar` is the primary decoder: unar/XADMaster corrupts some files
// inside RAR 2.0 archives (common in vintage comic rips). `unar` remains the
// fallback because it auto-detects other formats, e.g. genuine 7z archives
// (.cb7). ZIPs in disguise are routed by magic bytes and never reach either.
// ============================================================================

/// Reads the leading magic bytes of a file; returns an empty vec on any failure. 8 bytes so the
/// 6-byte 7z signature fits alongside the shorter zip/RAR ones.
pub(crate) fn read_file_signature(path: &Path) -> Vec<u8> {
    let mut buf = [0u8; 8];
    match File::open(path).and_then(|mut f| f.read(&mut buf)) {
        Ok(n) => buf[..n].to_vec(),
        Err(_) => Vec::new(),
    }
}

/// "PK" ZIP local-file-header signature.
pub(crate) fn is_zip_signature(sig: &[u8]) -> bool {
    sig.len() >= 2 && sig[0] == 0x50 && sig[1] == 0x4B
}

/// 7z signature (`7z\xBC\xAF\x27\x1C`) — a real .cb7, as opposed to a ZIP/RAR wearing a .cb7 name.
fn is_7z_signature(sig: &[u8]) -> bool {
    sig.len() >= 6 && sig[..6] == [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C]
}

/// Image formats considered valid pages (parity with Node IMAGE_EXT_REGEX).
fn is_image_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    [".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"].iter().any(|e| lower.ends_with(e))
}

/// Archive formats Omnibus can import (parity with Node COMIC_EXT_REGEX).
fn is_comic_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    [".cbz", ".cbr", ".zip", ".rar", ".cb7", ".epub"].iter().any(|e| lower.ends_with(e))
}

/// Image entries in an `unrar lb` (bare listing) output.
fn count_image_lines(listing: &str) -> usize {
    listing.lines().filter(|line| is_image_name(line.trim())).count()
}

struct NativeExtraction {
    /// Page count from the unrar listing — the caller MUST validate the extracted image count
    /// against it (extraction success is never judged by exit code). None when unar/zip handled it.
    expected_pages: Option<usize>,
    /// stderr/error detail from a non-zero unrar extract exit, surfaced in validation failures.
    unrar_exit_detail: Option<String>,
}

/// Extracts a cbr/rar/cb7 archive into `temp_dir` using the native CLI decoders.
///
/// Extensions lie: .cbr files are frequently ZIPs in disguise, and unrar exits 0 with an empty
/// listing for them — so the real container format, not the extension or exit code, picks the
/// decoder. unrar also exits non-zero for benign structural quirks (e.g. a missing end-of-archive
/// block) even when the listing/extraction completed, so its stdout is salvaged and success is
/// judged by the extracted-vs-listed page count.
fn extract_archive_native(source: &Path, temp_dir: &Path) -> Result<NativeExtraction> {
    let file_name = source.file_name().unwrap_or_default().to_string_lossy().to_string();
    let sig = read_file_signature(source);

    if is_zip_signature(&sig) {
        log::info!("[Converter] {} is a ZIP in disguise — extracting natively", file_name);
        extract_zip(source, temp_dir)?;
        return Ok(NativeExtraction { expected_pages: None, unrar_exit_detail: None });
    }

    // #276: a 7z is extracted by the 7z crate the reader already uses (it rejects entry names that
    // would land outside temp_dir), so a .cb7 - or a 7z named .cbz - no longer needs the unar CLI.
    // The listed page count is checked like unrar's. If the crate can't decode it, unar still gets
    // a try below.
    let is_7z = is_7z_signature(&sig);
    if is_7z {
        match sevenz_rust2::decompress_file(source, temp_dir) {
            Ok(()) => {
                let expected_pages = sevenz_image_entries(source).ok().map(|pages| pages.len());
                return Ok(NativeExtraction { expected_pages, unrar_exit_detail: None });
            }
            Err(e) => {
                log::warn!("[Converter] {} couldn't be extracted as a 7z ({}); trying unar", file_name, e);
                let _ = fs::remove_dir_all(temp_dir);
                fs::create_dir_all(temp_dir).context("Failed to recreate temp directory")?;
            }
        }
    }

    // unrar listing — stdout is salvaged even when the exit code is non-zero. An empty listing
    // means "not a RAR" (unrar succeeds silently on non-RAR input) → route to unar instead.
    // A missing unrar binary also falls through to unar. A 7z skips it.
    let listing = if is_7z { None } else { Command::new("unrar")
        .args(["lb", "-p-"])
        .arg(source)
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .filter(|s| !s.trim().is_empty()) };

    if let Some(listing) = listing {
        let expected_pages = count_image_lines(&listing);
        let mut unrar_exit_detail = None;
        match Command::new("unrar")
            .args(["x", "-y", "-o+", "-p-", "-idq"])
            .arg(source)
            .arg(format!("{}{}", temp_dir.display(), std::path::MAIN_SEPARATOR))
            .output()
        {
            Ok(o) if !o.status.success() => {
                let stderr = String::from_utf8_lossy(&o.stderr).trim().to_string();
                unrar_exit_detail =
                    Some(if stderr.is_empty() { format!("unrar exited with {}", o.status) } else { stderr });
            }
            Err(e) => unrar_exit_detail = Some(e.to_string()),
            _ => {}
        }
        return Ok(NativeExtraction { expected_pages: Some(expected_pages), unrar_exit_detail });
    }

    // unar fallback: format-agnostic decoder for everything that isn't a RAR or ZIP (genuine 7z, etc.)
    match Command::new("unar")
        .args(["-q", "-p", "", "-o"])
        .arg(temp_dir)
        .args(["-f", "-D"])
        .arg(source)
        .output()
    {
        Ok(o) if o.status.success() => Ok(NativeExtraction { expected_pages: None, unrar_exit_detail: None }),
        Ok(o) => {
            let stderr = String::from_utf8_lossy(&o.stderr).trim().to_string();
            anyhow::bail!(
                "Native extraction failed: {}",
                if stderr.is_empty() { "Unknown CLI error".to_string() } else { stderr }
            )
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            anyhow::bail!("Native extraction failed: unar binary not found on PATH (is it installed in this environment?)")
        }
        Err(e) => anyhow::bail!("Native extraction failed: {}", e),
    }
}

/// Validates the extracted page count against the unrar listing (never the exit code).
fn validate_extraction(extraction: &NativeExtraction, extracted_images: usize) -> Result<()> {
    if let Some(expected) = extraction.expected_pages {
        if extracted_images < expected {
            let detail = extraction
                .unrar_exit_detail
                .clone()
                .unwrap_or_else(|| "archive may be damaged".to_string());
            anyhow::bail!(
                "Native extraction failed: only {} of {} pages extracted ({})",
                extracted_images,
                expected,
                detail
            );
        }
    }
    Ok(())
}

/// Base directory for extraction temp work. Honors the configured cache dir (OMNIBUS_CACHE_DIR — set
/// to /config/cache on the container, CACHE_DIR accepted as an alias) so temp files land on the
/// mounted cache volume, never the container's ephemeral root fs. Defaults to /config/cache to match
/// the Node app's paths.ts, so a missing env can't silently redirect heavy extraction to /tmp.
pub(crate) fn extraction_temp_base() -> PathBuf {
    std::env::var("OMNIBUS_CACHE_DIR")
        .or_else(|_| std::env::var("CACHE_DIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/config/cache"))
}

/// Where to build a replacement for `target` before renaming it into place. Every library write
/// uses this:
/// * The same folder, so the final rename is atomic and never crosses a mount.
/// * Unique per call, so two writers of the same file never share, truncate or rename each other's
///   temp file. A fixed "X.cbz.tmp" was shared by a convert of "X.cbr", a repack of "X.cbz" and
///   every embed into it.
/// * Hidden and always ending in ".tmp", so a scan or watched-folder walk (which pick files by
///   extension) never takes a half-written archive for a comic.
/// * The name part is capped, so a long comic name plus the suffix stays inside the 255-byte
///   filename limit.
pub(crate) fn temp_sibling(target: &Path, tag: &str) -> PathBuf {
    let token = uuid::Uuid::new_v4().simple().to_string();
    target.with_file_name(format!(".{}.{}-{}.tmp", capped_name(target), tag, &token[..12]))
}

/// `target`'s file name cut to at most 120 bytes, on a character boundary, so a hidden name built
/// from it plus a suffix stays inside the 255-byte filename limit.
fn capped_name(target: &Path) -> String {
    let name = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let mut short = String::new();
    for ch in name.chars() {
        if short.len() + ch.len_utf8() > 120 {
            break;
        }
        short.push(ch);
    }
    short
}

/// beta.028: where a damaged original is kept: ".<name>.original-<12 hex>" beside it. Hidden, and
/// its extension is "original-...", never a comic's, so no scan or watched-folder walk takes it for
/// a comic. Nothing in the app deletes it: whether the CBZ is good enough is the owner's call.
pub(crate) fn kept_original_path(original: &Path) -> PathBuf {
    let token = uuid::Uuid::new_v4().simple().to_string();
    original.with_file_name(format!(".{}.original-{}", capped_name(original), &token[..12]))
}

/// beta.028: the original of a conversion, once the CBZ is in place under another name. After a
/// clean extraction it is removed, as before. When unrar didn't finish cleanly (`damage`: it exited
/// non-zero, yet every page it listed came out, so the conversion went ahead) it is kept, renamed to
/// kept_original_path: the CBZ holds what unrar could read, and the original is the only copy of
/// anything it couldn't.
fn retire_original(original: &Path, damage: Option<&str>) -> std::io::Result<()> {
    let Some(detail) = damage else { return fs::remove_file(original) };
    let kept = kept_original_path(original);
    fs::rename(original, &kept)?;
    warn_kept(original, &kept, detail);
    Ok(())
}

/// beta.028: the same rule for a damaged original rebuilt under its own name (a RAR or 7z wearing a
/// .cbz name, #276): before the rebuild replaces it, it gets a second name at kept_original_path - a
/// hard link, or a copy where the mount has none. That name comes back so the caller can remove it if
/// the rebuild ends up replacing nothing.
fn keep_before_in_place_rebuild(original: &Path, damage: Option<&str>) -> Result<Option<PathBuf>> {
    if damage.is_none() {
        return Ok(None);
    }
    let kept = kept_original_path(original);
    if fs::hard_link(original, &kept).is_err() {
        if let Err(e) = fs::copy(original, &kept) {
            let _ = fs::remove_file(&kept);
            anyhow::bail!("unrar reported damage in {:?} and a copy of it couldn't be kept, so it was left as it is: {}", original.file_name().unwrap_or_default(), e);
        }
    }
    Ok(Some(kept))
}

fn warn_kept(original: &Path, kept: &Path, detail: &str) {
    log::warn!(
        "[Converter] unrar reported damage in {:?} ({}) though every page it listed came out: the original is kept beside the CBZ as {:?}",
        original.file_name().unwrap_or_default(),
        detail,
        kept.file_name().unwrap_or_default()
    );
}

/// The name a file takes when its own is already taken: "<stem> (copy N).<ext>", the same rule as
/// the upload route and the importer's signature fix-up (src/lib/utils/unique-path.ts). Never a bare
/// " (N)": the filename parser reads a trailing bare number as the issue number on scene-style names,
/// and the Smart Matcher numbers /unmatched files with it ("Saga 054 (2018) (Digital) (1)" parses as #1).
pub(crate) fn copy_name(file_name: &std::ffi::OsStr, n: u32) -> std::ffi::OsString {
    let as_path = Path::new(file_name);
    let mut name = std::ffi::OsString::new();
    match (as_path.file_stem(), as_path.extension()) {
        (Some(stem), Some(ext)) => {
            name.push(stem);
            name.push(format!(" (copy {}).", n));
            name.push(ext);
        }
        _ => {
            name.push(file_name);
            name.push(format!(" (copy {})", n));
        }
    }
    name
}

/// How many copy numbers are tried before giving up (the file then keeps the name it has) instead
/// of searching forever.
const MAX_COPIES: u32 = 9999;

/// Where `file_name` goes in `dir` without replacing anything: its own name when that is free, else
/// the first free "(copy N)". Anything at a name counts as taken - a file, a folder, a dangling link.
/// Used by the move into /unmatched and by the magic fix.
pub(crate) fn unique_dest(dir: &Path, file_name: &std::ffi::OsStr) -> Option<PathBuf> {
    let taken = |candidate: &Path| fs::symlink_metadata(candidate).is_ok();
    let own = dir.join(file_name);
    if !taken(&own) {
        return Some(own);
    }
    (1..=MAX_COPIES)
        .map(|n| dir.join(copy_name(file_name, n)))
        .find(|candidate| !taken(candidate))
}

/// What an in-place rewrite saw of the file it opened (#301): its size and modified time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FileStamp {
    len: u64,
    modified: Option<std::time::SystemTime>,
}

impl FileStamp {
    pub(crate) fn of(meta: &fs::Metadata) -> Self {
        Self { len: meta.len(), modified: meta.modified().ok() }
    }
}

#[cfg(test)]
type ReplaceHook = Box<dyn Fn(&Path)>;

#[cfg(test)]
thread_local! {
    /// Tests only: runs as replace_if_unchanged starts, so a test can move or change the original
    /// the way Standardize or another writer can while a big archive is being rewritten (#301).
    static BEFORE_REPLACE: std::cell::RefCell<Option<ReplaceHook>> = const { std::cell::RefCell::new(None) };
}

/// The last step of every in-place archive rewrite (#301): renames `tmp` over `path` only while
/// `path` still holds the file the rewrite read. Standardize can move that file while a big
/// archive is being rewritten, and renaming over its old name then creates a second copy there
/// instead of replacing anything. So when the file is gone or changed (another size or modified
/// time; inode numbers aren't dependable on SMB and FUSE mounts), the temp file is removed and
/// Ok(false) comes back: nothing changed, and the caller says so. A failed rename removes the temp
/// file too.
pub(crate) fn replace_if_unchanged(tmp: &Path, path: &Path, opened: FileStamp) -> std::io::Result<bool> {
    #[cfg(test)]
    BEFORE_REPLACE.with(|hook| {
        if let Some(hook) = hook.borrow().as_ref() {
            hook(path);
        }
    });
    let unchanged = fs::metadata(path).is_ok_and(|now| now.is_file() && FileStamp::of(&now) == opened);
    if !unchanged {
        let _ = fs::remove_file(tmp);
        return Ok(false);
    }
    fs::rename(tmp, path).inspect_err(|_| {
        let _ = fs::remove_file(tmp);
    })?;
    Ok(true)
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::path::Path;

    /// Whether a test that needs the unrar binary can run. Without unrar on PATH the test is
    /// skipped (a dev machine may not have it), unless OMNIBUS_REQUIRE_UNRAR is set: CI sets it on
    /// its engine test steps, so a runner that loses unrar fails the test instead. A skip passes
    /// silently there - cargo test prints a passing test's output only with --nocapture.
    pub(crate) fn unrar_or_skip() -> bool {
        if std::process::Command::new("unrar").arg("-?").output().is_ok() {
            return true;
        }
        assert!(
            std::env::var_os("OMNIBUS_REQUIRE_UNRAR").is_none(),
            "unrar is not on PATH, and OMNIBUS_REQUIRE_UNRAR says this run must have it"
        );
        eprintln!("skipping: unrar not on PATH");
        false
    }

    /// Runs `f` with `change` applied to the original right before its rewrite is renamed into
    /// place, the moment Standardize's move lands in #301.
    pub(crate) fn changing_mid_rewrite<R>(change: impl Fn(&Path) + 'static, f: impl FnOnce() -> R) -> R {
        super::BEFORE_REPLACE.with(|hook| *hook.borrow_mut() = Some(Box::new(change)));
        let out = f();
        super::BEFORE_REPLACE.with(|hook| *hook.borrow_mut() = None);
        out
    }

    /// #276: a real 7z holding `entries`, written as `file_name` inside `dir`. Any extension, so it
    /// can wear a .cbz name the way the archives in #276 did.
    pub(crate) fn make_7z(dir: &Path, file_name: &str, entries: &[(&str, &[u8])]) -> std::path::PathBuf {
        let staging = dir.join(format!(".staging-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&staging).unwrap();
        for (name, bytes) in entries {
            std::fs::write(staging.join(name), bytes).unwrap();
        }
        let path = dir.join(file_name);
        sevenz_rust2::compress_to_path(&staging, &path).unwrap();
        std::fs::remove_dir_all(&staging).unwrap();
        path
    }
}

/// Never clobber an existing .cbz when converting to one (the rule page removal and cover insertion
/// already follow): the original stays as it is — CBR/CB7 read natively — and the caller reports
/// why. A .cbz source is a repack of itself, not a conversion, so it is never refused.
fn refuse_existing_cbz(source: &Path, cbz: &Path) -> Result<()> {
    if !has_cbz_name(source) && cbz.exists() {
        anyhow::bail!(
            "A .cbz with this name already exists next to the original ({:?}) — keeping the original; resolve the duplicate first.",
            cbz.file_name().unwrap_or_default()
        );
    }
    Ok(())
}

fn has_cbz_name(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("cbz"))
}

/// Where a conversion's .cbz goes. A .cbz source - a repack, or (#276) a RAR or 7z wearing a .cbz
/// name - is rebuilt under its own name, case included, so the row that holds that name keeps
/// pointing at it. Anything else becomes "<name>.cbz" beside it.
fn cbz_output_path(source: &Path) -> PathBuf {
    if has_cbz_name(source) {
        source.to_path_buf()
    } else {
        source.with_extension("cbz")
    }
}

/// The last step of a conversion: the new archive goes into place. Rebuilding a file under its own
/// name (`opened` = what the conversion saw of it) follows #301's rule for every in-place rewrite,
/// so a file Standardize moved meanwhile never gets a copy at its old name.
fn place_converted(tmp: &Path, out: &Path, opened: Option<FileStamp>) -> Result<()> {
    match opened {
        Some(stamp) => {
            if !replace_if_unchanged(tmp, out, stamp)? {
                anyhow::bail!(
                    "{:?} was moved or changed while it was being converted, so it was left as it is",
                    out.file_name().unwrap_or_default()
                );
            }
        }
        None => fs::rename(tmp, out)?,
    }
    Ok(())
}

/// Fast, native function to extract a CBR/RAR/CB7 and repack it directly to CBZ (ZIP) without re-encoding images.
pub fn convert_cbr_to_cbz(cbr_path: &Path) -> Result<PathBuf> {
    if !cbr_path.exists() {
        anyhow::bail!("File does not exist: {:?}", cbr_path);
    }

    let cbz_path = cbz_output_path(cbr_path);
    let in_place = cbz_path == cbr_path;
    refuse_existing_cbz(cbr_path, &cbz_path)?;
    let opened = if in_place { Some(FileStamp::of(&fs::metadata(cbr_path)?)) } else { None };
    // Extraction temp lives under the configured cache dir (see extraction_temp_base).
    let temp_dir_base = extraction_temp_base();

    let temp_dir = temp_dir_base.join(format!("omnibus_extraction_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&temp_dir).context("Failed to create temp directory")?;

    // 1. Extract natively (unrar primary w/ salvage, unar fallback, ZIP-in-disguise sniff).
    let extraction = match extract_archive_native(cbr_path, &temp_dir) {
        Ok(x) => x,
        Err(e) => {
            let _ = fs::remove_dir_all(&temp_dir);
            return Err(e);
        }
    };
    if let Err(e) = validate_extraction(&extraction, find_images(&temp_dir)?.len()) {
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(e);
    }
    let damage = extraction.unrar_exit_detail.as_deref();
    let kept_in_place = if in_place {
        match keep_before_in_place_rebuild(cbr_path, damage) {
            Ok(kept) => kept,
            Err(e) => {
                let _ = fs::remove_dir_all(&temp_dir);
                return Err(e);
            }
        }
    } else {
        None
    };

    // 2. Build the new ZIP beside the original under a temp name, then rename it into place: an
    // interrupted run never leaves a half-written .cbz, and no existing file is ever written into.
    let temp_cbz = temp_sibling(&cbz_path, "convert");
    let built = (|| -> Result<()> {
        let mut zip = ZipWriter::new(File::create(&temp_cbz)?);
        // Use Deflated compression (standard ZIP)
        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

        // 3. Walk the temporary directory and stream files into the new ZIP
        zip_tree(&mut zip, &temp_dir, options)?;
        zip.finish()?;
        // A .cbz may have arrived while this one was being built.
        refuse_existing_cbz(cbr_path, &cbz_path)?;
        place_converted(&temp_cbz, &cbz_path, opened)
    })();
    if let Err(e) = built {
        let _ = fs::remove_file(&temp_cbz);
        let _ = fs::remove_dir_all(&temp_dir);
        if let Some(kept) = &kept_in_place {
            let _ = fs::remove_file(kept);
        }
        return Err(e);
    }

    // 4. Cleanup the temporary folder and retire the original CBR file - kept aside, not removed,
    // when unrar reported damage (a file rebuilt under its own name has no original left to retire;
    // a damaged one was kept above).
    fs::remove_dir_all(&temp_dir)?;
    if let Some(kept) = &kept_in_place {
        warn_kept(cbr_path, kept, damage.unwrap_or_default());
    }
    if !in_place {
        retire_original(cbr_path, damage)?;
    }

    Ok(cbz_path)
}

/// Reads the user's WebP conversion settings from the database.
/// Parity with converter.ts:25-30 — defaults: conversion OFF, quality 80.
pub async fn get_webp_settings(db: &sqlx::AnyPool) -> (bool, f32) {
    let rows = sqlx::query(
        r#"SELECT key, value FROM "SystemSetting" WHERE key IN ('convert_to_webp', 'webp_quality')"#
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let mut convert_to_webp = false;
    let mut webp_quality = 80.0_f32;
    for row in rows {
        let key: String = row.get("key");
        let value: String = row.get("value");
        match key.as_str() {
            "convert_to_webp" => convert_to_webp = value == "true",
            "webp_quality" => webp_quality = value.parse::<f32>().unwrap_or(80.0),
            _ => {}
        }
    }
    (convert_to_webp, webp_quality)
}

/// #276: Auto-Convert CBR/RAR to CBZ (`cbr_conversion_enabled`, on unless it says "false") with the
/// WebP settings a conversion uses, or None when it's off. A setting that can't be read counts as
/// the default, on.
pub async fn auto_convert_settings(db: &sqlx::AnyPool) -> Option<(bool, f32)> {
    let value: Option<String> = sqlx::query_scalar(r#"SELECT value FROM "SystemSetting" WHERE key = 'cbr_conversion_enabled'"#)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
    if value.as_deref() == Some("false") {
        return None;
    }
    Some(get_webp_settings(db).await)
}

/// #276: the library's .cbz/.zip files that are really RAR or 7z archives. Their names can't say
/// so, so each one's first bytes are read, off the async runtime.
async fn disguised_library_files(db: &Db) -> Result<Vec<(String, String)>> {
    let zip_named: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT id, "filePath" FROM "Issue" WHERE LOWER("filePath") LIKE '%.cbz' OR LOWER("filePath") LIKE '%.zip'"#,
    )
    .fetch_all(&db.pool)
    .await?;
    let found = tokio::task::spawn_blocking(move || {
        zip_named.into_iter().filter(|(_, file)| disguised_archive_kind(Path::new(file)).is_some()).collect::<Vec<_>>()
    })
    .await?;
    if !found.is_empty() {
        log::info!("[Converter] {} .cbz/.zip file(s) in the library are really RAR or 7z archives - converting them too.", found.len());
    }
    Ok(found)
}

/// The Parallel Background Sweep Job for converting all CBRs in the library.
/// An `issue_id` converts just that issue (beta.034 targeted conversion).
pub async fn process_cbr_sweep(db: Db, issue_id: Option<String>) -> anyhow::Result<(i32, i32, String)> {
    let issues: Vec<(String, String)> = if let Some(id) = &issue_id {
        sqlx::query_as(r#"SELECT id, "filePath" FROM "Issue" WHERE id = $1 AND "filePath" IS NOT NULL"#)
            .bind(id)
            .fetch_all(&db.pool)
            .await?
    } else {
        let mut issues: Vec<(String, String)> = sqlx::query_as(
            r#"SELECT id, "filePath" FROM "Issue"
               WHERE LOWER("filePath") LIKE '%.cbr' OR LOWER("filePath") LIKE '%.rar' OR LOWER("filePath") LIKE '%.cb7'"#
        ).fetch_all(&db.pool).await?;
        issues.extend(disguised_library_files(&db).await?);
        issues
    };

    if issues.is_empty() {
        let msg = match &issue_id {
            Some(id) => format!("Targeted issue {} not found or already converted.", id),
            None => "No CBR files found to convert.".to_string(),
        };
        return Ok((0, 0, msg));
    }

    // Honor the user's WebP settings (the sweep previously did a raw RAR→ZIP repack, ignoring them).
    let (convert_to_webp, webp_quality) = get_webp_settings(&db.pool).await;
    log::info!("[Converter] CBR sweep starting for {} files. WebP: {} (quality {}).", issues.len(), convert_to_webp, webp_quality);

    // Bound concurrency to the core count so a large library can't exhaust the blocking pool / thrash disk.
    let cfg = crate::engine_config::EngineConfig::load(&db.pool).await;
    let sem = Arc::new(Semaphore::new(cfg.convert_workers));
    let mut join_set = JoinSet::new();

    for (issue_id, file_path) in issues {
        let sem = sem.clone();

        join_set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            let path = PathBuf::from(&file_path);
            // Route through process_archive so the sweep honors WebP settings (parity with Node's convertCbrToCbz).
            let result = tokio::task::spawn_blocking(move || process_archive(&path, convert_to_webp, webp_quality)).await;
            match result {
                Ok(Ok(new_path)) => Ok((issue_id, new_path.to_string_lossy().to_string())),
                Ok(Err(e)) => Err(format!("Failed to convert {}: {}", file_path, e)),
                Err(e) => Err(format!("Conversion task panicked for {}: {}", file_path, e)),
            }
        });
    }

    let mut success = 0;
    let mut fail = 0;
    let mut details = String::new();

    // Await the conversions and update the database with the new .cbz file paths
    while let Some(res) = join_set.join_next().await {
        match res {
            Ok(Ok((issue_id, new_path))) => {
                // The freshly-built CBZ finally has a countable page count (the source RAR didn't) —
                // record it so OPDS-PSE stops advertising the issue as "0 pages".
                let pages = count_zip_pages(Path::new(&new_path)).unwrap_or(0);
                // The file is already converted on disk; if the DB update fails the record would point at a
                // deleted .cbr, so surface it rather than silently counting a success.
                if let Err(e) = sqlx::query(
                    r#"UPDATE "Issue" SET "filePath" = $1,
                           "pageCount" = CASE WHEN $2 > 0 THEN $2 ELSE "pageCount" END
                       WHERE id = $3"#
                )
                    .bind(&new_path)
                    .bind(pages)
                    .bind(&issue_id)
                    .execute(&db.pool).await
                {
                    log::error!("[Converter] Converted {} but failed to update its database path: {:?}", new_path, e);
                    fail += 1;
                    details.push_str(&format!("[WARN] Converted but DB update failed for {}\n", new_path));
                } else {
                    success += 1;
                }
            },
            Ok(Err(err_msg)) => {
                fail += 1;
                details.push_str(&format!("[FAIL] {}\n", err_msg));
            },
            Err(e) => {
                fail += 1;
                details.push_str(&format!("[FAIL] task join error: {}\n", e));
            },
        }
    }

    Ok((success, fail, details))
}

/// Converts a CBR/RAR file or repacks an existing CBZ/ZIP file. (Includes WebP support)
pub fn process_archive(
    source_path: &Path,
    convert_to_webp: bool,
    webp_quality: f32,
) -> Result<PathBuf> {
    log::info!("Starting processing for: {:?}", source_path.file_name().unwrap_or_default());

    // Always outputs a .cbz; converting to one never replaces an existing .cbz (checked again
    // before the final rename, in case one arrives while this one is being built). A .cbz is
    // rebuilt under its own name (see cbz_output_path).
    let output_path = cbz_output_path(source_path);
    let in_place = output_path == source_path;
    refuse_existing_cbz(source_path, &output_path)?;
    let opened = if in_place { Some(FileStamp::of(&fs::metadata(source_path)?)) } else { None };

    let ext = source_path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
    if !["cbr", "rar", "cb7", "cbz", "zip"].contains(&ext.as_str()) {
        anyhow::bail!("Unsupported file extension: {}", ext);
    }
    // #276: a zip name on a RAR or 7z. Reading it as a zip failed with "invalid Zip archive".
    let disguised = disguised_archive_kind(source_path);
    if let Some(kind) = disguised {
        log::info!("[Converter] {:?} is really a {} archive - converting it to a real .cbz", source_path.file_name().unwrap_or_default(), kind);
    }

    // 1. Extraction temp lives under the configured cache dir (see extraction_temp_base).
    let temp_dir_base = extraction_temp_base();

    let temp_dir = temp_dir_base.join(format!("omnibus_extraction_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&temp_dir).context("Failed to create temp directory")?;

    // 2. Extract the archive — the real container format (magic bytes), not the extension,
    // picks the decoder for the RAR-family extensions and for a zip name on a RAR or 7z.
    let extracted = if (ext == "cbz" || ext == "zip") && disguised.is_none() {
        extract_zip(source_path, &temp_dir).map(|_| NativeExtraction { expected_pages: None, unrar_exit_detail: None })
    } else {
        extract_archive_native(source_path, &temp_dir)
    };
    let extraction = match extracted {
        Ok(x) => x,
        Err(e) => {
            let _ = fs::remove_dir_all(&temp_dir);
            return Err(e);
        }
    };

    // 3. Find all valid images inside the extracted folder and validate against the unrar listing.
    let mut images = find_images(&temp_dir)?;
    if let Err(e) = validate_extraction(&extraction, images.len()) {
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(e);
    }
    if images.is_empty() {
        fs::remove_dir_all(&temp_dir)?;
        anyhow::bail!("Archive contained no valid images after extraction.");
    }
    let damage = extraction.unrar_exit_detail.as_deref();
    let kept_in_place = if in_place {
        match keep_before_in_place_rebuild(source_path, damage) {
            Ok(kept) => kept,
            Err(e) => {
                let _ = fs::remove_dir_all(&temp_dir);
                return Err(e);
            }
        }
    } else {
        None
    };
    // Natural sort (numeric-aware, case-insensitive) so page2 < page10 — parity with Node's localeCompare(numeric).
    images.sort_by(|a, b| natural_cmp(&a.to_string_lossy(), &b.to_string_lossy()));
    log::debug!("[Converter Debug] Found {} images in {:?}", images.len(), source_path.file_name().unwrap_or_default());

    // 4. Build the new archive beside the output under its own temp name, then rename it into place:
    // a crash never leaves a half-written .cbz, and any failure from here on removes the temp file
    // and the extraction folder instead of leaving them behind.
    let temp_output_path = temp_sibling(&output_path, "convert");
    let built = (|| -> Result<()> {
        let file = File::create(&temp_output_path)?;
        let mut zip = ZipWriter::new(file);
        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored); // WebP/JPEGs are already compressed

        // 5. PARALLEL IMAGE PROCESSING 🚀
        let mut processed_pages: Vec<Result<ProcessedPage>> = images
            .into_par_iter()
            .enumerate()
            .map(|(index, img_path)| {
                let page_num = format!("page_{:04}", index + 1);
                let img_ext = img_path.extension().unwrap_or_default().to_string_lossy().to_lowercase();

                if convert_to_webp && img_ext != "webp" && img_ext != "gif" {
                    match image::open(&img_path) {
                        Ok(img) => {
                            log::debug!("[Converter Debug] Encoding page {} to WebP at {}%...", index + 1, webp_quality);
                            let webp_data = encode_to_webp(&img, webp_quality)?;
                            Ok(ProcessedPage {
                                filename: format!("{}.webp", page_num),
                                data: webp_data,
                            })
                        }
                        Err(e) => {
                            log::warn!("[Converter] WebP decode failed for {:?}: {:?}; storing raw.", img_path.file_name().unwrap_or_default(), e);
                            read_raw_file(&img_path, format!("{}.{}", page_num, img_ext))
                        }
                    }
                } else {
                    read_raw_file(&img_path, format!("{}.{}", page_num, img_ext))
                }
            })
            .collect();

        // 6. Write processed pages to the new CBZ archive sequentially
        for page_result in processed_pages.drain(..) {
            let page = page_result?;
            zip.start_file(page.filename, options)?;
            zip.write_all(&page.data)?;
        }

        // 7. Preserve ComicInfo.xml if it exists
        let comic_info_path = temp_dir.join("ComicInfo.xml");
        if comic_info_path.exists() {
            zip.start_file("ComicInfo.xml", options)?;
            let mut f = File::open(comic_info_path)?;
            let mut buffer = Vec::new();
            f.read_to_end(&mut buffer)?;
            zip.write_all(&buffer)?;
        }

        zip.finish()?;

        // 8. Move the temp zip to the final destination (a .cbz may have arrived meanwhile)
        refuse_existing_cbz(source_path, &output_path)?;
        place_converted(&temp_output_path, &output_path, opened)
    })();
    if let Err(e) = built {
        let _ = fs::remove_file(&temp_output_path);
        let _ = fs::remove_dir_all(&temp_dir);
        if let Some(kept) = &kept_in_place {
            let _ = fs::remove_file(kept);
        }
        return Err(e);
    }
    if let Some(kept) = &kept_in_place {
        warn_kept(source_path, kept, damage.unwrap_or_default());
    }
    if !in_place && source_path.exists() {
        // The original CBR goes once the CBZ is made - kept aside instead when unrar reported damage.
        retire_original(source_path, damage)?;
    }
    fs::remove_dir_all(&temp_dir)?;

    log::info!("Successfully processed and saved to {:?}", output_path);
    Ok(output_path)
}

fn encode_to_webp(img: &DynamicImage, quality: f32) -> Result<Vec<u8>> {
    // Preserve the alpha channel for transparent images (covers/logos) instead of dropping it.
    if img.color().has_alpha() {
        let rgba = img.to_rgba8();
        let (w, h) = rgba.dimensions();
        let webp_memory = Encoder::from_rgba(rgba.as_raw(), w, h).encode(quality);
        Ok(webp_memory.to_vec())
    } else {
        let rgb = img.to_rgb8();
        let (w, h) = rgb.dimensions();
        let webp_memory = Encoder::from_rgb(rgb.as_raw(), w, h).encode(quality);
        Ok(webp_memory.to_vec())
    }
}

fn read_raw_file(path: &Path, filename: String) -> Result<ProcessedPage> {
    let mut f = File::open(path)?;
    let mut data = Vec::new();
    f.read_to_end(&mut data)?;
    Ok(ProcessedPage { filename, data })
}

/// The pages under `dir`, in no particular order. A link is never followed or taken as a page
/// (#282 E): an archive can carry one, to anywhere.
fn find_images(dir: &Path) -> Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    if !dir.is_dir() {
        return Ok(files);
    }
    for entry in crate::walk::within(dir, not_mac_junk) {
        let entry = entry?;
        if !entry.file_type().is_file() {
            continue;
        }
        if let Some(ext) = Path::new(&entry.file_name).extension().and_then(|e| e.to_str()) {
            if matches!(ext.to_lowercase().as_str(), "jpg" | "jpeg" | "png" | "webp" | "gif" | "bmp") {
                files.push(entry.path());
            }
        }
    }
    Ok(files)
}

/// False for macOS resource-fork junk, which would otherwise become garbage pages.
fn not_mac_junk(name: &std::ffi::OsStr) -> bool {
    let lower = name.to_string_lossy().to_lowercase();
    lower != "__macosx" && !lower.starts_with("._")
}

fn extract_zip(source: &Path, dest: &Path) -> Result<()> {
    let file = File::open(source)?;
    let mut archive = zip::ZipArchive::new(file)?;

    for i in 0..archive.len() {
        let mut file = archive.by_index(i)?;
        
        let outpath = match file.enclosed_name() {
            Some(path) => dest.join(path),
            None => continue,
        };

        if file.name()?.ends_with('/') {
            fs::create_dir_all(&outpath)?;
        } else {
            if let Some(p) = outpath.parent() {
                if !p.exists() {
                    fs::create_dir_all(p)?;
                }
            }
            let mut outfile = File::create(&outpath)?;
            std::io::copy(&mut file, &mut outfile)?;
        }
    }
    Ok(())
}

// ============================================================================
// Cover extraction — pull the first page out of an archive into <folder>/cover.<ext>
// so unmatched / un-synced series still get a real cover. Reuses natural_cmp +
// is_image_name + the native RAR/7z extractor; no new archive machinery.
// ============================================================================

/// Picks the first natural-sorted image entry from a newline-separated archive listing (e.g. the
/// output of `unrar lb`). Skips macOS junk and AppleDouble (._*) sidecars, mirroring first_image_from_zip.
/// Returns None when the listing holds no image page.
fn first_image_in_listing(listing: &str) -> Option<String> {
    let mut images: Vec<&str> = listing
        .lines()
        .map(str::trim)
        .filter(|l| {
            if l.is_empty() { return false; }
            if l.to_lowercase().contains("__macosx") { return false; }
            let base = l.rsplit(['/', '\\']).next().unwrap_or(l);
            if base.starts_with("._") { return false; }
            is_image_name(l)
        })
        .collect();
    images.sort_by(|a, b| natural_cmp(a, b));
    images.first().map(|s| s.to_string())
}

/// Targeted first-page extraction for RAR-family archives: list the entries, pick the first image, and
/// extract ONLY that one file — instead of unpacking the whole (often hundreds-of-MB) archive just to
/// read the cover. `dest_dir` must already exist. Returns Ok(None) when the archive genuinely has no
/// image page. Returns Err to tell the caller to fall back to a full extraction: unrar is unavailable
/// or the file isn't a RAR (e.g. a real 7z that needs unar), or a name whose wildcard metacharacters
/// (`*`/`?`) made unrar match nothing — verified by checking what actually landed.
fn first_image_from_rar(archive_path: &Path, dest_dir: &Path) -> Result<Option<(Vec<u8>, String)>> {
    // `lb` lists bare entry paths; stdout is taken even on a non-zero exit (parity with the salvage in
    // extract_archive_native). An empty listing means "not a unrar-readable RAR" → signal fallback.
    let listing = Command::new("unrar")
        .args(["lb", "-p-"])
        .arg(archive_path)
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("unrar listing unavailable"))?;

    let target = match first_image_in_listing(&listing) {
        Some(t) => t,
        None => return Ok(None), // no image pages — a full extraction wouldn't find any either
    };

    // Extract just that entry, flattened into dest_dir. `--` ends switch parsing so a name beginning
    // with '-' isn't read as a flag. The exit code isn't trusted — success is judged by what landed.
    let _ = Command::new("unrar")
        .args(["e", "-y", "-o+", "-p-", "-idq", "--"])
        .arg(archive_path)
        .arg(&target)
        .arg(format!("{}{}", dest_dir.display(), std::path::MAIN_SEPARATOR))
        .output();

    let mut extracted = find_images(dest_dir)?;
    if extracted.is_empty() {
        anyhow::bail!("targeted unrar extraction produced no image for {:?}", target);
    }
    extracted.sort_by(|a, b| natural_cmp(&a.to_string_lossy(), &b.to_string_lossy()));
    let p = &extracted[0];
    let bytes = fs::read(p)?;
    let e = p.extension().unwrap_or_default().to_string_lossy().to_lowercase();
    Ok(Some((bytes, e)))
}

/// First natural-sorted image page of an archive, as (bytes, lowercase-ext). Handles native zip
/// (.cbz/.zip and zip-in-disguise) directly and shells the RAR/7z extractor for .cbr/.cb7.
/// Ok(None) when the archive holds no readable image page.
pub fn extract_first_image(archive_path: &Path) -> Result<Option<(Vec<u8>, String)>> {
    let ext = archive_path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
    let sig = read_file_signature(archive_path);

    if ext == "cbz" || ext == "zip" || is_zip_signature(&sig) {
        return first_image_from_zip(archive_path);
    }

    if ext == "cbr" || ext == "rar" || ext == "cb7" {
        let temp_dir = extraction_temp_base().join(format!("omnibus_cover_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&temp_dir)?;
        let result = (|| -> Result<Option<(Vec<u8>, String)>> {
            // Fast path: extract ONLY the first page into its own subdir.
            let first_dir = temp_dir.join("first");
            fs::create_dir_all(&first_dir)?;
            match first_image_from_rar(archive_path, &first_dir) {
                Ok(found) => return Ok(found),
                Err(e) => log::debug!(
                    "[Cover] Targeted first-page extraction unavailable for {:?} ({}); extracting fully.",
                    archive_path.file_name().unwrap_or_default(), e
                ),
            }
            // Fallback: full native extraction (covers 7z/unar and odd RAR quirks), then the first image.
            let full_dir = temp_dir.join("full");
            fs::create_dir_all(&full_dir)?;
            extract_archive_native(archive_path, &full_dir)?;
            let mut images = find_images(&full_dir)?;
            images.sort_by(|a, b| natural_cmp(&a.to_string_lossy(), &b.to_string_lossy()));
            match images.first() {
                Some(p) => {
                    let bytes = fs::read(p)?;
                    let e = p.extension().unwrap_or_default().to_string_lossy().to_lowercase();
                    Ok(Some((bytes, e)))
                }
                None => Ok(None),
            }
        })();
        let _ = fs::remove_dir_all(&temp_dir);
        return result;
    }

    Ok(None)
}

/// First image entry (natural-sorted, skipping macOS junk) read out of a zip-based archive.
fn first_image_from_zip(archive_path: &Path) -> Result<Option<(Vec<u8>, String)>> {
    let file = File::open(archive_path)?;
    let mut archive = zip::ZipArchive::new(file)?;

    let mut names: Vec<String> = Vec::new();
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            if entry.is_dir() { continue; }
            let Ok(name) = entry.name().map(String::from) else { continue };
            if name.to_lowercase().contains("__macosx") { continue; }
            let base = name.rsplit('/').next().unwrap_or(&name);
            if base.starts_with("._") { continue; }
            if is_image_name(&name) { names.push(name); }
        }
    }
    names.sort_by(|a, b| natural_cmp(a, b));

    match names.first() {
        Some(first) => {
            let mut entry = archive.by_name(first)?;
            let mut buf = Vec::new();
            entry.read_to_end(&mut buf)?;
            let e = Path::new(first).extension().unwrap_or_default().to_string_lossy().to_lowercase();
            Ok(Some((buf, e)))
        }
        None => Ok(None),
    }
}

/// Resolve a reader page name to the actual zip entry, mirroring the Node reader route's fallbacks:
/// exact match → backslash-normalized → basename match (case-sensitive, like adm-zip).
fn resolve_zip_entry<R: Read + Seek>(archive: &mut zip::ZipArchive<R>, entry_name: &str) -> Option<String> {
    if archive.by_name(entry_name).is_ok() {
        return Some(entry_name.to_string());
    }
    let fwd = entry_name.replace('\\', "/");
    if fwd != entry_name && archive.by_name(&fwd).is_ok() {
        return Some(fwd);
    }
    let target_base = entry_name.rsplit(['/', '\\']).next().unwrap_or(entry_name);
    for i in 0..archive.len() {
        if let Ok(e) = archive.by_index(i) {
            let Ok(n) = e.name().map(String::from) else { continue };
            let base = n.rsplit(['/', '\\']).next().unwrap_or(&n);
            if base == target_base {
                return Some(n);
            }
        }
    }
    None
}

/// Extract a single named page from a zip/cbz, resize it to fit `max_width` (never enlarging), and
/// re-encode as WebP at `quality`. Returns None when the entry isn't found. This is the reader
/// page-serving offload: it keeps the whole-archive buffer + image work off the Node event loop. These
/// are display images, so it trades byte-for-byte parity with the Node sharp pipeline for that — the
/// Node route keeps a local sharp fallback (and still owns the auto-crop path, which has no clean
/// image-crate equivalent).
pub fn extract_page_webp(archive_path: &Path, entry_name: &str, max_width: u32, quality: f32) -> Result<Option<Vec<u8>>> {
    match read_page_bytes(archive_path, entry_name)? {
        Some((_, bytes)) => Ok(Some(webp_from_image_bytes(&bytes, max_width, quality)?)),
        None => Ok(None),
    }
}

/// One page's own bytes and its real entry name, from any archive the reader opens. None when there's no
/// such page. The page image and the guided view's panels (panels.rs) both start here, so they always
/// describe the same picture.
pub(crate) fn read_page_bytes(archive_path: &Path, entry_name: &str) -> Result<Option<(String, Vec<u8>)>> {
    // Native RAR reading (no conversion needed): resolve the entry against the unrar listing and
    // stream just that page's bytes. The signature (not the extension) decides, same as the zip path.
    let sig = read_file_signature(archive_path);
    if is_rar_signature(&sig) {
        let Some(name) = resolve_listed_entry(&rar_image_entries(archive_path)?, entry_name) else { return Ok(None) };
        let bytes = rar_entry_bytes(archive_path, &name)?;
        return Ok(Some((name, bytes)));
    }
    // Native 7z reading: resolve against the metadata listing, then decompress just that entry.
    if is_7z_signature(&sig) {
        let Some(name) = resolve_listed_entry(&sevenz_image_entries(archive_path)?, entry_name) else { return Ok(None) };
        let bytes = sevenz_entry_bytes(archive_path, &name)?;
        return Ok(Some((name, bytes)));
    }
    let mut archive = zip::ZipArchive::new(File::open(archive_path)?)?;
    let Some(name) = resolve_zip_entry(&mut archive, entry_name) else { return Ok(None) };
    let mut bytes = Vec::new();
    archive.by_name(&name)?.read_to_end(&mut bytes)?;
    Ok(Some((name, bytes)))
}

/// A page's real entry name and a key for what's worked out about it. A zip or 7z lists each page's
/// checksum and size, so the key is the page's own: renaming, moving or repacking the file, or removing
/// other pages from it, leaves it valid, and a replaced page gets a new one. A RAR (and a page listed
/// without a checksum) is keyed by the file as it stands on disk instead - path, size, modified time - as
/// reading the page just to name it would cost more than the answer saves.
pub(crate) fn page_key(archive_path: &Path, entry_name: &str) -> Result<Option<(String, String)>> {
    let of_page = |crc: u32, size: u64| (crc != 0 && size > 0).then(|| format!("c{crc:08x}-{size}"));
    let sig = read_file_signature(archive_path);
    let (name, own) = if is_rar_signature(&sig) {
        let Some(name) = resolve_listed_entry(&rar_image_entries(archive_path)?, entry_name) else { return Ok(None) };
        (name, None)
    } else if is_7z_signature(&sig) {
        let archive = sevenz_rust2::Archive::open(archive_path)
            .map_err(|e| anyhow::anyhow!("7z listing unavailable for {:?}: {e}", archive_path.file_name().unwrap_or_default()))?;
        let Some(name) = resolve_listed_entry(&sevenz_image_entries(archive_path)?, entry_name) else { return Ok(None) };
        let own = archive.files.iter().find(|f| f.name() == name && f.has_crc).and_then(|f| of_page(f.crc as u32, f.size()));
        (name, own)
    } else {
        let mut archive = zip::ZipArchive::new(File::open(archive_path)?)?;
        let Some(name) = resolve_zip_entry(&mut archive, entry_name) else { return Ok(None) };
        let entry = archive.by_name(&name)?;
        let own = of_page(entry.crc32(), entry.size());
        drop(entry);
        (name, own)
    };
    if let Some(key) = own { return Ok(Some((name, key))); }

    use sha2::{Digest, Sha256};
    let meta = fs::metadata(archive_path)?;
    let modified = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
    let hash = Sha256::digest(format!("{}\n{}\n{}\n{}", archive_path.display(), meta.len(), modified, name).as_bytes());
    let hex: String = hash.iter().take(16).map(|b| format!("{b:02x}")).collect();
    Ok(Some((name, format!("f{hex}"))))
}

/// The zip's image pages in the OPDS manifest order: non-directory, no macOS junk, image extension,
/// natural-sorted by full entry name (parity with the Node OPDS page route's
/// `localeCompare(undefined, { numeric: true, sensitivity: 'base' })` sort — indexes must line up
/// with what the same book's earlier page requests resolved to).
fn sorted_image_entries<R: Read + Seek>(archive: &mut zip::ZipArchive<R>) -> Vec<String> {
    let mut pages: Vec<String> = Vec::new();
    for i in 0..archive.len() {
        if let Ok(e) = archive.by_index(i) {
            if e.is_dir() { continue; }
            let Ok(name) = e.name().map(String::from) else { continue };
            if name.to_lowercase().contains("__macosx") { continue; }
            if is_image_name(&name) { pages.push(name); }
        }
    }
    pages.sort_by(|a, b| natural_cmp(a, b));
    pages
}

/// Page count of a zip-family archive (cbz/zip/epub, including ZIPs in disguise — the signature,
/// not the extension, decides readability): image entries with the same filter as the OPDS/reader
/// paths. None when the file isn't a readable zip (a real RAR counts as None, not 0 — its count
/// becomes known after CBZ conversion). Feeds Issue.pageCount, which OPDS-PSE clients read as
/// pse:count — a 0 there renders as an unopenable "0 pages" book in reader apps.
pub fn count_zip_pages(path: &Path) -> Option<i32> {
    if !is_zip_signature(&read_file_signature(path)) {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    Some(sorted_image_entries(&mut archive).len() as i32)
}

/// Extract the Nth image page (0-based, natural-sorted) from a zip/cbz, resized + WebP-encoded like
/// [`extract_page_webp`]. This is the OPDS-PSE offload: PSE clients address pages by index, not entry
/// name. Returns None when the index is out of bounds (the Node route maps that to 404).
pub fn extract_page_index_webp(archive_path: &Path, index: usize, max_width: u32, quality: f32) -> Result<Option<Vec<u8>>> {
    // Native RAR reading: same natural-sort index addressing as the zip path, so pse:count and
    // page indexes line up whichever format the archive happens to be.
    let sig = read_file_signature(archive_path);
    if is_rar_signature(&sig) {
        let pages = rar_image_entries(archive_path)?;
        let name = match pages.get(index) {
            Some(n) => n.clone(),
            None => return Ok(None),
        };
        return Ok(Some(webp_from_image_bytes(&rar_entry_bytes(archive_path, &name)?, max_width, quality)?));
    }
    // Native 7z reading: same natural-sort index addressing across formats.
    if is_7z_signature(&sig) {
        let pages = sevenz_image_entries(archive_path)?;
        let name = match pages.get(index) {
            Some(n) => n.clone(),
            None => return Ok(None),
        };
        return Ok(Some(webp_from_image_bytes(&sevenz_entry_bytes(archive_path, &name)?, max_width, quality)?));
    }
    let file = File::open(archive_path)?;
    extract_page_index_webp_from_reader(file, index, max_width, quality)
}

fn extract_page_index_webp_from_reader<R: Read + Seek>(reader: R, index: usize, max_width: u32, quality: f32) -> Result<Option<Vec<u8>>> {
    let mut archive = zip::ZipArchive::new(reader)?;
    let pages = sorted_image_entries(&mut archive);
    let name = match pages.get(index) {
        Some(n) => n.clone(),
        None => return Ok(None),
    };
    extract_named_entry_webp(&mut archive, &name, max_width, quality)
}

/// Shared tail of the page-serving paths: read `name` out of the archive, resize to fit `max_width`
/// (never enlarging), encode as WebP.
fn extract_named_entry_webp<R: Read + Seek>(archive: &mut zip::ZipArchive<R>, name: &str, max_width: u32, quality: f32) -> Result<Option<Vec<u8>>> {
    let mut buf = Vec::new();
    archive.by_name(name)?.read_to_end(&mut buf)?;
    Ok(Some(webp_from_image_bytes(&buf, max_width, quality)?))
}

/// Display-image tail shared by every page-serving format: decode, fit to `max_width` (never
/// enlarging), WebP-encode.
fn webp_from_image_bytes(buf: &[u8], max_width: u32, quality: f32) -> Result<Vec<u8>> {
    let img = image::load_from_memory(buf)?;
    let (w, h) = (img.width(), img.height());
    let out = if w > max_width && w > 0 {
        let nh = (((h as u64) * (max_width as u64)) / (w as u64)).max(1) as u32;
        img.resize_exact(max_width, nh, image::imageops::FilterType::Lanczos3)
    } else {
        img
    };
    encode_to_webp(&out, quality)
}

// ============================================================================
// Native RAR page reading — the reader/OPDS paths were zip-only, so an unconverted
// .cbr was unreadable (and advertised pse:count=0 to OPDS clients). These helpers
// reuse the proven cover-route primitives: `unrar lb` to list, `unrar p` to stream
// one entry to stdout — no temp dir, no full extraction. CBZ conversion remains the
// recommended default (zip has real random access; solid RARs decompress serially),
// but a library that skips or hasn't reached conversion is now readable.
// ============================================================================

/// The RAR's image pages with the SAME filter + order as `sorted_image_entries` (skip __MACOSX,
/// image extensions, natural sort) so OPDS-PSE index addressing lines up across formats. Stdout is
/// salvaged even on a non-zero exit (vintage RAR 2.0 quirk — success is judged by content, not exit
/// code). Err when unrar is unavailable or the listing is empty ("not natively readable").
fn rar_image_entries(archive_path: &Path) -> Result<Vec<String>> {
    let listing = Command::new("unrar")
        .args(["lb", "-p-"])
        .arg(archive_path)
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("unrar listing unavailable for {:?}", archive_path.file_name().unwrap_or_default()))?;

    let mut pages: Vec<String> = listing
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.to_lowercase().contains("__macosx") && is_image_name(l))
        .map(str::to_string)
        .collect();
    pages.sort_by(|a, b| natural_cmp(a, b));
    Ok(pages)
}

/// Streams ONE entry's bytes out of a RAR via `unrar p` (print to stdout — the pattern proven by
/// the scanner's ComicInfo reader). `-inul` silences everything but the file bytes; `--` ends
/// switch parsing so an entry starting with '-' isn't read as a flag.
fn rar_entry_bytes(archive_path: &Path, entry: &str) -> Result<Vec<u8>> {
    let out = Command::new("unrar")
        .args(["p", "-inul", "-p-", "--"])
        .arg(archive_path)
        .arg(entry)
        .output()?;
    if out.stdout.is_empty() {
        anyhow::bail!("unrar produced no bytes for entry {:?} of {:?}", entry, archive_path.file_name().unwrap_or_default());
    }
    Ok(out.stdout)
}

/// Reader page-name resolution against a pre-listed archive (RAR or 7z), mirroring
/// `resolve_zip_entry`: exact match → slash-normalized → basename.
fn resolve_listed_entry(pages: &[String], entry_name: &str) -> Option<String> {
    if pages.iter().any(|p| p == entry_name) {
        return Some(entry_name.to_string());
    }
    let fwd = entry_name.replace('\\', "/");
    if let Some(p) = pages.iter().find(|p| p.replace('\\', "/") == fwd) {
        return Some(p.clone());
    }
    let target_base = entry_name.rsplit(['/', '\\']).next().unwrap_or(entry_name);
    pages.iter().find(|p| p.rsplit(['/', '\\']).next().unwrap_or(p) == target_base).cloned()
}

// ============================================================================
// Native 7z (.cb7) page reading — the reader/OPDS paths handled zip and RAR, so an
// unconverted .cb7 was unreadable and advertised pse:count=0. Unlike RAR (proprietary,
// shelled out to unrar), 7z has a pure-Rust decoder (sevenz-rust2) — so this is in-process,
// needs no runtime binary, and its tests run everywhere. CBZ conversion is still the
// recommended default (zip has real random access; 7z blocks decode serially), but a library
// that skips or hasn't reached conversion is now readable.
// ============================================================================

/// The 7z's image pages with the SAME filter + order as `sorted_image_entries` (skip __MACOSX,
/// image extensions, natural sort) so OPDS-PSE index addressing lines up across formats. Listing
/// reads only the archive's metadata header — no block is decompressed. Err when the file can't be
/// opened as 7z ("not natively readable").
fn sevenz_image_entries(archive_path: &Path) -> Result<Vec<String>> {
    let archive = sevenz_rust2::Archive::open(archive_path)
        .map_err(|e| anyhow::anyhow!("7z listing unavailable for {:?}: {e}", archive_path.file_name().unwrap_or_default()))?;
    let mut pages: Vec<String> = archive
        .files
        .iter()
        .filter(|f| !f.is_directory() && f.has_stream())
        .map(|f| f.name().to_string())
        .filter(|n| !n.to_lowercase().contains("__macosx") && is_image_name(n))
        .collect();
    pages.sort_by(|a, b| natural_cmp(a, b));
    Ok(pages)
}

/// Decompresses ONE entry's bytes out of a 7z by name (parity with `rar_entry_bytes`). `read_file`
/// decodes only the block that entry lives in — for a solid archive that means decoding up to it,
/// inherent to 7z. Empty password: encrypted .cb7 is an unsupported edge and fails gracefully here.
fn sevenz_entry_bytes(archive_path: &Path, entry: &str) -> Result<Vec<u8>> {
    let mut reader = sevenz_rust2::ArchiveReader::open(archive_path, sevenz_rust2::Password::empty())
        .map_err(|e| anyhow::anyhow!("could not open 7z {:?}: {e}", archive_path.file_name().unwrap_or_default()))?;
    let bytes = reader.read_file(entry)
        .map_err(|e| anyhow::anyhow!("7z produced no bytes for entry {:?} of {:?}: {e}", entry, archive_path.file_name().unwrap_or_default()))?;
    if bytes.is_empty() {
        anyhow::bail!("7z entry {:?} of {:?} was empty", entry, archive_path.file_name().unwrap_or_default());
    }
    Ok(bytes)
}

/// Reads a single entry by BASENAME (case-insensitive) out of a 7z — the scanner's ComicInfo reader
/// needs a non-image entry the image-only listing skips. Keeps all sevenz-rust2 use in this file.
/// None when the archive can't be opened, has no matching entry, or the entry is empty.
pub(crate) fn sevenz_read_by_basename(path: &Path, basename: &str) -> Option<Vec<u8>> {
    let archive = sevenz_rust2::Archive::open(path).ok()?;
    let name = archive
        .files
        .iter()
        .filter(|f| !f.is_directory())
        .map(|f| f.name().to_string())
        .find(|n| n.rsplit(['/', '\\']).next().unwrap_or("").eq_ignore_ascii_case(basename))?;
    let mut reader = sevenz_rust2::ArchiveReader::open(path, sevenz_rust2::Password::empty()).ok()?;
    reader.read_file(&name).ok().filter(|b| !b.is_empty())
}

/// Page count of ANY natively readable archive: zip-family directly, RAR-family via the unrar
/// listing. None when the file is neither (e.g. a real 7z — its count becomes known after CBZ
/// conversion). Same OPDS-PSE significance as [`count_zip_pages`].
pub fn count_archive_pages(path: &Path) -> Option<i32> {
    if let Some(n) = count_zip_pages(path) {
        return Some(n);
    }
    let sig = read_file_signature(path);
    if is_rar_signature(&sig) {
        return rar_image_entries(path).ok().map(|p| p.len() as i32);
    }
    if is_7z_signature(&sig) {
        return sevenz_image_entries(path).ok().map(|p| p.len() as i32);
    }
    None
}

/// Image entry names of any natively readable archive in reader/OPDS order — the web reader's
/// page list (Node has no RAR reader, so it asks the engine for non-zip archives).
pub fn list_image_entries(path: &Path) -> Result<Vec<String>> {
    let sig = read_file_signature(path);
    if is_zip_signature(&sig) {
        let file = File::open(path)?;
        let mut archive = zip::ZipArchive::new(file)?;
        return Ok(sorted_image_entries(&mut archive));
    }
    if is_rar_signature(&sig) {
        return rar_image_entries(path);
    }
    if is_7z_signature(&sig) {
        return sevenz_image_entries(path);
    }
    anyhow::bail!("unsupported archive format for page listing: {:?}", path.file_name().unwrap_or_default())
}

/// ComicInfo.xml adjustments for a page-removal rewrite (issue #189): the `<Pages>` block indexes
/// pages by position and is stale the moment pages shift, so it is dropped wholesale; a numeric
/// `<PageCount>` is rewritten to the new count. Plain string surgery on purpose — ComicInfo files
/// are machine-written, and a quick-xml round-trip would reformat the rest of a foreign file.
/// Anything unrecognized passes through untouched (the next metadata embed rewrites it fully).
pub(crate) fn strip_comic_info_pages(xml: &str, new_page_count: usize) -> String {
    let mut out = xml.to_string();

    // Drop `<Pages ...>...</Pages>` or a self-closing `<Pages/>` (first occurrence).
    if let Some(start) = out.find("<Pages") {
        let close_tag = "</Pages>";
        if let Some(close_rel) = out[start..].find(close_tag) {
            out.replace_range(start..start + close_rel + close_tag.len(), "");
        } else if let Some(self_close_rel) = out[start..].find("/>") {
            out.replace_range(start..start + self_close_rel + 2, "");
        }
    }

    // Rewrite `<PageCount>N</PageCount>` in place when present (never inserted when absent).
    if let (Some(open), Some(close)) = (out.find("<PageCount>"), out.find("</PageCount>")) {
        let val_start = open + "<PageCount>".len();
        if close >= val_start && out[val_start..close].trim().chars().all(|c| c.is_ascii_digit()) {
            out.replace_range(val_start..close, &new_page_count.to_string());
        }
    }

    out
}

/// Rewrites a CBZ in place without the named page entries (issue #189, Phase 1: zip-only — RAR/7z
/// cannot be written back and go through conversion instead). Safety posture for a destructive op
/// on a user's library file:
/// * removals are keyed by exact ENTRY NAME (the reader's page list), never by index — a stale
///   list from a since-changed archive aborts instead of deleting the wrong page;
/// * at least one image page must remain (removing every page = deleting the comic — refused);
/// * the new zip is written to a temp file IN THE SAME DIRECTORY, re-opened and its page count
///   verified, and only then atomically renamed over the original — the archive on disk is always
///   either the old file or the fully-verified new one;
/// * untouched entries are raw-copied (no recompression); ComicInfo.xml gets its stale `<Pages>`
///   block dropped and `<PageCount>` corrected.
///
/// Returns the new image-page count.
pub fn remove_pages_from_cbz(path: &Path, entry_names: &[String]) -> Result<usize> {
    if entry_names.is_empty() {
        anyhow::bail!("No pages given to remove.");
    }
    let sig = read_file_signature(path);
    if !is_zip_signature(&sig) {
        anyhow::bail!("Only CBZ archives can be rewritten in place. Convert this file to CBZ first.");
    }
    if is_epub(path) {
        anyhow::bail!("{}", EPUB_EDIT_REFUSED);
    }

    let file = File::open(path).with_context(|| format!("Failed to open archive: {:?}", path))?;
    let opened = FileStamp::of(&file.metadata().context("Failed to read the archive's size and date")?);
    let mut archive = zip::ZipArchive::new(file).context("Failed to read archive")?;

    // Verify every requested name against the archive's CURRENT page list — a mismatch means the
    // caller marked pages against an outdated listing (file changed since), which must abort.
    let images = sorted_image_entries(&mut archive);
    let image_set: std::collections::HashSet<&str> = images.iter().map(|s| s.as_str()).collect();
    let missing: Vec<&String> = entry_names.iter().filter(|n| !image_set.contains(n.as_str())).collect();
    if !missing.is_empty() {
        anyhow::bail!(
            "{} of the selected pages no longer exist in this archive (it changed since the pages were listed). Re-open the page view and try again.",
            missing.len()
        );
    }
    let remove_set: std::collections::HashSet<&str> = entry_names.iter().map(|s| s.as_str()).collect();
    let expected_remaining = images.len() - remove_set.len();
    if expected_remaining < 1 {
        anyhow::bail!("Refusing to remove every page — at least one page must remain. Delete the issue instead if that's the intent.");
    }

    // Write the surviving entries to a sibling temp file (same directory ⇒ same filesystem ⇒ the
    // final rename is atomic). Cleaned up on every failure path below.
    let tmp_path = temp_sibling(path, "pages");
    let result = (|| -> Result<()> {
        let tmp_file = File::create(&tmp_path).context("Failed to create temp archive")?;
        let mut writer = ZipWriter::new(tmp_file);
        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

        for i in 0..archive.len() {
            let name = archive.by_index_raw(i)?.name()?.to_string();
            if remove_set.contains(name.as_str()) {
                continue;
            }
            let base = name.rsplit('/').next().unwrap_or(&name).to_ascii_lowercase();
            if base == "comicinfo.xml" {
                // Decompress + adjust + re-store: the page table inside must not survive the shift.
                let mut entry = archive.by_index(i)?;
                let mut xml = String::new();
                use std::io::Read;
                entry.read_to_string(&mut xml).context("Failed to read ComicInfo.xml")?;
                drop(entry);
                let adjusted = strip_comic_info_pages(&xml, expected_remaining);
                writer.start_file(name, options)?;
                use std::io::Write;
                writer.write_all(adjusted.as_bytes())?;
            } else {
                let entry = archive.by_index_raw(i)?;
                writer.raw_copy_file(entry)?;
            }
        }
        writer.finish()?;

        // Trust nothing until the rewritten archive proves itself: it must open and hold exactly
        // the expected number of image pages.
        let check_file = File::open(&tmp_path).context("Failed to re-open rewritten archive")?;
        let mut check = zip::ZipArchive::new(check_file).context("Rewritten archive is unreadable")?;
        let new_count = sorted_image_entries(&mut check).len();
        if new_count != expected_remaining {
            anyhow::bail!(
                "Rewritten archive verification failed (expected {} pages, found {}) — original left untouched.",
                expected_remaining, new_count
            );
        }
        Ok(())
    })();

    if let Err(e) = result {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }

    match replace_if_unchanged(&tmp_path, path, opened) {
        Ok(true) => Ok(expected_remaining),
        Ok(false) => anyhow::bail!("The file was moved or changed while its pages were being removed, so nothing was changed. Open it again and retry."),
        Err(e) => anyhow::bail!("Failed to swap the rewritten archive into place: {}", e),
    }
}

/// Entry name for an embedded cover (issue #189 follow-up): must sort strictly BEFORE the
/// archive's current first image entry under natural_cmp — the reader's page ordering — so the
/// cover is page 0 for Omnibus and for name-sorting external readers alike. "000_cover" by
/// convention; when the archive already opens with something that sorts at or below it, '!'
/// prefixes escape lower ('!' sorts before digits and letters). Proven by construction: the
/// candidate is only returned once natural_cmp says Less (capped — a first entry behind 8 '!'
/// marks is not a real library file).
pub(crate) fn cover_entry_name(first_existing: Option<&str>, ext: &str) -> String {
    let mut candidate = format!("000_cover.{}", ext);
    let Some(first) = first_existing else { return candidate };
    for _ in 0..8 {
        if natural_cmp(&candidate, first) == std::cmp::Ordering::Less {
            return candidate;
        }
        candidate = format!("!{}", candidate);
    }
    candidate
}

/// Embeds an uploaded issue cover as the FIRST page of a CBZ (issue #189 follow-up: an uploaded
/// cover should travel with the file — OPDS, Komga/Kavita on the same storage, and plain
/// unzipping all see it). Insert-only by design: existing pages are never touched or replaced
/// (the Page Manager removes a superseded cover). Same safety posture as remove_pages_from_cbz:
/// temp file in the same directory, verified — page count AND the cover landing at index 0 —
/// then atomically renamed over the original.
///
/// Returns `(entry_name, new_image_page_count)`.
pub fn insert_cover_into_cbz(path: &Path, image: &[u8], ext: &str) -> Result<(String, usize)> {
    if image.is_empty() {
        anyhow::bail!("No image bytes given to embed.");
    }
    let sig = read_file_signature(path);
    if !is_zip_signature(&sig) {
        anyhow::bail!("Only CBZ archives can be rewritten in place. Convert this file to CBZ first.");
    }
    if is_epub(path) {
        anyhow::bail!("{}", EPUB_EDIT_REFUSED);
    }

    let file = File::open(path).with_context(|| format!("Failed to open archive: {:?}", path))?;
    let opened = FileStamp::of(&file.metadata().context("Failed to read the archive's size and date")?);
    let mut archive = zip::ZipArchive::new(file).context("Failed to read archive")?;
    let images = sorted_image_entries(&mut archive);
    let entry_name = cover_entry_name(images.first().map(|s| s.as_str()), ext);
    if archive.by_name(&entry_name).is_ok() {
        anyhow::bail!("The archive already contains an entry named {} — was this cover already embedded?", entry_name);
    }
    let expected_count = images.len() + 1;

    let tmp_path = temp_sibling(path, "cover");
    let result = (|| -> Result<()> {
        let tmp_file = File::create(&tmp_path).context("Failed to create temp archive")?;
        let mut writer = ZipWriter::new(tmp_file);
        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

        use std::io::Write;
        writer.start_file(entry_name.clone(), options)?;
        writer.write_all(image)?;

        for i in 0..archive.len() {
            let name = archive.by_index_raw(i)?.name()?.to_string();
            let base = name.rsplit('/').next().unwrap_or(&name).to_ascii_lowercase();
            if base == "comicinfo.xml" {
                // Decompress + adjust + re-store: the page table inside indexes by position and
                // is stale the moment the cover shifts every page up by one.
                let mut entry = archive.by_index(i)?;
                let mut xml = String::new();
                use std::io::Read;
                entry.read_to_string(&mut xml).context("Failed to read ComicInfo.xml")?;
                drop(entry);
                let adjusted = strip_comic_info_pages(&xml, expected_count);
                writer.start_file(name, options)?;
                writer.write_all(adjusted.as_bytes())?;
            } else {
                let entry = archive.by_index_raw(i)?;
                writer.raw_copy_file(entry)?;
            }
        }
        writer.finish()?;

        // Trust nothing until the rewritten archive proves itself: right count, cover at page 0.
        let check_file = File::open(&tmp_path).context("Failed to re-open rewritten archive")?;
        let mut check = zip::ZipArchive::new(check_file).context("Rewritten archive is unreadable")?;
        let check_images = sorted_image_entries(&mut check);
        if check_images.len() != expected_count {
            anyhow::bail!(
                "Rewritten archive verification failed (expected {} pages, found {}) — original left untouched.",
                expected_count, check_images.len()
            );
        }
        if check_images.first().map(|s| s.as_str()) != Some(entry_name.as_str()) {
            anyhow::bail!("Rewritten archive verification failed (embedded cover did not land at page 0) — original left untouched.");
        }
        Ok(())
    })();

    if let Err(e) = result {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }

    match replace_if_unchanged(&tmp_path, path, opened) {
        Ok(true) => Ok((entry_name, expected_count)),
        Ok(false) => anyhow::bail!("The file was moved or changed while the cover was being added, so nothing was changed. Try again."),
        Err(e) => anyhow::bail!("Failed to swap the rewritten archive into place: {}", e),
    }
}

/// Cover insertion for ANY natively readable archive. CBZ (including zip-in-disguise) rewrites
/// in place; RAR/7z cannot be written back, so insertion repacks everything into a sibling
/// `.cbz` with the cover first and retires the original — the same posture as
/// remove_pages_from_archive, composed from the same repack helpers (empty remove-set) plus the
/// in-place insert.
///
/// Returns `(final_path, entry_name, new_page_count)` — `final_path` differs from the input for
/// RAR/7z and the caller owns updating any stored file path.
pub fn insert_cover_into_archive(path: &Path, image: &[u8], ext: &str) -> Result<(PathBuf, String, usize)> {
    let sig = read_file_signature(path);
    if is_zip_signature(&sig) {
        let (entry, count) = insert_cover_into_cbz(path, image, ext)?;
        return Ok((path.to_path_buf(), entry, count));
    }
    if !is_rar_signature(&sig) && !is_7z_signature(&sig) {
        anyhow::bail!("Unsupported archive format for cover insertion: {:?}", path.file_name().unwrap_or_default());
    }

    let existing = list_image_entries(path)?;
    let expected_existing = existing.len();

    // Never clobber an existing sibling .cbz (same rule as page removal).
    let final_path = path.with_extension("cbz");
    if final_path != path && final_path.exists() {
        anyhow::bail!(
            "A .cbz with this name already exists next to the original ({:?}) — resolve that first.",
            final_path.file_name().unwrap_or_default()
        );
    }
    let file_name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // A hidden ".tmp" name, not ".cbz": a scan picks files by extension and must never import the
    // half-built archive. Everything downstream judges the archive by signature, not extension.
    let tmp_path = temp_sibling(path, "cover");

    // 1. Repack the FULL archive (empty remove-set) into a temp CBZ, 2. insert the cover into
    // that temp in place, 3. verify, 4. move into place and retire the original.
    let empty: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let repack = if is_7z_signature(&sig) {
        repack_7z_without_pages(path, &empty, expected_existing, &tmp_path).map(|()| None)
    } else {
        repack_rar_without_pages(path, &empty, expected_existing, &tmp_path)
    };
    // What unrar reported when it didn't finish cleanly: the original is then kept (beta.028).
    let damage = match repack {
        Ok(damage) => damage,
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
    };
    let inserted = insert_cover_into_cbz(&tmp_path, image, ext);
    let (entry_name, new_count) = match inserted {
        Ok(v) => v,
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
    };

    let kept_in_place = if final_path == path {
        keep_before_in_place_rebuild(path, damage.as_deref()).inspect_err(|_| {
            let _ = fs::remove_file(&tmp_path);
        })?
    } else {
        None
    };
    fs::rename(&tmp_path, &final_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        if let Some(kept) = &kept_in_place {
            let _ = fs::remove_file(kept);
        }
        anyhow::anyhow!("Failed to move the rewritten archive into place: {}", e)
    })?;
    if let Some(kept) = &kept_in_place {
        warn_kept(path, kept, damage.as_deref().unwrap_or_default());
    }
    // The original RAR/7z is retired only after the verified CBZ is in place - kept aside instead
    // when unrar reported damage (a failed delete leaves both files — noisy but safe).
    if final_path != path {
        if let Err(e) = retire_original(path, damage.as_deref()) {
            log::warn!("[Converter] Embedded a cover into {:?} as {:?} but could not retire the original: {}", file_name, final_path.file_name().unwrap_or_default(), e);
        }
    }
    Ok((final_path, entry_name, new_count))
}

/// Page removal for ANY natively readable archive (issue #189 Phase 2). CBZ rewrites in place;
/// RAR/7z cannot be written back, so removal there IS a conversion: the surviving entries are
/// repacked into a sibling `.cbz` and the original file is retired. Same safety posture as the
/// CBZ path — name-verified marks, at-least-one-page floor, verify-then-swap, no failure path
/// that damages the original.
///
/// Returns `(final_path, new_page_count)` — `final_path` differs from the input for RAR/7z
/// (extension becomes .cbz) and the caller owns updating any stored file path.
pub fn remove_pages_from_archive(path: &Path, entry_names: &[String]) -> Result<(PathBuf, usize)> {
    if entry_names.is_empty() {
        anyhow::bail!("No pages given to remove.");
    }
    // Entry names come from the archive's own listing, but never trust them as paths: a
    // traversal-shaped name must not be able to touch anything outside the work area.
    if entry_names.iter().any(|n| n.split(['/', '\\']).any(|seg| seg == "..")) {
        anyhow::bail!("Refusing entry names containing traversal segments.");
    }

    let sig = read_file_signature(path);
    if is_zip_signature(&sig) {
        let n = remove_pages_from_cbz(path, entry_names)?;
        return Ok((path.to_path_buf(), n));
    }
    if !is_rar_signature(&sig) && !is_7z_signature(&sig) {
        anyhow::bail!("Unsupported archive format for page removal: {:?}", path.file_name().unwrap_or_default());
    }

    // Shared verification against the archive's CURRENT reader listing (stale marks abort).
    let images = list_image_entries(path)?;
    let image_set: std::collections::HashSet<&str> = images.iter().map(|s| s.as_str()).collect();
    let missing = entry_names.iter().filter(|n| !image_set.contains(n.as_str())).count();
    if missing > 0 {
        anyhow::bail!(
            "{} of the selected pages no longer exist in this archive (it changed since the pages were listed). Re-open the page view and try again.",
            missing
        );
    }
    let remove_set: std::collections::HashSet<&str> = entry_names.iter().map(|s| s.as_str()).collect();
    let expected_remaining = images.len() - remove_set.len();
    if expected_remaining < 1 {
        anyhow::bail!("Refusing to remove every page — at least one page must remain. Delete the issue instead if that's the intent.");
    }

    // The rewritten archive is a CBZ next to the original. Never clobber an existing sibling.
    let final_path = path.with_extension("cbz");
    if final_path != path && final_path.exists() {
        anyhow::bail!(
            "A .cbz with this name already exists next to the original ({:?}) — resolve that first.",
            final_path.file_name().unwrap_or_default()
        );
    }
    let file_name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // A hidden ".tmp" name, not ".cbz" (see insert_cover_into_archive).
    let tmp_path = temp_sibling(path, "pages");

    let result = if is_7z_signature(&sig) {
        repack_7z_without_pages(path, &remove_set, expected_remaining, &tmp_path).map(|()| None)
    } else {
        repack_rar_without_pages(path, &remove_set, expected_remaining, &tmp_path)
    };
    // What unrar reported when it didn't finish cleanly: the original is then kept (beta.028).
    let damage = match result {
        Ok(damage) => damage,
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
    };

    // Verify the repack before it becomes the real file.
    let verify = (|| -> Result<()> {
        let f = File::open(&tmp_path).context("Failed to re-open rewritten archive")?;
        let mut check = zip::ZipArchive::new(f).context("Rewritten archive is unreadable")?;
        let n = sorted_image_entries(&mut check).len();
        if n != expected_remaining {
            anyhow::bail!("Rewritten archive verification failed (expected {} pages, found {}) — original left untouched.", expected_remaining, n);
        }
        Ok(())
    })();
    if let Err(e) = verify {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }

    let kept_in_place = if final_path == path {
        keep_before_in_place_rebuild(path, damage.as_deref()).inspect_err(|_| {
            let _ = fs::remove_file(&tmp_path);
        })?
    } else {
        None
    };
    fs::rename(&tmp_path, &final_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        if let Some(kept) = &kept_in_place {
            let _ = fs::remove_file(kept);
        }
        anyhow::anyhow!("Failed to move the rewritten archive into place: {}", e)
    })?;
    if let Some(kept) = &kept_in_place {
        warn_kept(path, kept, damage.as_deref().unwrap_or_default());
    }
    // The original RAR/7z is retired only after the verified CBZ is in place - kept aside instead
    // when unrar reported damage. A failed delete leaves both files — noisy but safe (the duplicate
    // detector will flag it for cleanup).
    if final_path != path {
        if let Err(e) = retire_original(path, damage.as_deref()) {
            log::warn!("[Converter] Rewrote {:?} as {:?} but could not retire the original: {}", file_name, final_path.file_name().unwrap_or_default(), e);
        }
    }
    Ok((final_path, expected_remaining))
}

/// Real-container check for the sweep's candidate gate: extensions lie, signatures don't.
pub fn is_zip_archive(path: &Path) -> bool {
    is_zip_signature(&read_file_signature(path))
}

/// beta.062: the reason every tool that rewrites an archive in place gives for an EPUB. An EPUB is
/// a zip, so the CBZ writers would take it - and break it: the `mimetype` entry must stay first, and
/// the book's own page list (its OPF and page XHTML) still points at a removed image or misses an
/// inserted one.
pub const EPUB_EDIT_REFUSED: &str = "This file is an EPUB. Omnibus doesn't remove pages from an EPUB or insert a cover into one - it would break the book - so the file was left as it is.";

/// beta.062: a real EPUB - a zip holding `META-INF/container.xml`, or the EPUB `mimetype` entry -
/// told by its contents, not its name: an EPUB renamed .cbz still is one, and a .cbz holding only
/// pages and a ComicInfo.xml is not.
pub fn is_epub(path: &Path) -> bool {
    let Ok(file) = File::open(path) else { return false };
    let Ok(mut archive) = zip::ZipArchive::new(std::io::BufReader::new(file)) else { return false };
    if archive.by_name("META-INF/container.xml").is_ok() {
        return true;
    }
    let Ok(entry) = archive.by_name("mimetype") else { return false };
    let mut kind = String::new();
    entry.take(64).read_to_string(&mut kind).is_ok() && kind.trim() == "application/epub+zip"
}

/// beta.062: why the series page sweep skips a candidate file, or None to scan it: a RAR or 7z
/// can't be rewritten in place (convert it to CBZ first), and an EPUB isn't edited at all.
pub fn sweep_skip_reason(path: &Path) -> Option<&'static str> {
    if !is_zip_archive(path) {
        Some("not_cbz")
    } else if is_epub(path) {
        Some("epub")
    } else {
        None
    }
}

/// #276: what a file with a zip name (.cbz / .zip) really is when its first bytes say RAR or 7z -
/// "RAR" or "7z" - or None for a real zip, any other name, or a file that can't be read. The reader
/// already opens these by their signature; everything that writes into a .cbz needs to know first.
pub(crate) fn disguised_archive_kind(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_string_lossy().to_lowercase();
    if ext != "cbz" && ext != "zip" {
        return None;
    }
    let sig = read_file_signature(path);
    if is_7z_signature(&sig) {
        Some("7z")
    } else if is_rar_signature(&sig) {
        Some("RAR")
    } else {
        None
    }
}

/// SHA-256 hex + byte length of ONE entry from any natively readable archive (issue #189
/// Phase 3): the fingerprint of the page an admin wants found across the series.
pub fn hash_archive_entry(path: &Path, entry: &str) -> Result<(String, u64)> {
    use sha2::{Digest, Sha256};
    let sig = read_file_signature(path);
    let bytes: Vec<u8> = if is_zip_signature(&sig) {
        let file = File::open(path).with_context(|| format!("Failed to open archive: {:?}", path))?;
        let mut archive = zip::ZipArchive::new(file).context("Failed to read archive")?;
        let mut f = archive.by_name(entry).map_err(|_| anyhow::anyhow!("Entry {:?} not found in {:?}", entry, path.file_name().unwrap_or_default()))?;
        let mut buf = Vec::new();
        use std::io::Read;
        f.read_to_end(&mut buf)?;
        buf
    } else if is_rar_signature(&sig) {
        rar_entry_bytes(path, entry)?
    } else if is_7z_signature(&sig) {
        sevenz_entry_bytes(path, entry)?
    } else {
        anyhow::bail!("Unsupported archive format: {:?}", path.file_name().unwrap_or_default());
    };
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    Ok((format!("{:x}", hasher.finalize()), bytes.len() as u64))
}

/// Byte-identical page matches inside a CBZ (issue #189 Phase 3, the series sweep's per-file
/// step). The zip central directory carries every entry's UNCOMPRESSED size without touching
/// data, so only size-equal candidates are ever decompressed and hashed — for a typical chapter
/// that is 0–1 entries, which is what makes a 400-file sweep take seconds. Matching is by
/// content only (scan groups rename their credit pages); returned indices are positions in the
/// reader's page order (`sorted_image_entries` parity) so the UI can say "page 3".
pub fn find_matching_pages_in_cbz(path: &Path, target_hash: &str, target_size: u64) -> Result<Vec<(String, usize)>> {
    use sha2::{Digest, Sha256};
    let file = File::open(path).with_context(|| format!("Failed to open archive: {:?}", path))?;
    let mut archive = zip::ZipArchive::new(file).context("Failed to read archive")?;

    // The reader's exact listing (filter + natural order) is the index authority.
    let listed = sorted_image_entries(&mut archive);
    let index_of: std::collections::HashMap<&str, usize> =
        listed.iter().enumerate().map(|(i, n)| (n.as_str(), i)).collect();

    // Central-directory pass: sizes only, no decompression.
    let mut candidates: Vec<String> = Vec::new();
    for i in 0..archive.len() {
        let f = archive.by_index_raw(i)?;
        let name = f.name()?.to_string();
        if f.size() == target_size && index_of.contains_key(name.as_str()) {
            candidates.push(name);
        }
    }

    let mut matches: Vec<(String, usize)> = Vec::new();
    for name in candidates {
        let mut entry = archive.by_name(&name)?;
        let mut buf = Vec::with_capacity(target_size as usize);
        use std::io::Read;
        entry.read_to_end(&mut buf)?;
        drop(entry);
        let mut hasher = Sha256::new();
        hasher.update(&buf);
        if format!("{:x}", hasher.finalize()) == target_hash {
            let idx = *index_of.get(name.as_str()).unwrap_or(&0);
            matches.push((name, idx));
        }
    }
    matches.sort_by_key(|(_, i)| *i);
    Ok(matches)
}

/// 7z → CBZ repack minus the marked pages, streamed entry-by-entry with the pure-Rust decoder
/// (no CLI dependency, unlike conversion's unar path — this keeps removal testable everywhere).
fn repack_7z_without_pages(path: &Path, remove_set: &std::collections::HashSet<&str>, expected_remaining: usize, tmp_path: &Path) -> Result<()> {
    use std::io::Write;
    let archive = sevenz_rust2::Archive::open(path)
        .map_err(|e| anyhow::anyhow!("could not open 7z {:?}: {e}", path.file_name().unwrap_or_default()))?;
    let names: Vec<String> = archive
        .files
        .iter()
        .filter(|f| !f.is_directory() && f.has_stream())
        .map(|f| f.name().to_string())
        .collect();
    let mut reader = sevenz_rust2::ArchiveReader::open(path, sevenz_rust2::Password::empty())
        .map_err(|e| anyhow::anyhow!("could not read 7z {:?}: {e}", path.file_name().unwrap_or_default()))?;

    let tmp_file = File::create(tmp_path).context("Failed to create temp archive")?;
    let mut writer = ZipWriter::new(tmp_file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for name in names {
        if remove_set.contains(name.as_str()) {
            continue;
        }
        let bytes = reader.read_file(&name)
            .map_err(|e| anyhow::anyhow!("7z produced no bytes for entry {:?}: {e}", name))?;
        let zip_name = name.replace('\\', "/");
        let base = zip_name.rsplit('/').next().unwrap_or(&zip_name).to_ascii_lowercase();
        writer.start_file(zip_name.clone(), options)?;
        if base == "comicinfo.xml" {
            let xml = String::from_utf8_lossy(&bytes).to_string();
            writer.write_all(strip_comic_info_pages(&xml, expected_remaining).as_bytes())?;
        } else {
            writer.write_all(&bytes)?;
        }
    }
    writer.finish()?;
    Ok(())
}

/// RAR → CBZ repack minus the marked pages via one native extraction pass (unrar/unar — the same
/// decoders conversion trusts), then a rezip of everything that survived.
/// Ok carries what unrar reported when it didn't finish cleanly though every page came out
/// (beta.028: the caller then keeps the original).
fn repack_rar_without_pages(path: &Path, remove_set: &std::collections::HashSet<&str>, expected_remaining: usize, tmp_path: &Path) -> Result<Option<String>> {
    let temp_dir = extraction_temp_base().join(format!("omnibus_pages_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&temp_dir).context("Failed to create temp directory")?;

    let result = (|| -> Result<Option<String>> {
        let extraction = extract_archive_native(path, &temp_dir)?;
        validate_extraction(&extraction, find_images(&temp_dir)?.len())?;

        // Drop the marked pages from the extracted tree. A miss here means the extraction didn't
        // produce what the listing promised — abort rather than repack a wrong set.
        for name in remove_set {
            let victim = temp_dir.join(name);
            fs::remove_file(&victim)
                .with_context(|| format!("Marked page {:?} was not extracted — archive may be damaged", name))?;
        }

        // Adjust any ComicInfo.xml in place before the rezip.
        fix_comic_info_pages(&temp_dir, expected_remaining)?;

        let tmp_file = File::create(tmp_path).context("Failed to create temp archive")?;
        let mut writer = ZipWriter::new(tmp_file);
        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        zip_tree(&mut writer, &temp_dir, options)?;
        writer.finish()?;
        Ok(extraction.unrar_exit_detail)
    })();

    let _ = fs::remove_dir_all(&temp_dir);
    result
}

/// Adds the files of an extracted archive to `zip`, each named by its path inside `dir`. A link is
/// never followed or added (#282 E): an archive can carry one, to anywhere.
fn zip_tree<W: Write + Seek>(zip: &mut ZipWriter<W>, dir: &Path, options: SimpleFileOptions) -> Result<()> {
    for entry in crate::walk::serial(dir) {
        let entry = entry?;
        if entry.file_type().is_file() {
            let path = entry.path();
            let name = path.strip_prefix(dir)?.to_string_lossy().replace('\\', "/");
            zip.start_file(name, options)?;
            std::io::copy(&mut File::open(&path)?, zip)?;
        }
    }
    Ok(())
}

/// Rewrites each ComicInfo.xml of an extracted archive for the pages left (`strip_comic_info_pages`).
/// A link is never written through (#282 E): an archive can carry one, to anywhere.
fn fix_comic_info_pages(dir: &Path, remaining: usize) -> Result<()> {
    for entry in crate::walk::serial(dir) {
        let entry = entry?;
        if entry.file_type().is_file() && entry.file_name.to_string_lossy().eq_ignore_ascii_case("comicinfo.xml") {
            let path = entry.path();
            if let Ok(xml) = fs::read_to_string(&path) {
                let _ = fs::write(&path, strip_comic_info_pages(&xml, remaining));
            }
        }
    }
    Ok(())
}

/// Ensures `<folder>` has a usable cover. If one already exists (custom upload, a packed cover, or a
/// prior extraction) its path is returned untouched; otherwise the first page of `archive_path` is
/// written to `<folder>/cover.<ext>`. Best-effort — returns None on any failure. Only writes formats
/// the cover route can serve (jpg/png/webp); anything else is skipped.
pub fn ensure_folder_cover(folder: &Path, archive_path: &Path) -> Option<PathBuf> {
    const EXISTING: &[&str] = &[
        "cover.jpg", "cover.jpeg", "cover.png", "cover.webp",
        "folder.jpg", "Cover.jpg", "Cover.png", "folder.png",
    ];
    for pc in EXISTING {
        let p = folder.join(pc);
        if p.exists() { return Some(p); }
    }

    let (bytes, ext) = match extract_first_image(archive_path) {
        Ok(Some(v)) => v,
        Ok(None) => return None,
        Err(e) => {
            log::debug!("[Cover] Extraction failed for {:?}: {}", archive_path.file_name().unwrap_or_default(), e);
            return None;
        }
    };

    let dest = match ext.as_str() {
        "jpg" | "jpeg" => folder.join("cover.jpg"),
        "png" => folder.join("cover.png"),
        "webp" => folder.join("cover.webp"),
        other => {
            log::debug!("[Cover] First page is .{} (unservable) in {:?}; skipping.", other, archive_path.file_name().unwrap_or_default());
            return None;
        }
    };

    match std::fs::write(&dest, &bytes) {
        Ok(_) => {
            log::info!("[Cover] Extracted archive cover for {:?}", folder.file_name().unwrap_or_default());
            Some(dest)
        }
        Err(e) => {
            log::debug!("[Cover] Failed to write {:?}: {}", dest, e);
            None
        }
    }
}

/// The comic archives directly inside `folder`, natural-sorted (epub is skipped — its cover lives in
/// OPF metadata, not as a page). The scanner picks which of them speaks for the folder — its cover
/// and its identity evidence — skipping annuals (scanner::folder_run_witness, #237).
pub fn comic_files_sorted(folder: &Path) -> Vec<PathBuf> {
    let mut comics: Vec<PathBuf> = Vec::new();
    if let Ok(rd) = fs::read_dir(folder) {
        for entry in rd.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                    if matches!(ext.to_lowercase().as_str(), "cbz" | "cbr" | "zip" | "rar" | "cb7") {
                        comics.push(path);
                    }
                }
            }
        }
    }
    comics.sort_by(|a, b| natural_cmp(&a.to_string_lossy(), &b.to_string_lossy()));
    comics
}

// ============================================================================
// Nested-pack handling (importer offload)
//
// Batch downloads frequently arrive as one ZIP containing many comic archives.
// The Node importer used AdmZip for both the detection count and the extraction,
// which loads the entire pack (often multi-GB) into the Node heap. These helpers
// stream from the file instead and keep the work off the Node event loop.
// ============================================================================

/// `Rar!` archive signature.
fn is_rar_signature(sig: &[u8]) -> bool {
    sig.len() >= 4 && sig[..4] == [0x52, 0x61, 0x72, 0x21]
}

/// Comic archives nested inside a batch pack (non-directory entries with a comic extension) —
/// the importer's batch-payload detection (parity with importer.ts COMIC_EXT_REGEX filter).
/// Dispatches on the file SIGNATURE, not the extension: zip/cbz reads the central directory via
/// the zip crate; a RAR pack (the dominant Usenet/scene container — issue #174) lists via `unrar lb`.
pub fn list_nested_archives(archive_path: &Path) -> Result<Vec<String>> {
    if is_rar_signature(&read_file_signature(archive_path)) {
        let out = Command::new("unrar")
            .args(["lb", "-p-"])
            .arg(archive_path)
            .output()
            .context("unrar unavailable for RAR pack listing")?;
        return Ok(String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && is_comic_name(l))
            .map(str::to_string)
            .collect());
    }

    let mut archive = zip::ZipArchive::new(File::open(archive_path)?)?;
    let mut found = Vec::new();
    for i in 0..archive.len() {
        if let Ok(e) = archive.by_index(i) {
            let Ok(name) = e.name() else { continue };
            if !e.is_dir() && is_comic_name(&name) {
                found.push(name.into_owned());
            }
        }
    }
    Ok(found)
}

/// The true comic extension for a file signature: `Rar!` → cbr, `PK` zip header → cbz, 7z → cb7.
fn magic_true_ext(sig: &[u8]) -> Option<&'static str> {
    if is_rar_signature(sig) { return Some(".cbr"); }
    if sig.len() >= 4 && sig[..4] == [0x50, 0x4B, 0x03, 0x04] { return Some(".cbz"); }
    if is_7z_signature(sig) { return Some(".cb7"); }
    None
}

/// The comic extension ("cbz", "cbr" or "cb7") a file's first bytes say it has, or None when they
/// are none of the three.
pub(crate) fn signature_comic_ext(path: &Path) -> Option<&'static str> {
    magic_true_ext(&read_file_signature(path)).map(|ext| &ext[1..])
}

/// Whether a fake extension should be corrected — flips between the zip and rar families, and
/// (#276) takes a 7z out of a zip name; never touches anything else (parity with
/// archive-signature.ts correctedComicExt).
fn should_fix_ext(current_ext: &str, true_ext: &str) -> bool {
    ((current_ext == ".cbz" || current_ext == ".zip") && (true_ext == ".cbr" || true_ext == ".cb7"))
        || ((current_ext == ".cbr" || current_ext == ".rar") && true_ext == ".cbz")
}

/// Renames `path` to match its magic-byte container format when the extension lies
/// (parity with archive-signature.ts fixMagicNumberSync). Never over a file that already has the
/// corrected name ("X.cbr" that is really a ZIP, beside a real "X.cbz"): fs::rename replaces it on
/// Linux and Windows alike, so the corrected file takes " (copy N)" instead. Best-effort: any
/// failure returns the path unchanged.
fn fix_magic_extension(path: &Path) -> PathBuf {
    let sig = read_file_signature(path);
    let true_ext = match magic_true_ext(&sig) { Some(e) => e, None => return path.to_path_buf() };
    let current_ext = format!(".{}", path.extension().unwrap_or_default().to_string_lossy().to_lowercase());
    if !should_fix_ext(&current_ext, true_ext) {
        return path.to_path_buf();
    }
    let corrected_name = path.with_extension(&true_ext[1..]);
    let dir = path.parent().unwrap_or(Path::new(""));
    let Some(corrected) = corrected_name.file_name().and_then(|name| unique_dest(dir, name)) else {
        log::warn!("[Importer] Detected fake extension ({} -> {}) on {:?}, but no free name to correct it to; leaving it as is.",
            current_ext, true_ext, path.file_name().unwrap_or_default());
        return path.to_path_buf();
    };
    log::info!("[Importer] Detected fake extension ({} -> {}) on {:?}! Renaming to match true signature...",
        current_ext, true_ext, path.file_name().unwrap_or_default());
    if corrected != corrected_name {
        log::info!("[Importer] {:?} is already there; keeping both - this one is {:?}.",
            corrected_name.file_name().unwrap_or_default(), corrected.file_name().unwrap_or_default());
    }
    match fs::rename(path, &corrected) {
        Ok(_) => corrected,
        Err(_) => path.to_path_buf(),
    }
}

/// Extracts every nested comic archive out of a batch pack into `dest_dir`. Mirrors the importer's
/// routing rules: flatten to the entry's basename, " (copy N)" on a name already taken (`unique_dest`,
/// beta.023 - a timestamp prefix went into the name, where the parser read it as part of the series),
/// then magic-fix the extension. Nothing in `dest_dir` is ever replaced. Returns the final on-disk paths. Zip packs stream entry-by-entry
/// (never holding the pack in memory); RAR packs (issue #174) unrar into a temp dir and move the
/// nested comics across.
pub fn extract_nested_archives(archive_path: &Path, dest_dir: &Path) -> Result<Vec<PathBuf>> {
    if is_rar_signature(&read_file_signature(archive_path)) {
        return extract_nested_archives_rar(archive_path, dest_dir);
    }
    fs::create_dir_all(dest_dir)?;
    let mut archive = zip::ZipArchive::new(File::open(archive_path)?)?;
    let mut written = Vec::new();
    for i in 0..archive.len() {
        let mut entry = match archive.by_index(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let Ok(name) = entry.name().map(String::from) else { continue };
        if entry.is_dir() || !is_comic_name(&name) { continue; }
        let file_name = name.rsplit(['/', '\\']).next().unwrap_or(&name).to_string();
        let Some(dest) = unique_dest(dest_dir, std::ffi::OsStr::new(&file_name)) else {
            log::warn!("[Importer] No free name for {} in {}: left in the pack.", file_name, dest_dir.display());
            continue;
        };
        log::debug!("[Importer] Extracting nested archive from ZIP to Watched: {}", file_name);
        // create_new: a file that appeared at the name since is never overwritten.
        let mut out = fs::OpenOptions::new().write(true).create_new(true).open(&dest)?;
        std::io::copy(&mut entry, &mut out)?;
        drop(out);
        written.push(fix_magic_extension(&dest));
    }
    Ok(written)
}

/// RAR branch of extract_nested_archives (issue #174): unrar the whole pack into a temp dir, then
/// move each nested comic into `dest_dir` with the same flatten/collision/magic-fix rules as the
/// zip path. Success is judged by what landed on disk, never the unrar exit code (vintage RAR 2.0
/// archives exit non-zero on benign quirks — see extract_archive_native).
fn extract_nested_archives_rar(archive_path: &Path, dest_dir: &Path) -> Result<Vec<PathBuf>> {
    fs::create_dir_all(dest_dir)?;
    // Big packs belong on the cache mount, not the container's tmpfs; fall back to the system temp
    // dir when the cache base isn't writable (e.g. dev machines running the test suite).
    let temp_base = {
        let base = extraction_temp_base();
        if fs::create_dir_all(&base).is_ok() { base } else { std::env::temp_dir() }
    };
    let temp = temp_base.join(format!("omnibus_pack_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&temp)?;

    let run = Command::new("unrar")
        .args(["x", "-y", "-o+", "-p-", "-idq"])
        .arg(archive_path)
        .arg(format!("{}{}", temp.display(), std::path::MAIN_SEPARATOR))
        .output();
    if let Err(e) = run {
        let _ = fs::remove_dir_all(&temp);
        anyhow::bail!("unrar unavailable for RAR pack extraction: {}", e);
    }

    let mut comics: Vec<PathBuf> = Vec::new();
    collect_comic_files(&temp, &mut comics);
    comics.sort();

    let mut written = Vec::new();
    for src in comics {
        let file_name = src.file_name().unwrap_or_default().to_string_lossy().to_string();
        if file_name.is_empty() { continue; }
        let Some(dest) = unique_dest(dest_dir, std::ffi::OsStr::new(&file_name)) else {
            log::warn!("[Importer] No free name for {} in {}: left in the pack.", file_name, dest_dir.display());
            continue;
        };
        log::debug!("[Importer] Extracting nested archive from RAR to Watched: {}", file_name);
        // rename fails across filesystems (temp base vs watched mount) → copy+delete fallback.
        if fs::rename(&src, &dest).is_err() {
            if fs::copy(&src, &dest).is_err() { continue; }
            let _ = fs::remove_file(&src);
        }
        written.push(fix_magic_extension(&dest));
    }
    let _ = fs::remove_dir_all(&temp);

    if written.is_empty() {
        anyhow::bail!("no nested comic archives could be extracted from the RAR pack");
    }
    Ok(written)
}

/// Gathers every comic-extension file under `dir` (unrar preserves the pack's folder structure in
/// the temp extraction; the watched folder wants a flat list). A link is never followed or taken
/// (#282 E): a pack can carry one, to anywhere.
fn collect_comic_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in crate::walk::within(dir, crate::walk::everything).flatten() {
        if entry.file_type().is_file() {
            let path = entry.path();
            if is_comic_name(&path.to_string_lossy()) {
                out.push(path);
            }
        }
    }
}

/// Test fixture: a stored (uncompressed) zip built byte by byte, so it can hold what zip's writer
/// refuses since 2.x - two entries with the same name, as some archives from the wild do.
#[cfg(test)]
pub(crate) fn stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &b in data {
            crc ^= b as u32;
            for _ in 0..8 {
                crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
            }
        }
        !crc
    }
    // Version 2.0, no flags, stored, dated 1980-01-01 00:00.
    let common = |crc: u32, size: u32, name_len: u16| {
        let mut h = Vec::new();
        for v in [20u16, 0, 0, 0, 0x21] {
            h.extend_from_slice(&v.to_le_bytes());
        }
        h.extend_from_slice(&crc.to_le_bytes());
        h.extend_from_slice(&size.to_le_bytes());
        h.extend_from_slice(&size.to_le_bytes());
        h.extend_from_slice(&name_len.to_le_bytes());
        h
    };
    let (mut out, mut central) = (Vec::new(), Vec::new());
    for (name, data) in entries {
        let offset = out.len() as u32;
        let fields = common(crc32(data), data.len() as u32, name.len() as u16);
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&fields);
        out.extend_from_slice(&0u16.to_le_bytes()); // extra length
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);
        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes()); // version made by
        central.extend_from_slice(&fields);
        central.extend_from_slice(&[0u8; 12]); // extra + comment length, disk, internal + external attributes
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name.as_bytes());
    }
    let (cd_offset, cd_size, count) = (out.len() as u32, central.len() as u32, entries.len() as u16);
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&[0u8; 4]); // disk numbers
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // comment length
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cmp::Ordering;

    // zip 9 reads two entries of one name as one entry holding the last copy - the one by_name always
    // returned. zip 0.6 listed both, so the reader showed that page twice.
    #[test]
    fn an_archive_with_a_repeated_entry_name_lists_the_page_once() {
        use std::io::Read;
        let bytes = stored_zip(&[("01.jpg", b"FIRST"), ("02.jpg", b"TWO"), ("01.jpg", b"SECOND")]);
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(&bytes)).unwrap();

        assert_eq!(sorted_image_entries(&mut archive), vec!["01.jpg", "02.jpg"]);
        let mut page = String::new();
        archive.by_name("01.jpg").unwrap().read_to_string(&mut page).unwrap();
        assert_eq!(page, "SECOND");
    }

    // zip's writer refuses a name it has already written, and page removal copies every entry, so
    // this proves the copy sees each name once.
    #[test]
    fn remove_pages_rewrites_an_archive_with_a_repeated_entry_name() {
        use std::io::Read;
        let dir = scratch_dir();
        let cbz = dir.join("repeated.cbz");
        fs::write(&cbz, stored_zip(&[("01.jpg", b"FIRST"), ("02.jpg", b"TWO"), ("01.jpg", b"SECOND"), ("03.jpg", b"THREE")])).unwrap();

        assert_eq!(remove_pages_from_cbz(&cbz, &["02.jpg".to_string()]).unwrap(), 2);

        let mut archive = zip::ZipArchive::new(File::open(&cbz).unwrap()).unwrap();
        assert_eq!(sorted_image_entries(&mut archive), vec!["01.jpg", "03.jpg"]);
        let mut page = String::new();
        archive.by_name("01.jpg").unwrap().read_to_string(&mut page).unwrap();
        assert_eq!(page, "SECOND");
        let _ = fs::remove_dir_all(&dir);
    }

    // ==== Issue #189: page removal (rewrite-minus-entries) ====

    /// Writes a real CBZ on disk: pages 1..4 (dummy bytes — the remover keys on names), a
    /// ComicInfo.xml with a stale <Pages> table + PageCount, and a non-page passenger entry.
    fn make_pages_cbz(dir: &Path) -> PathBuf {
        use std::io::Write;
        let path = dir.join("pages_fixture.cbz");
        let f = File::create(&path).unwrap();
        let mut zw = ZipWriter::new(f);
        let opts: SimpleFileOptions = SimpleFileOptions::default();
        zw.start_file("ComicInfo.xml", opts).unwrap();
        zw.write_all(b"<?xml version=\"1.0\"?><ComicInfo><Series>Test</Series><PageCount>4</PageCount><Pages><Page Image=\"0\" Type=\"FrontCover\" /><Page Image=\"1\" /></Pages><Notes>keep me</Notes></ComicInfo>").unwrap();
        zw.start_file("notes.txt", opts).unwrap();
        zw.write_all(b"passenger entry").unwrap();
        for n in 1..=4 {
            zw.start_file(format!("page{}.jpg", n), opts).unwrap();
            zw.write_all(format!("fake image bytes {}", n).as_bytes()).unwrap();
        }
        zw.finish().unwrap();
        path
    }

    fn scratch_dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("omnibus_pages_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn strip_comic_info_pages_drops_pages_table_and_fixes_count() {
        let xml = "<ComicInfo><PageCount>4</PageCount><Pages><Page Image=\"0\" /></Pages><Notes>x</Notes></ComicInfo>";
        let out = strip_comic_info_pages(xml, 2);
        assert!(!out.contains("<Pages"), "Pages table must be dropped: {}", out);
        assert!(out.contains("<PageCount>2</PageCount>"), "PageCount must be rewritten: {}", out);
        assert!(out.contains("<Notes>x</Notes>"), "unrelated content preserved: {}", out);

        // Self-closing Pages, and no PageCount tag at all — nothing invented.
        let out2 = strip_comic_info_pages("<ComicInfo><Pages/><Series>S</Series></ComicInfo>", 3);
        assert!(!out2.contains("<Pages"));
        assert!(!out2.contains("PageCount"));

        // A non-numeric PageCount is left alone rather than corrupted.
        let out3 = strip_comic_info_pages("<ComicInfo><PageCount>abc</PageCount></ComicInfo>", 3);
        assert!(out3.contains("<PageCount>abc</PageCount>"));
    }

    #[test]
    fn remove_pages_rewrites_cbz_and_adjusts_comicinfo() {
        use std::io::Read;
        let dir = scratch_dir();
        let cbz = make_pages_cbz(&dir);

        let removed = remove_pages_from_cbz(&cbz, &["page1.jpg".to_string(), "page3.jpg".to_string()]).unwrap();
        assert_eq!(removed, 2, "returns the new page count");

        let mut archive = zip::ZipArchive::new(File::open(&cbz).unwrap()).unwrap();
        let names: Vec<String> = (0..archive.len()).map(|i| archive.by_index(i).unwrap().name().unwrap().to_string()).collect();
        assert!(names.contains(&"page2.jpg".to_string()) && names.contains(&"page4.jpg".to_string()));
        assert!(!names.contains(&"page1.jpg".to_string()) && !names.contains(&"page3.jpg".to_string()));
        assert!(names.contains(&"notes.txt".to_string()), "non-page passengers survive");

        let mut xml = String::new();
        archive.by_name("ComicInfo.xml").unwrap().read_to_string(&mut xml).unwrap();
        assert!(!xml.contains("<Pages"), "stale page table dropped: {}", xml);
        assert!(xml.contains("<PageCount>2</PageCount>"), "PageCount corrected: {}", xml);
        assert!(xml.contains("<Notes>keep me</Notes>"));

        // No temp litter left behind.
        let litter: Vec<_> = fs::read_dir(&dir).unwrap().filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp")).collect();
        assert!(litter.is_empty(), "temp file must not remain");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_pages_aborts_on_stale_entry_names_leaving_original_untouched() {
        let dir = scratch_dir();
        let cbz = make_pages_cbz(&dir);
        let before = fs::read(&cbz).unwrap();

        let err = remove_pages_from_cbz(&cbz, &["page1.jpg".to_string(), "ghost.jpg".to_string()]).unwrap_err();
        assert!(err.to_string().contains("no longer exist"), "stale-list abort: {}", err);
        assert_eq!(fs::read(&cbz).unwrap(), before, "original archive byte-identical after abort");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_pages_refuses_removing_every_page() {
        let dir = scratch_dir();
        let cbz = make_pages_cbz(&dir);
        let all: Vec<String> = (1..=4).map(|n| format!("page{}.jpg", n)).collect();
        let err = remove_pages_from_cbz(&cbz, &all).unwrap_err();
        assert!(err.to_string().contains("at least one page"), "{}", err);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_pages_rejects_non_zip_archives() {
        use std::io::Write;
        let dir = scratch_dir();
        let fake_rar = dir.join("not_a_zip.cbr");
        let mut f = File::create(&fake_rar).unwrap();
        f.write_all(b"Rar!\x1a\x07\x00 definitely not a zip").unwrap();
        drop(f);
        let err = remove_pages_from_cbz(&fake_rar, &["page1.jpg".to_string()]).unwrap_err();
        assert!(err.to_string().contains("CBZ"), "{}", err);
        let _ = fs::remove_dir_all(&dir);
    }

    // ==== beta.062: EPUBs are never rewritten in place ====

    /// A comic EPUB as e-book tools write one: `mimetype` first and stored, the container, an OPF and
    /// two pages. With `container` false it has only the `mimetype` entry (still an EPUB).
    fn make_epub(dir: &Path, name: &str, container: bool) -> PathBuf {
        use std::io::Write;
        let path = dir.join(name);
        let mut zw = ZipWriter::new(File::create(&path).unwrap());
        let stored = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        zw.start_file("mimetype", stored).unwrap();
        zw.write_all(b"application/epub+zip").unwrap();
        if container {
            zw.start_file("META-INF/container.xml", SimpleFileOptions::default()).unwrap();
            zw.write_all(br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#).unwrap();
            zw.start_file("OEBPS/content.opf", SimpleFileOptions::default()).unwrap();
            zw.write_all(b"<package/>").unwrap();
        }
        for n in 1..=2 {
            zw.start_file(format!("OEBPS/images/page{}.jpg", n), SimpleFileOptions::default()).unwrap();
            zw.write_all(format!("fake image bytes {}", n).as_bytes()).unwrap();
        }
        zw.finish().unwrap();
        path
    }

    #[test]
    fn an_epub_is_told_by_its_contents_not_its_name() {
        use std::io::Write;
        let dir = scratch_dir();
        assert!(is_epub(&make_epub(&dir, "book.epub", true)));
        assert!(is_epub(&make_epub(&dir, "only_mimetype.epub", false)), "the mimetype entry alone");
        assert!(is_epub(&make_epub(&dir, "renamed.cbz", true)), "an EPUB renamed .cbz is still one");
        assert!(!is_epub(&make_pages_cbz(&dir)), "a CBZ with a ComicInfo.xml isn't");

        let odd = dir.join("odd.cbz");
        let mut zw = ZipWriter::new(File::create(&odd).unwrap());
        zw.start_file("mimetype", SimpleFileOptions::default()).unwrap();
        zw.write_all(b"text/plain").unwrap();
        zw.finish().unwrap();
        assert!(!is_epub(&odd), "a mimetype entry that doesn't say EPUB");

        let container_only = dir.join("container_only.epub");
        let mut zw = ZipWriter::new(File::create(&container_only).unwrap());
        zw.start_file("META-INF/container.xml", SimpleFileOptions::default()).unwrap();
        zw.write_all(b"<container/>").unwrap();
        zw.finish().unwrap();
        assert!(is_epub(&container_only), "the container alone");

        let not_zip = dir.join("not_zip.epub");
        fs::write(&not_zip, b"Rar!\x1a\x07\x00").unwrap();
        assert!(!is_epub(&not_zip));
        assert!(!is_epub(&dir.join("missing.epub")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn removing_pages_from_an_epub_is_refused_and_leaves_it_untouched() {
        let dir = scratch_dir();
        for (name, container) in [("book.epub", true), ("renamed.cbz", true), ("only_mimetype.epub", false)] {
            let epub = make_epub(&dir, name, container);
            let before = fs::read(&epub).unwrap();
            let err = remove_pages_from_cbz(&epub, &["OEBPS/images/page1.jpg".to_string()]).unwrap_err();
            assert_eq!(err.to_string(), EPUB_EDIT_REFUSED, "{name}");
            let err = remove_pages_from_archive(&epub, &["OEBPS/images/page1.jpg".to_string()]).unwrap_err();
            assert_eq!(err.to_string(), EPUB_EDIT_REFUSED, "{name}");
            assert_eq!(fs::read(&epub).unwrap(), before, "{name} byte-identical");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn inserting_a_cover_into_an_epub_is_refused_and_leaves_it_untouched() {
        let dir = scratch_dir();
        for (name, container) in [("book.epub", true), ("renamed.cbz", true), ("only_mimetype.epub", false)] {
            let epub = make_epub(&dir, name, container);
            let before = fs::read(&epub).unwrap();
            let err = insert_cover_into_cbz(&epub, b"uploaded cover bytes", "jpg").unwrap_err();
            assert_eq!(err.to_string(), EPUB_EDIT_REFUSED, "{name}");
            let err = insert_cover_into_archive(&epub, b"uploaded cover bytes", "jpg").unwrap_err();
            assert_eq!(err.to_string(), EPUB_EDIT_REFUSED, "{name}");
            assert_eq!(fs::read(&epub).unwrap(), before, "{name} byte-identical");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_page_sweep_skips_epubs_and_non_zips_with_their_own_reasons() {
        let dir = scratch_dir();
        assert_eq!(sweep_skip_reason(&make_pages_cbz(&dir)), None);
        assert_eq!(sweep_skip_reason(&make_epub(&dir, "book.epub", true)), Some("epub"));
        assert_eq!(sweep_skip_reason(&make_epub(&dir, "renamed.cbz", true)), Some("epub"));
        let fake_rar = dir.join("real_rar.cbr");
        fs::write(&fake_rar, b"Rar!\x1a\x07\x00 not a zip").unwrap();
        assert_eq!(sweep_skip_reason(&fake_rar), Some("not_cbz"));
        let _ = fs::remove_dir_all(&dir);
    }

    // ==== Issue #189 Phase 2: RAR/7z removal = repack as CBZ ====

    #[test]
    fn remove_pages_from_cb7_repacks_as_cbz_and_retires_original() {
        // Pure-Rust 7z path — runs everywhere (no unar needed, unlike conversion).
        let dir = scratch_dir();
        let cb7 = dir.join("pages_probe.cb7");
        fs::copy(reader_sevenz_fixture(), &cb7).unwrap();

        let (final_path, remaining) = remove_pages_from_archive(&cb7, &["02.png".to_string()]).unwrap();
        assert_eq!(final_path, dir.join("pages_probe.cbz"), "rewritten as a sibling CBZ");
        assert_eq!(remaining, 2);
        assert!(!cb7.exists(), "original .cb7 retired after the verified repack");

        let mut archive = zip::ZipArchive::new(File::open(&final_path).unwrap()).unwrap();
        let pages = sorted_image_entries(&mut archive);
        assert_eq!(pages, vec!["01.png", "10.png"], "marked page gone, order preserved");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_pages_from_cb7_stale_name_aborts_untouched() {
        let dir = scratch_dir();
        let cb7 = dir.join("stale_probe.cb7");
        fs::copy(reader_sevenz_fixture(), &cb7).unwrap();
        let before = fs::read(&cb7).unwrap();

        let err = remove_pages_from_archive(&cb7, &["ghost.png".to_string()]).unwrap_err();
        assert!(err.to_string().contains("no longer exist"), "{}", err);
        assert_eq!(fs::read(&cb7).unwrap(), before, "original byte-identical after abort");
        assert!(!dir.join("stale_probe.cbz").exists(), "no cbz appears on abort");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_pages_from_cb7_refuses_clobbering_an_existing_cbz_sibling() {
        let dir = scratch_dir();
        let cb7 = dir.join("collide.cb7");
        fs::copy(reader_sevenz_fixture(), &cb7).unwrap();
        fs::write(dir.join("collide.cbz"), b"already here").unwrap();

        let err = remove_pages_from_archive(&cb7, &["02.png".to_string()]).unwrap_err();
        assert!(err.to_string().contains("already exists"), "{}", err);
        assert!(cb7.exists(), "original untouched");
        assert_eq!(fs::read(dir.join("collide.cbz")).unwrap(), b"already here", "sibling not clobbered");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_pages_from_archive_rejects_traversal_entry_names() {
        let dir = scratch_dir();
        let cb7 = dir.join("traversal.cb7");
        fs::copy(reader_sevenz_fixture(), &cb7).unwrap();
        let err = remove_pages_from_archive(&cb7, &["../escape.png".to_string()]).unwrap_err();
        assert!(err.to_string().contains("traversal"), "{}", err);
        let _ = fs::remove_dir_all(&dir);
    }

    // ==== Issue #189 Phase 3: series sweep scan (hash + size-prefiltered matching) ====

    /// A zip holding `entries`: (name, bytes). Returns its path inside `dir`.
    fn make_zip(dir: &Path, file_name: &str, entries: &[(&str, &[u8])]) -> PathBuf {
        use std::io::Write;
        let path = dir.join(file_name);
        let f = File::create(&path).unwrap();
        let mut zw = ZipWriter::new(f);
        let opts: SimpleFileOptions = SimpleFileOptions::default();
        for (name, bytes) in entries {
            zw.start_file(*name, opts).unwrap();
            zw.write_all(bytes).unwrap();
        }
        zw.finish().unwrap();
        path
    }

    // ==== beta.021: converting to CBZ never clobbers an existing .cbz (the rule page removal and
    // cover insertion already follow) and never writes the .cbz in place - a temp file is renamed
    // into place, so an interrupted run leaves no half-written archive and, with hardlinked
    // imports, no write can reach a seeding file.

    fn tmp_leftovers(dir: &Path) -> Vec<String> {
        fs::read_dir(dir).unwrap().filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect()
    }

    #[test]
    fn convert_cbr_to_cbz_refuses_to_clobber_an_existing_cbz() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = make_zip(&dir, "taken.cbr", &[("01.jpg", b"new page")]);
        fs::write(dir.join("taken.cbz"), b"already here").unwrap();

        let err = convert_cbr_to_cbz(&cbr).unwrap_err();
        assert!(err.to_string().contains("already exists"), "{}", err);
        assert!(cbr.exists(), "the .cbr is kept (it reads natively)");
        assert_eq!(fs::read(dir.join("taken.cbz")).unwrap(), b"already here", "existing .cbz untouched");
        assert!(tmp_leftovers(&dir).is_empty(), "no temp file left: {:?}", tmp_leftovers(&dir));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn convert_cbr_to_cbz_builds_the_cbz_and_retires_the_cbr() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = make_zip(&dir, "fresh.cbr", &[("01.jpg", b"page one"), ("02.jpg", b"page two")]);

        let out = convert_cbr_to_cbz(&cbr).unwrap();
        assert_eq!(out, dir.join("fresh.cbz"));
        assert!(!cbr.exists(), "original .cbr retired");
        assert_eq!(list_image_entries(&out).unwrap().len(), 2);
        assert!(tmp_leftovers(&dir).is_empty(), "no temp file left: {:?}", tmp_leftovers(&dir));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn process_archive_refuses_to_clobber_an_existing_cbz() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = make_zip(&dir, "sweep.cbr", &[("01.jpg", b"new page")]);
        fs::write(dir.join("sweep.cbz"), b"already here").unwrap();

        let err = process_archive(&cbr, false, 80.0).unwrap_err();
        assert!(err.to_string().contains("already exists"), "{}", err);
        assert!(cbr.exists(), "the .cbr is kept");
        assert_eq!(fs::read(dir.join("sweep.cbz")).unwrap(), b"already here", "existing .cbz untouched");

        // A .zip source is a conversion too.
        let zip_src = make_zip(&dir, "pack.zip", &[("01.jpg", b"x")]);
        fs::write(dir.join("pack.cbz"), b"mine").unwrap();
        assert!(process_archive(&zip_src, false, 80.0).is_err());
        assert!(zip_src.exists());
        assert_eq!(fs::read(dir.join("pack.cbz")).unwrap(), b"mine");
        assert!(tmp_leftovers(&dir).is_empty(), "no temp file left: {:?}", tmp_leftovers(&dir));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn process_archive_still_repacks_a_cbz_over_itself() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbz = make_zip(&dir, "repack.cbz", &[("b.jpg", b"two"), ("a.jpg", b"one")]);

        let out = process_archive(&cbz, false, 80.0).unwrap();
        assert_eq!(out, cbz, "a repack keeps its own name");
        assert_eq!(list_image_entries(&out).unwrap(), vec!["page_0001.jpg", "page_0002.jpg"]);
        let _ = fs::remove_dir_all(&dir);
    }

    // ==== #276: a comic archive whose extension lies about its format (a 7z or RAR named .cbz) is
    // found by its signature, and converting it gives a real .cbz under the same name.

    #[test]
    fn a_7z_or_rar_named_cbz_is_found_by_its_signature() {
        let dir = scratch_dir();
        let page: &[(&str, &[u8])] = &[("01.jpg", b"page")];
        let sevenz = test_support::make_7z(&dir, "X-Factor Forever #004 (2010).cbz", page);
        let sevenz_zip = test_support::make_7z(&dir, "pack.zip", page);
        let upper = test_support::make_7z(&dir, "Shouting.CBZ", page);
        let honest = test_support::make_7z(&dir, "Honest.cb7", page);
        let real = make_zip(&dir, "Real.cbz", page);
        let rar = dir.join("Rar Inside.cbz");
        fs::copy(reader_rar_fixture(), &rar).unwrap();

        assert_eq!(disguised_archive_kind(&sevenz), Some("7z"));
        assert_eq!(disguised_archive_kind(&sevenz_zip), Some("7z"));
        assert_eq!(disguised_archive_kind(&upper), Some("7z"));
        assert_eq!(disguised_archive_kind(&rar), Some("RAR"));
        assert_eq!(disguised_archive_kind(&real), None, "a real zip");
        assert_eq!(disguised_archive_kind(&honest), None, "its name already says 7z");
        assert_eq!(disguised_archive_kind(&dir.join("missing.cbz")), None);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn process_archive_converts_a_7z_named_cbz_into_a_real_cbz_under_the_same_name() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let src = test_support::make_7z(&dir, "X-Factor Forever #004 (2010).cbz", &[
            ("02.jpg", b"two"), ("01.jpg", b"one"),
            ("ComicInfo.xml", b"<ComicInfo><Series>X-Factor Forever</Series></ComicInfo>"),
        ]);

        let out = process_archive(&src, false, 80.0).unwrap();

        assert_eq!(out, src, "it keeps its name");
        assert!(is_zip_archive(&out), "a real zip now");
        assert_eq!(list_image_entries(&out).unwrap(), vec!["page_0001.jpg", "page_0002.jpg"]);
        let mut zip = zip::ZipArchive::new(File::open(&out).unwrap()).unwrap();
        let mut first = String::new();
        zip.by_name("page_0001.jpg").unwrap().read_to_string(&mut first).unwrap();
        assert_eq!(first, "one", "pages keep their order");
        let mut xml = String::new();
        zip.by_name("ComicInfo.xml").unwrap().read_to_string(&mut xml).unwrap();
        assert!(xml.contains("X-Factor Forever"), "its ComicInfo.xml comes along: {xml}");
        assert_eq!(names_in(&dir), vec!["X-Factor Forever #004 (2010).cbz"], "one file, no temp file left");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn process_archive_converts_a_rar_named_cbz_into_a_real_cbz_under_the_same_name() {
        if !test_support::unrar_or_skip() { return; }
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let src = dir.join("Rar Inside.cbz");
        fs::copy(reader_rar_fixture(), &src).unwrap();

        let out = process_archive(&src, false, 80.0).unwrap();

        assert_eq!(out, src);
        assert!(is_zip_archive(&out), "a real zip now");
        assert_eq!(list_image_entries(&out).unwrap().len(), 3);
        assert_eq!(names_in(&dir), vec!["Rar Inside.cbz"]);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_7z_named_zip_becomes_a_cbz_and_the_zip_is_retired() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let src = test_support::make_7z(&dir, "pack.zip", &[("01.jpg", b"one")]);

        let out = process_archive(&src, false, 80.0).unwrap();

        assert_eq!(out, dir.join("pack.cbz"));
        assert!(is_zip_archive(&out));
        assert_eq!(names_in(&dir), vec!["pack.cbz"]);
        fs::remove_dir_all(&dir).ok();
    }

    // The database holds the file's own name: an uppercase .CBZ converted in place stays .CBZ (a
    // lowercase twin would leave the row pointing at a file that's gone, on a case-sensitive disk).
    #[test]
    fn an_in_place_conversion_keeps_the_files_own_name() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let src = test_support::make_7z(&dir, "Shouting.CBZ", &[("01.jpg", b"one")]);

        let out = process_archive(&src, false, 80.0).unwrap();

        assert_eq!(out, src);
        assert_eq!(names_in(&dir), vec!["Shouting.CBZ"]);
        assert!(is_zip_archive(&out));
        fs::remove_dir_all(&dir).ok();
    }

    // #301's rule for every in-place rewrite: Standardize moved the file while it was being converted.
    #[test]
    fn an_in_place_conversion_never_leaves_a_copy_at_the_name_the_file_moved_from() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let src = test_support::make_7z(&dir, "Old Name.cbz", &[("01.jpg", b"one")]);
        let before = fs::read(&src).unwrap();
        let renamed = dir.join("New Name #001.cbz");
        let to = renamed.clone();

        let err = test_support::changing_mid_rewrite(move |p| fs::rename(p, &to).unwrap(),
            || process_archive(&src, false, 80.0)).unwrap_err();

        assert!(err.to_string().contains("moved or changed"), "{err}");
        assert_eq!(names_in(&dir), vec!["New Name #001.cbz"], "one file: no copy at the old name, no temp file");
        assert_eq!(fs::read(&renamed).unwrap(), before, "the moved original is untouched");
        fs::remove_dir_all(&dir).ok();
    }

    // A .cb7 used to need the unar CLI; the 7z crate the reader already uses extracts it now.
    #[test]
    fn a_cb7_converts_without_unar() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cb7 = test_support::make_7z(&dir, "Honest.cb7", &[("01.jpg", b"one"), ("02.jpg", b"two")]);

        let out = convert_cbr_to_cbz(&cb7).unwrap();

        assert_eq!(out, dir.join("Honest.cbz"));
        assert_eq!(list_image_entries(&out).unwrap().len(), 2);
        assert_eq!(names_in(&dir), vec!["Honest.cbz"], "the .cb7 is retired");
        fs::remove_dir_all(&dir).ok();
    }

    // The watched folder converts with convert_cbr_to_cbz: a .cbz that is really a 7z becomes a real
    // .cbz under its own name. Retiring "the original" afterwards used to delete the result.
    #[test]
    fn convert_cbr_to_cbz_turns_a_disguised_cbz_into_a_real_one_and_keeps_it() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let src = test_support::make_7z(&dir, "Dropped 001.cbz", &[("01.jpg", b"one")]);

        let out = convert_cbr_to_cbz(&src).unwrap();

        assert_eq!(out, src);
        assert!(is_zip_archive(&out));
        assert_eq!(names_in(&dir), vec!["Dropped 001.cbz"]);
        fs::remove_dir_all(&dir).ok();
    }

    // ...and it follows #301's rule too: a file moved while it was being converted keeps no copy at
    // the name it moved from.
    #[test]
    fn convert_cbr_to_cbz_in_place_never_leaves_a_copy_at_the_name_the_file_moved_from() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let src = test_support::make_7z(&dir, "Dropped 002.cbz", &[("01.jpg", b"one")]);
        let before = fs::read(&src).unwrap();
        let moved = dir.join("Moved 002.cbz");
        let to = moved.clone();

        let err = test_support::changing_mid_rewrite(move |p| fs::rename(p, &to).unwrap(),
            || convert_cbr_to_cbz(&src)).unwrap_err();

        assert!(err.to_string().contains("moved or changed"), "{err}");
        assert_eq!(names_in(&dir), vec!["Moved 002.cbz"], "one file: no copy at the old name, no temp file");
        assert_eq!(fs::read(&moved).unwrap(), before, "the moved original is untouched");
        fs::remove_dir_all(&dir).ok();
    }

    // The Auto-Convert sweep finds a .cbz that is really a 7z by its signature, the way it finds a
    // .cb7 by its name, and converts it where it is. A real .cbz isn't touched.
    #[tokio::test]
    async fn the_sweep_converts_a_cbz_that_is_really_a_7z_and_leaves_real_ones_alone() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let disguised = test_support::make_7z(&dir, "X-Factor Forever #004 (2010).cbz", &[("01.jpg", b"one"), ("02.jpg", b"two")]);
        let real = make_zip(&dir, "Real 001.cbz", &[("01.jpg", b"one")]);
        let real_bytes = fs::read(&real).unwrap();
        let db = Db::connect("sqlite::memory:", 1).await.unwrap();
        sqlx::query(r#"CREATE TABLE "SystemSetting" (key TEXT PRIMARY KEY, value TEXT)"#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Issue" (id TEXT PRIMARY KEY, "filePath" TEXT, "pageCount" INTEGER NOT NULL DEFAULT 0)"#)
            .execute(&db.pool).await.unwrap();
        for (id, file) in [("disguised", &disguised), ("real", &real)] {
            sqlx::query(r#"INSERT INTO "Issue" (id, "filePath") VALUES ($1, $2)"#)
                .bind(id).bind(file.to_string_lossy().to_string()).execute(&db.pool).await.unwrap();
        }

        let (converted, failed, details) = process_cbr_sweep(db.clone(), None).await.unwrap();

        assert_eq!((converted, failed), (1, 0), "{details}");
        assert!(is_zip_archive(&disguised), "a real .cbz now, under the same name");
        assert_eq!(list_image_entries(&disguised).unwrap().len(), 2);
        assert_eq!(fs::read(&real).unwrap(), real_bytes, "a real .cbz isn't repacked");
        let row: (String, i64) = sqlx::query_as(r#"SELECT "filePath", CAST("pageCount" AS INTEGER) FROM "Issue" WHERE id = 'disguised'"#)
            .fetch_one(&db.pool).await.unwrap();
        assert_eq!(row, (disguised.to_string_lossy().to_string(), 2));
        fs::remove_dir_all(&dir).ok();
    }

    // Unique temp files: both converters built their output at the one shared "X.cbz.tmp" - the
    // same name an embed of "X.cbz" used - so two writers targeting the same file truncated and
    // renamed each other's half-built archive.

    #[test]
    fn temp_sibling_is_unique_hidden_beside_the_target_and_never_a_comic_extension() {
        let target = Path::new("/lib/Marvel/Batman 001.cbz");
        let (a, b) = (temp_sibling(target, "embed"), temp_sibling(target, "embed"));
        assert_ne!(a, b, "every call gets its own temp file");
        assert_eq!(a.parent(), target.parent(), "same folder, so the final rename is atomic");
        let name = a.file_name().unwrap().to_string_lossy().to_string();
        assert!(name.starts_with(".Batman 001.cbz.embed-"), "{}", name);
        assert!(name.ends_with(".tmp"), "a scan picks files by extension: {}", name);

        // A very long comic name still leaves the temp name inside the 255-byte filename limit.
        let long = format!("{}.cbz", "Ä".repeat(150));
        let t = temp_sibling(Path::new(&long), "pages");
        let n = t.file_name().unwrap().to_string_lossy().len();
        assert!(n <= 255, "{} bytes", n);
    }

    // #301: a rewrite is renamed into place only while the file at the path is still the one it read.
    #[test]
    fn replace_if_unchanged_swaps_in_the_rewrite_only_over_the_file_it_read() {
        use std::time::{Duration, SystemTime};
        let dir = scratch_dir();
        let path = dir.join("Batman 001.cbz");
        let stamp = |p: &Path| FileStamp::of(&fs::metadata(p).unwrap());
        let rewrite = || {
            let tmp = temp_sibling(&path, "embed");
            fs::write(&tmp, b"rewrite").unwrap();
            tmp
        };
        let set_modified = |p: &Path, t: SystemTime| File::options().write(true).open(p).unwrap().set_modified(t).unwrap();

        // Unchanged: the rewrite replaces it.
        fs::write(&path, b"original").unwrap();
        let opened = stamp(&path);
        let tmp = rewrite();
        assert!(replace_if_unchanged(&tmp, &path, opened).unwrap());
        assert_eq!(fs::read(&path).unwrap(), b"rewrite");
        assert!(!tmp.exists());

        // The same size with another modified time (someone else's rewrite): left as it is.
        fs::write(&path, b"original").unwrap();
        let opened = stamp(&path);
        fs::write(&path, b"ORIGINAL").unwrap();
        set_modified(&path, SystemTime::now() + Duration::from_secs(3600));
        let tmp = rewrite();
        assert!(!replace_if_unchanged(&tmp, &path, opened).unwrap());
        assert_eq!(fs::read(&path).unwrap(), b"ORIGINAL");
        assert!(!tmp.exists(), "the temp file is removed");

        // Another size with the same modified time: left as it is.
        fs::write(&path, b"original").unwrap();
        let read = fs::metadata(&path).unwrap();
        fs::write(&path, b"a longer replacement").unwrap();
        set_modified(&path, read.modified().unwrap());
        let tmp = rewrite();
        assert!(!replace_if_unchanged(&tmp, &path, FileStamp::of(&read)).unwrap());
        assert_eq!(fs::read(&path).unwrap(), b"a longer replacement");
        assert!(!tmp.exists());

        // Gone (Standardize moved it): nothing is created at the old name.
        let opened = stamp(&path);
        fs::remove_file(&path).unwrap();
        let tmp = rewrite();
        assert!(!replace_if_unchanged(&tmp, &path, opened).unwrap());
        assert!(!path.exists(), "no copy at the old name");
        assert!(!tmp.exists());
        fs::remove_dir_all(&dir).ok();
    }

    fn names_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir).unwrap().filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string()).collect();
        names.sort();
        names
    }

    // #301: Standardize moved the archive while its pages were being removed.
    #[test]
    fn page_removal_never_leaves_a_copy_at_the_name_the_file_moved_from() {
        let dir = scratch_dir();
        let cbz = make_pages_cbz(&dir);
        let before = fs::read(&cbz).unwrap();
        let renamed = dir.join("Renamed #001.cbz");
        let to = renamed.clone();

        let err = test_support::changing_mid_rewrite(move |p| fs::rename(p, &to).unwrap(),
            || remove_pages_from_cbz(&cbz, &["page1.jpg".to_string()])).unwrap_err();

        assert!(err.to_string().contains("moved or changed"), "{err}");
        assert_eq!(names_in(&dir), vec!["Renamed #001.cbz"], "one file: no copy at the old name, no temp file");
        assert_eq!(fs::read(&renamed).unwrap(), before, "the moved original is untouched");
        fs::remove_dir_all(&dir).ok();
    }

    // #301: the same, while a cover was being added.
    #[test]
    fn cover_insert_never_leaves_a_copy_at_the_name_the_file_moved_from() {
        let dir = scratch_dir();
        let cbz = make_pages_cbz(&dir);
        let before = fs::read(&cbz).unwrap();
        let renamed = dir.join("Renamed #001.cbz");
        let to = renamed.clone();

        let err = test_support::changing_mid_rewrite(move |p| fs::rename(p, &to).unwrap(),
            || insert_cover_into_cbz(&cbz, b"uploaded cover bytes", "jpg")).unwrap_err();

        assert!(err.to_string().contains("moved or changed"), "{err}");
        assert_eq!(names_in(&dir), vec!["Renamed #001.cbz"], "one file: no copy at the old name, no temp file");
        assert_eq!(fs::read(&renamed).unwrap(), before, "the moved original is untouched");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn convert_cbr_to_cbz_never_touches_another_writers_temp_file() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = make_zip(&dir, "busy.cbr", &[("01.jpg", b"page one")]);
        let theirs = dir.join("busy.cbz.tmp");
        fs::write(&theirs, b"another writer's half-built archive").unwrap();

        let out = convert_cbr_to_cbz(&cbr).unwrap();

        assert_eq!(list_image_entries(&out).unwrap().len(), 1);
        assert_eq!(fs::read(&theirs).unwrap(), b"another writer's half-built archive", "the other writer's temp file is untouched");
        assert_eq!(tmp_leftovers(&dir), vec!["busy.cbz.tmp"], "no temp file of ours left behind");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn process_archive_never_touches_another_writers_temp_file() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        // A conversion (CBR → CBZ) and a repack (CBZ over itself) both target "<name>.cbz".
        let cbr = make_zip(&dir, "convert.cbr", &[("01.jpg", b"one")]);
        let cbz = make_zip(&dir, "repack.cbz", &[("01.jpg", b"one")]);
        for name in ["convert.cbz.tmp", "repack.cbz.tmp"] {
            fs::write(dir.join(name), b"another writer's half-built archive").unwrap();
        }

        process_archive(&cbr, false, 80.0).unwrap();
        process_archive(&cbz, false, 80.0).unwrap();

        for name in ["convert.cbz.tmp", "repack.cbz.tmp"] {
            assert_eq!(fs::read(dir.join(name)).unwrap(), b"another writer's half-built archive", "{} untouched", name);
        }
        let mut left = tmp_leftovers(&dir);
        left.sort();
        assert_eq!(left, vec!["convert.cbz.tmp", "repack.cbz.tmp"], "no temp file of ours left behind");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn converting_hardlinked_files_never_writes_into_the_seed() {
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        // A CBZ repack of a library file that shares its inode with a seeding file.
        let seed = make_zip(&dir, "seed.cbz", &[("a.jpg", b"one")]);
        let seed_bytes = fs::read(&seed).unwrap();
        let library = dir.join("library.cbz");
        fs::hard_link(&seed, &library).unwrap();
        process_archive(&library, false, 80.0).unwrap();
        assert_eq!(fs::read(&seed).unwrap(), seed_bytes, "the seed's bytes are untouched");
        assert_ne!(fs::read(&library).unwrap(), seed_bytes, "the library copy was rebuilt");

        // A CBR conversion of a hardlinked library file: the seed keeps its file.
        let seed_cbr = make_zip(&dir, "seed.cbr", &[("a.jpg", b"one")]);
        let seed_cbr_bytes = fs::read(&seed_cbr).unwrap();
        let library_cbr = dir.join("issue.cbr");
        fs::hard_link(&seed_cbr, &library_cbr).unwrap();
        convert_cbr_to_cbz(&library_cbr).unwrap();
        assert_eq!(fs::read(&seed_cbr).unwrap(), seed_cbr_bytes, "the seeding .cbr is untouched");
        let _ = fs::remove_dir_all(&dir);
    }

    // ==== Issue #189 follow-up (2026-07-26): uploaded issue covers embed as the archive's first
    // page. The entry name must sort FIRST under natural_cmp (the reader's ordering) no matter
    // what the archive already starts with; insertion reuses the removal safety posture
    // (temp + verify + atomic swap) and bumps ComicInfo's PageCount while dropping the stale
    // <Pages> table.

    #[test]
    fn cover_entry_name_sorts_before_first_under_natural_cmp() {
        let n = cover_entry_name(Some("page1.jpg"), "jpg");
        assert_eq!(natural_cmp(&n, "page1.jpg"), std::cmp::Ordering::Less);
        assert!(n.ends_with(".jpg"));
        // An archive already starting at 000 forces an escape prefix.
        let n = cover_entry_name(Some("000.jpg"), "jpg");
        assert_eq!(natural_cmp(&n, "000.jpg"), std::cmp::Ordering::Less);
        // Even a pathological '!'-prefixed first entry stays beatable.
        let n = cover_entry_name(Some("!000.jpg"), "png");
        assert_eq!(natural_cmp(&n, "!000.jpg"), std::cmp::Ordering::Less);
        assert!(n.ends_with(".png"));
        // Empty archive: any sane default works.
        assert!(cover_entry_name(None, "jpg").ends_with(".jpg"));
    }

    #[test]
    fn insert_cover_into_cbz_lands_first_and_adjusts_comicinfo() {
        let dir = scratch_dir();
        let cbz = make_pages_cbz(&dir); // page1..page4 + ComicInfo (PageCount 4, Pages table, Notes)
        let (entry, new_count) = insert_cover_into_cbz(&cbz, b"uploaded cover bytes", "jpg").unwrap();
        assert_eq!(new_count, 5);
        let images = list_image_entries(&cbz).unwrap();
        assert_eq!(images.len(), 5);
        assert_eq!(images[0], entry, "cover entry must be the reader's page 0");
        let f = File::open(&cbz).unwrap();
        let mut z = zip::ZipArchive::new(f).unwrap();
        let mut xml = String::new();
        use std::io::Read;
        z.by_name("ComicInfo.xml").unwrap().read_to_string(&mut xml).unwrap();
        assert!(xml.contains("<PageCount>5</PageCount>"), "PageCount must follow the insert: {}", xml);
        assert!(!xml.contains("<Pages"), "stale page table must be dropped: {}", xml);
        assert!(xml.contains("keep me"), "unrelated ComicInfo content must survive");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn insert_cover_into_cbz_beats_an_existing_000_page() {
        let dir = scratch_dir();
        let cbz = make_zip(&dir, "zeros.cbz", &[("000.jpg", b"old cover"), ("001.jpg", b"page")]);
        let (entry, new_count) = insert_cover_into_cbz(&cbz, b"new cover", "jpg").unwrap();
        assert_eq!(new_count, 3);
        assert_eq!(list_image_entries(&cbz).unwrap()[0], entry);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn insert_cover_into_archive_on_zip_in_disguise_rewrites_in_place() {
        let dir = scratch_dir();
        // A .cbr that is really a zip (the signature, not the extension, decides the path).
        let lying = make_zip(&dir, "lying_insert.cbr", &[("01.jpg", b"page one")]);
        let (final_path, entry, new_count) = insert_cover_into_archive(&lying, b"cover", "jpg").unwrap();
        assert_eq!(final_path, lying, "zip-in-disguise rewrites in place, no repack");
        assert_eq!(new_count, 2);
        assert_eq!(list_image_entries(&lying).unwrap()[0], entry);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn find_matching_pages_matches_by_content_not_name_with_reader_indices() {
        let dir = scratch_dir();
        let credit: &[u8] = b"scan group credit page bytes";
        let source = make_zip(&dir, "src.cbz", &[("credit.jpg", credit), ("page1.jpg", b"story page one")]);
        let (hash, size) = hash_archive_entry(&source, "credit.jpg").unwrap();

        // Candidate: identical bytes under a DIFFERENT name, sorted after two story pages —
        // reader index must be 2. A same-size decoy must NOT match (hash discriminates).
        let cand = make_zip(&dir, "ch2.cbz", &[
            ("01.jpg", b"chapter two page one"),
            ("02.jpg", b"chapter two page two!!!!!!!!"), // same length as credit, different bytes
            ("zz_credits.jpg", credit),
            ("ComicInfo.xml", b"<ComicInfo/>"),
        ]);
        assert_eq!(cand, dir.join("ch2.cbz"));
        let matches = find_matching_pages_in_cbz(&cand, &hash, size).unwrap();
        assert_eq!(matches, vec![("zz_credits.jpg".to_string(), 2)]);

        // A candidate with no identical page yields nothing.
        let clean = make_zip(&dir, "ch3.cbz", &[("01.jpg", b"different content entirely")]);
        assert!(find_matching_pages_in_cbz(&clean, &hash, size).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn hash_archive_entry_reads_zip_and_7z_sources() {
        let dir = scratch_dir();
        let source = make_zip(&dir, "src.cbz", &[("credit.jpg", b"the page")]);
        let (zip_hash, zip_size) = hash_archive_entry(&source, "credit.jpg").unwrap();
        assert_eq!(zip_size, 8);
        assert_eq!(zip_hash.len(), 64, "sha256 hex");
        assert!(hash_archive_entry(&source, "nope.jpg").is_err());

        // 7z source (the reader fixture) — the sweep's source page may live in any format.
        let (h7, s7) = hash_archive_entry(&reader_sevenz_fixture(), "01.png").unwrap();
        assert_eq!(h7.len(), 64);
        assert!(s7 > 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn is_zip_archive_judges_by_signature_not_extension() {
        use std::io::Write;
        let dir = scratch_dir();
        // A "cbr" that is really a zip (the classic lying extension) IS sweepable.
        let lying = make_zip(&dir, "lying.cbr", &[("01.jpg", b"x")]);
        assert!(is_zip_archive(&lying));
        // A real RAR signature is not.
        let real_rar = dir.join("real.cbr");
        let mut f = File::create(&real_rar).unwrap();
        f.write_all(b"Rar!\x1a\x07\x00").unwrap();
        drop(f);
        assert!(!is_zip_archive(&real_rar));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_pages_from_rar_repacks_as_cbz() {
        if !test_support::unrar_or_skip() { return; }
        // OMNIBUS_CACHE_DIR steers extraction temp; default /config/cache doesn't exist on dev boxes.
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());

        let dir = scratch_dir();
        let cbr = dir.join("pages_probe.cbr");
        fs::copy(reader_rar_fixture(), &cbr).unwrap();

        let (final_path, remaining) = remove_pages_from_archive(&cbr, &["10.png".to_string()]).unwrap();
        assert_eq!(final_path, dir.join("pages_probe.cbz"));
        assert_eq!(remaining, 2);
        assert!(!cbr.exists(), "original .cbr retired");

        let mut archive = zip::ZipArchive::new(File::open(&final_path).unwrap()).unwrap();
        assert_eq!(sorted_image_entries(&mut archive), vec!["01.png", "02.png"]);
        let _ = fs::remove_dir_all(&dir);
    }

    // #282: these walk their extraction folder from their own blocking thread. On rayon's shared pool,
    // a busy pool (another conversion's page jobs) failed them with "rayon thread-pool too busy".

    #[test]
    fn a_cbr_converts_while_the_pool_is_busy() {
        if !test_support::unrar_or_skip() { return; }
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = dir.join("busy_convert.cbr");
        fs::copy(reader_rar_fixture(), &cbr).unwrap();

        let cbz = crate::walk::test_support::busy_pool(|| convert_cbr_to_cbz(&cbr)).expect("a busy pool doesn't fail the conversion");
        let mut archive = zip::ZipArchive::new(File::open(&cbz).unwrap()).unwrap();
        assert_eq!(sorted_image_entries(&mut archive), vec!["01.png", "02.png", "10.png"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pages_come_out_of_a_cbr_while_the_pool_is_busy() {
        if !test_support::unrar_or_skip() { return; }
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = dir.join("busy_pages.cbr");
        fs::copy(reader_rar_fixture(), &cbr).unwrap();

        let (final_path, remaining) = crate::walk::test_support::busy_pool(|| remove_pages_from_archive(&cbr, &["10.png".to_string()]))
            .expect("a busy pool doesn't fail the page removal");
        assert_eq!(remaining, 2);
        let mut archive = zip::ZipArchive::new(File::open(&final_path).unwrap()).unwrap();
        assert_eq!(sorted_image_entries(&mut archive), vec!["01.png", "02.png"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn first_image_in_listing_picks_first_natural_page_and_skips_junk() {
        // Out of order, with a non-image, macOS junk, and an AppleDouble sidecar mixed in.
        let listing = "page10.jpg\nComicInfo.xml\npage2.jpg\n__MACOSX/page1.jpg\n._page1.jpg\npage1.jpg\n";
        // Natural sort puts page1 before page2 before page10; junk/non-images are filtered out.
        assert_eq!(first_image_in_listing(listing).as_deref(), Some("page1.jpg"));

        // CRLF line endings (unrar on Windows) are trimmed.
        assert_eq!(first_image_in_listing("b.png\r\na.png\r\n").as_deref(), Some("a.png"));

        // No image pages → None (caller returns "no cover" rather than falling back).
        assert_eq!(first_image_in_listing("ComicInfo.xml\nnotes.txt\n"), None);
        assert_eq!(first_image_in_listing(""), None);
    }

    #[test]
    fn extract_page_webp_resolves_entry_and_encodes() {
        use std::io::{Cursor, Write};
        // Build an in-memory cbz: a junk entry + a 2000x100 page.
        let mut zip_buf: Vec<u8> = Vec::new();
        {
            let mut zw = ZipWriter::new(Cursor::new(&mut zip_buf));
            let opts: SimpleFileOptions = SimpleFileOptions::default();
            let img = DynamicImage::ImageRgb8(image::RgbImage::from_pixel(2000, 100, image::Rgb([200, 10, 10])));
            let mut png: Vec<u8> = Vec::new();
            img.write_to(&mut Cursor::new(&mut png), image::ImageOutputFormat::Png).unwrap();
            zw.start_file("ComicInfo.xml", opts).unwrap();
            zw.write_all(b"<ComicInfo/>").unwrap();
            zw.start_file("page1.png", opts).unwrap();
            zw.write_all(&png).unwrap();
            zw.finish().unwrap();
        }

        let is_webp = |b: &[u8]| b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP";
        let dir = std::env::temp_dir().join(format!("omnibus_page_webp_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cbz = dir.join("book.cbz");
        fs::write(&cbz, &zip_buf).unwrap();

        // Exact name → valid WebP.
        let out = extract_page_webp(&cbz, "page1.png", 1600, 80.0).unwrap().unwrap();
        assert!(is_webp(&out), "expected a WebP payload");

        // Basename fallback (a path prefix that isn't a real entry still resolves by file name).
        let out2 = extract_page_webp(&cbz, "some/dir/page1.png", 1600, 80.0).unwrap();
        assert!(out2.is_some());

        // Unknown entry → None (not an error).
        let out3 = extract_page_webp(&cbz, "nope.png", 1600, 80.0).unwrap();
        assert!(out3.is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_page_index_webp_sorts_filters_and_bounds_like_the_opds_route() {
        use std::io::{Cursor, Write};
        // Pages written out of order, plus macOS junk, a directory entry, and a non-image —
        // exactly the noise the Node OPDS route filters before indexing.
        let mut png1: Vec<u8> = Vec::new();
        DynamicImage::ImageRgb8(image::RgbImage::from_pixel(2000, 100, image::Rgb([10, 200, 10])))
            .write_to(&mut Cursor::new(&mut png1), image::ImageOutputFormat::Png).unwrap();
        let mut png2: Vec<u8> = Vec::new();
        DynamicImage::ImageRgb8(image::RgbImage::from_pixel(50, 50, image::Rgb([10, 10, 200])))
            .write_to(&mut Cursor::new(&mut png2), image::ImageOutputFormat::Png).unwrap();

        let mut zip_buf: Vec<u8> = Vec::new();
        {
            let mut zw = ZipWriter::new(Cursor::new(&mut zip_buf));
            let opts: SimpleFileOptions = SimpleFileOptions::default();
            zw.start_file("page10.png", opts).unwrap();
            zw.write_all(&png2).unwrap();
            zw.start_file("ComicInfo.xml", opts).unwrap();
            zw.write_all(b"<ComicInfo/>").unwrap();
            zw.start_file("__MACOSX/page0.png", opts).unwrap();
            zw.write_all(&png2).unwrap();
            zw.add_directory("scans/", opts).unwrap();
            zw.start_file("page2.png", opts).unwrap();
            zw.write_all(&png1).unwrap();
            zw.finish().unwrap();
        }

        // Natural order after filtering: [page2.png, page10.png].
        let mut archive = zip::ZipArchive::new(Cursor::new(&zip_buf)).unwrap();
        assert_eq!(sorted_image_entries(&mut archive), vec!["page2.png", "page10.png"]);

        let is_webp = |b: &[u8]| b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP";

        // Index 0 → page2 (the 2000px one), resized down to 1600 wide.
        let out = extract_page_index_webp_from_reader(Cursor::new(&zip_buf), 0, 1600, 80.0).unwrap().unwrap();
        assert!(is_webp(&out), "expected a WebP payload");

        // Index 1 → page10 (50px, under max_width so never enlarged).
        let out1 = extract_page_index_webp_from_reader(Cursor::new(&zip_buf), 1, 1600, 80.0).unwrap().unwrap();
        assert!(is_webp(&out1));
        assert!(out1.len() < out.len(), "the 50px page should encode smaller than the 1600px page");

        // Out of bounds → None (the route serves 404, matching the Node bounds check).
        assert!(extract_page_index_webp_from_reader(Cursor::new(&zip_buf), 2, 1600, 80.0).unwrap().is_none());
    }

    #[test]
    fn count_zip_pages_counts_filtered_images_only() {
        use std::io::{Cursor, Write};
        let mut zip_buf: Vec<u8> = Vec::new();
        {
            let mut zw = ZipWriter::new(Cursor::new(&mut zip_buf));
            let opts: SimpleFileOptions = SimpleFileOptions::default();
            zw.start_file("page1.jpg", opts).unwrap();
            zw.write_all(b"a").unwrap();
            zw.start_file("sub/page2.PNG", opts).unwrap();
            zw.write_all(b"b").unwrap();
            zw.start_file("ComicInfo.xml", opts).unwrap();
            zw.write_all(b"<ComicInfo/>").unwrap();
            zw.start_file("__MACOSX/page1.jpg", opts).unwrap();
            zw.write_all(b"junk").unwrap();
            zw.add_directory("scans/", opts).unwrap();
            zw.finish().unwrap();
        }
        let work = std::env::temp_dir().join(format!("omnibus_count_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&work).unwrap();
        let cbz = work.join("book.cbz");
        fs::write(&cbz, &zip_buf).unwrap();

        assert_eq!(count_zip_pages(&cbz), Some(2));

        // Not a zip → None (unknown), never a misleading 0.
        let rar = work.join("book.cbr");
        fs::write(&rar, b"Rar!\x1a\x07\x00junk").unwrap();
        assert_eq!(count_zip_pages(&rar), None);
        assert_eq!(count_zip_pages(&work.join("missing.cbz")), None);

        fs::remove_dir_all(&work).unwrap();
    }

    #[test]
    fn magic_fix_decisions_match_the_node_importer() {
        // Signature detection: Rar! → .cbr, PK zip header → .cbz, anything else → no opinion.
        assert_eq!(magic_true_ext(&[0x52, 0x61, 0x72, 0x21]), Some(".cbr"));
        assert_eq!(magic_true_ext(&[0x50, 0x4B, 0x03, 0x04]), Some(".cbz"));
        assert_eq!(magic_true_ext(&[0x50, 0x4B]), None); // too short
        assert_eq!(magic_true_ext(b"\x89PNG"), None);
        // #276: 7z → .cb7, from the 8 bytes a signature read gives.
        assert_eq!(magic_true_ext(&[0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C, 0x00, 0x04]), Some(".cb7"));
        assert_eq!(magic_true_ext(&[0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x00, 0x00]), Some(".cbr"));

        // Rename only flips between the zip and rar families, and a 7z out of a zip name.
        assert!(should_fix_ext(".cbz", ".cbr"));
        assert!(should_fix_ext(".zip", ".cbr"));
        assert!(should_fix_ext(".cbr", ".cbz"));
        assert!(should_fix_ext(".rar", ".cbz"));
        assert!(should_fix_ext(".cbz", ".cb7"));
        assert!(should_fix_ext(".zip", ".cb7"));
        assert!(!should_fix_ext(".cbz", ".cbz")); // already correct
        assert!(!should_fix_ext(".epub", ".cbz")); // outside both families
        assert!(!should_fix_ext(".cb7", ".cbz"));
        assert!(!should_fix_ext(".cbr", ".cb7")); // a RAR name: the converter reads it by its signature
    }

    #[test]
    fn nested_archives_are_listed_and_extracted_with_flatten_collision_and_magic_fix() {
        use std::io::{Cursor, Write};

        // A minimal real zip to use as the nested archives' content (so magic-fix sees "PK").
        let mut inner_zip: Vec<u8> = Vec::new();
        {
            let mut zw = ZipWriter::new(Cursor::new(&mut inner_zip));
            let opts: SimpleFileOptions = SimpleFileOptions::default();
            zw.start_file("page1.jpg", opts).unwrap();
            zw.write_all(b"fake image bytes").unwrap();
            zw.finish().unwrap();
        }

        // The batch pack: two nested comics (one under a folder, one with a lying .cbr extension),
        // plus junk the importer must ignore (a directory, a loose image, an nfo).
        let mut pack: Vec<u8> = Vec::new();
        {
            let mut zw = ZipWriter::new(Cursor::new(&mut pack));
            let opts: SimpleFileOptions = SimpleFileOptions::default();
            zw.add_directory("scans/", opts).unwrap();
            zw.start_file("pack/Inner One.cbz", opts).unwrap();
            zw.write_all(&inner_zip).unwrap();
            zw.start_file("Disguised.cbr", opts).unwrap(); // PK bytes → should become .cbz on disk
            zw.write_all(&inner_zip).unwrap();
            zw.start_file("cover.jpg", opts).unwrap();
            zw.write_all(b"not an archive").unwrap();
            zw.start_file("release.nfo", opts).unwrap();
            zw.write_all(b"junk").unwrap();
            zw.finish().unwrap();
        }

        let work = std::env::temp_dir().join(format!("omnibus_nested_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&work).unwrap();
        let pack_path = work.join("batch.zip");
        fs::write(&pack_path, &pack).unwrap();
        let dest = work.join("watched");

        // Listing: exactly the two nested comics, junk filtered.
        let listed = list_nested_archives(&pack_path).unwrap();
        assert_eq!(listed, vec!["pack/Inner One.cbz", "Disguised.cbr"]);

        // Pre-create a collision for the flattened first entry.
        fs::create_dir_all(&dest).unwrap();
        fs::write(dest.join("Inner One.cbz"), b"pre-existing").unwrap();

        let written = extract_nested_archives(&pack_path, &dest).unwrap();
        assert_eq!(written.len(), 2);

        // Collision → " (copy 1)" (beta.023: a timestamp prefix went into the name, where the parser read
        // it as part of the series), original untouched; content is the real nested bytes.
        let first_name = written[0].file_name().unwrap().to_string_lossy().to_string();
        assert_eq!(first_name, "Inner One (copy 1).cbz");
        assert_eq!(fs::read(dest.join("Inner One.cbz")).unwrap(), b"pre-existing");
        assert_eq!(fs::read(&written[0]).unwrap(), inner_zip);

        // The lying .cbr (PK bytes) was renamed to .cbz by the magic fix.
        assert_eq!(written[1].file_name().unwrap().to_string_lossy(), "Disguised.cbz");
        assert!(written[1].exists());
        assert!(!dest.join("Disguised.cbr").exists());

        fs::remove_dir_all(&work).unwrap();
    }

    // ==== The magic fix never replaces a file: "X.cbr" that is really a ZIP, beside a real "X.cbz",
    // was renamed over it (fs::rename replaces an existing file on Linux and Windows alike), and a
    // batch pack holding both names lost one of them in the watched folder. The corrected file takes
    // " (copy N)" instead - the importer's fixMagicNumberSync rule, and /unmatched's.

    #[test]
    fn copy_names_keep_the_extension_last_like_the_upload_route() {
        let name = |s: &str, n: u32| copy_name(std::ffi::OsStr::new(s), n).to_string_lossy().to_string();
        assert_eq!(name("Saga 054 (2018) (Digital).cbz", 1), "Saga 054 (2018) (Digital) (copy 1).cbz");
        assert_eq!(name("Batman 001.cbz", 12), "Batman 001 (copy 12).cbz");
        assert_eq!(name("archive.tar.gz", 1), "archive.tar (copy 1).gz");
        assert_eq!(name("README", 2), "README (copy 2)");
        assert_eq!(name(".hidden", 1), ".hidden (copy 1)");
    }

    fn magic_fix_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("omnibus_magic_fix_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn magic_fix_keeps_the_file_that_already_has_the_corrected_name() {
        let dir = magic_fix_dir();
        let disguised = stored_zip(&[("page1.jpg", b"the disguised one")]);
        fs::write(dir.join("X.cbr"), &disguised).unwrap();
        fs::write(dir.join("X.cbz"), b"the real one").unwrap();

        let fixed = fix_magic_extension(&dir.join("X.cbr"));

        assert_eq!(fixed, dir.join("X (copy 1).cbz"), "the corrected file sits beside the one already there");
        assert_eq!(fs::read(dir.join("X.cbz")).unwrap(), b"the real one", "the file already there is untouched");
        assert_eq!(fs::read(&fixed).unwrap(), disguised);
        assert!(!dir.join("X.cbr").exists(), "the lying name is gone");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn magic_fix_takes_the_next_free_copy_number() {
        let dir = magic_fix_dir();
        let disguised = stored_zip(&[("page1.jpg", b"the disguised one")]);
        fs::write(dir.join("X.cbr"), &disguised).unwrap();
        fs::write(dir.join("X.cbz"), b"the first").unwrap();
        fs::write(dir.join("X (copy 1).cbz"), b"the second").unwrap();

        let fixed = fix_magic_extension(&dir.join("X.cbr"));

        assert_eq!(fixed, dir.join("X (copy 2).cbz"));
        assert_eq!(fs::read(dir.join("X.cbz")).unwrap(), b"the first");
        assert_eq!(fs::read(dir.join("X (copy 1).cbz")).unwrap(), b"the second");
        assert_eq!(fs::read(&fixed).unwrap(), disguised);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn magic_fix_counts_a_folder_at_the_corrected_name_as_taken() {
        let dir = magic_fix_dir();
        let disguised = stored_zip(&[("page1.jpg", b"the disguised one")]);
        fs::write(dir.join("X.cbr"), &disguised).unwrap();
        fs::create_dir(dir.join("X.cbz")).unwrap();

        let fixed = fix_magic_extension(&dir.join("X.cbr"));

        assert_eq!(fixed, dir.join("X (copy 1).cbz"));
        assert!(dir.join("X.cbz").is_dir(), "the folder is left alone");
        assert_eq!(fs::read(&fixed).unwrap(), disguised);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn nested_pack_holding_both_names_keeps_both_comics() {
        // The real "X.cbz" lands first; "X.cbr" (ZIP bytes) lands under its own free name, then the
        // magic fix corrects it to "X.cbz" - the name the first one already has.
        let real = stored_zip(&[("page1.jpg", b"the real one")]);
        let disguised = stored_zip(&[("page1.jpg", b"the disguised one")]);
        let pack = stored_zip(&[("X.cbz", real.as_slice()), ("X.cbr", disguised.as_slice())]);

        let work = magic_fix_dir();
        let pack_path = work.join("batch.zip");
        fs::write(&pack_path, &pack).unwrap();
        let dest = work.join("watched");

        let written = extract_nested_archives(&pack_path, &dest).unwrap();

        assert_eq!(written, vec![dest.join("X.cbz"), dest.join("X (copy 1).cbz")]);
        assert_eq!(fs::read(dest.join("X.cbz")).unwrap(), real, "the real one is not replaced");
        assert_eq!(fs::read(dest.join("X (copy 1).cbz")).unwrap(), disguised);
        assert!(!dest.join("X.cbr").exists());
        fs::remove_dir_all(&work).unwrap();
    }

    // beta.023: two comics of a pack that flatten to one name - the same file name in two of the pack's
    // folders - are both kept, the second as " (copy 1)". It took a timestamp prefix, which went into
    // the name the watched folder's parser reads ("1733692800123_Batman 001.cbz").
    #[test]
    fn nested_pack_with_one_name_in_two_folders_keeps_both_as_copy() {
        let first = stored_zip(&[("page1.jpg", b"the first")]);
        let second = stored_zip(&[("page1.jpg", b"the second")]);
        let pack = stored_zip(&[("a/Batman 001.cbz", first.as_slice()), ("b/Batman 001.cbz", second.as_slice())]);

        let work = magic_fix_dir();
        let pack_path = work.join("batch.zip");
        fs::write(&pack_path, &pack).unwrap();
        let dest = work.join("watched");

        let written = extract_nested_archives(&pack_path, &dest).unwrap();

        assert_eq!(written, vec![dest.join("Batman 001.cbz"), dest.join("Batman 001 (copy 1).cbz")]);
        assert_eq!(fs::read(dest.join("Batman 001.cbz")).unwrap(), first);
        assert_eq!(fs::read(dest.join("Batman 001 (copy 1).cbz")).unwrap(), second);
        fs::remove_dir_all(&work).unwrap();
    }

    // ==== Issue #174: RAR packs (the common Usenet/scene container) must be batch-split like ZIPs.
    // Fixture: tests/fixtures/nested_pack.cbr — a real RAR holding "Comic A 001.cbz",
    // "sub/Comic B 002.cbz" (nested folder → tests flattening), "Comic C 003.cbr" (ZIP bytes in
    // disguise → tests the magic fix), and "notes.txt" junk. Skips when unrar isn't on PATH
    // (CI installs it; the Docker image ships it).

    fn rar_fixture() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/nested_pack.cbr")
    }

    #[test]
    fn rar_pack_nested_archives_are_listed() {
        if !test_support::unrar_or_skip() { return; }

        let listed = list_nested_archives(&rar_fixture()).unwrap();
        assert_eq!(listed.len(), 3, "expected the 3 nested comics, got {:?}", listed);
        assert!(listed.iter().any(|n| n.ends_with("Comic A 001.cbz")), "{:?}", listed);
        // unrar lists nested paths with the platform separator — accept either.
        assert!(listed.iter().any(|n| n.ends_with("Comic B 002.cbz")), "{:?}", listed);
        assert!(listed.iter().any(|n| n.ends_with("Comic C 003.cbr")), "{:?}", listed);
        assert!(listed.iter().all(|n| !n.contains("notes.txt")), "junk must be filtered: {:?}", listed);
    }

    // ==== Native RAR page reading: the reader/OPDS paths must list, count, and extract pages from
    // an unconverted .cbr. Fixture: tests/fixtures/reader_pages.cbr — a real RAR holding three real
    // 1x1 PNGs named 01.png / 02.png / 10.png (10 sorting after 2 proves natural order). Skips when
    // unrar isn't on PATH (CI installs it; the Docker image ships it).

    fn reader_rar_fixture() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/reader_pages.cbr")
    }

    #[test]
    fn rar_pages_list_and_count_in_natural_order() {
        if !test_support::unrar_or_skip() { return; }

        let pages = list_image_entries(&reader_rar_fixture()).unwrap();
        assert_eq!(pages, vec!["01.png", "02.png", "10.png"]);
        assert_eq!(count_archive_pages(&reader_rar_fixture()), Some(3));

        // The ComicInfo fixture carries metadata alongside its single page — non-image entries
        // must not count as pages (an inflated pse:count would break OPDS-PSE clients).
        let with_xml = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/comicinfo_pack.cbr");
        assert_eq!(count_archive_pages(&with_xml), Some(1));
    }

    #[test]
    fn rar_page_extraction_by_index_and_entry() {
        if !test_support::unrar_or_skip() { return; }

        // OPDS-PSE index addressing: natural-sort position 2 = "10.png".
        let by_index = extract_page_index_webp(&reader_rar_fixture(), 2, 100, 80.0).unwrap();
        let bytes = by_index.expect("page index 2 must resolve");
        assert_eq!(&bytes[..4], b"RIFF", "reader pages are WebP-encoded");

        // Web-reader entry addressing.
        assert!(extract_page_webp(&reader_rar_fixture(), "02.png", 100, 80.0).unwrap().is_some());

        // Misses map to None (the Node routes turn that into a 404, not a 500).
        assert!(extract_page_index_webp(&reader_rar_fixture(), 99, 100, 80.0).unwrap().is_none());
        assert!(extract_page_webp(&reader_rar_fixture(), "nope.png", 100, 80.0).unwrap().is_none());
    }

    // ==== Native 7z (.cb7) page reading — the .cb7 twins of the RAR fixtures, same entry contents
    // (built by tests/fixtures/make_cb7_fixtures.py). NO skip guard: sevenz-rust2 is pure Rust, so
    // these run in CI and locally without any external binary — unlike the unrar-gated RAR tests.

    fn reader_sevenz_fixture() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/reader_pages.cb7")
    }

    #[test]
    fn sevenz_pages_list_and_count_in_natural_order() {
        let pages = list_image_entries(&reader_sevenz_fixture()).unwrap();
        assert_eq!(pages, vec!["01.png", "02.png", "10.png"]);
        assert_eq!(count_archive_pages(&reader_sevenz_fixture()), Some(3));

        // Non-image entries (ComicInfo.xml) must not inflate pse:count.
        let with_xml = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/comicinfo_pack.cb7");
        assert_eq!(count_archive_pages(&with_xml), Some(1));
    }

    #[test]
    fn sevenz_page_extraction_by_index_and_entry() {
        // OPDS-PSE index addressing: natural-sort position 2 = "10.png".
        let by_index = extract_page_index_webp(&reader_sevenz_fixture(), 2, 100, 80.0).unwrap();
        let bytes = by_index.expect("page index 2 must resolve");
        assert_eq!(&bytes[..4], b"RIFF", "reader pages are WebP-encoded");

        // Web-reader entry addressing.
        assert!(extract_page_webp(&reader_sevenz_fixture(), "02.png", 100, 80.0).unwrap().is_some());

        // Misses map to None (the Node routes turn that into a 404, not a 500).
        assert!(extract_page_index_webp(&reader_sevenz_fixture(), 99, 100, 80.0).unwrap().is_none());
        assert!(extract_page_webp(&reader_sevenz_fixture(), "nope.png", 100, 80.0).unwrap().is_none());
    }

    #[test]
    fn sevenz_signature_is_distinct_from_zip_and_rar() {
        assert!(is_7z_signature(&[0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C, 0x00, 0x04]));
        assert!(!is_7z_signature(&[0x50, 0x4B, 0x03, 0x04])); // PK (zip)
        assert!(!is_7z_signature(&[0x52, 0x61, 0x72, 0x21])); // Rar!
        assert!(!is_7z_signature(&[0x37, 0x7A])); // too short to decide
    }

    #[test]
    fn rar_pack_nested_archives_extract_flatten_and_magic_fix() {
        if !test_support::unrar_or_skip() { return; }

        let work = std::env::temp_dir().join(format!("omnibus_rar_nested_{}", uuid::Uuid::new_v4()));
        let dest = work.join("watched");

        let written = extract_nested_archives(&rar_fixture(), &dest).unwrap();
        assert_eq!(written.len(), 3, "expected 3 extracted comics, got {:?}", written);

        // Flattened out of the RAR's sub/ folder, straight into dest.
        assert!(dest.join("Comic A 001.cbz").exists());
        assert!(dest.join("Comic B 002.cbz").exists());
        // The lying .cbr (ZIP bytes) was renamed to .cbz by the magic fix.
        assert!(dest.join("Comic C 003.cbz").exists());
        assert!(!dest.join("Comic C 003.cbr").exists());
        // Junk never lands in the watched folder.
        assert!(!dest.join("notes.txt").exists());

        // Each extracted comic is a readable zip with its page intact.
        let bytes = fs::read(dest.join("Comic B 002.cbz")).unwrap();
        assert!(is_zip_signature(&bytes[..4.min(bytes.len())]));

        fs::remove_dir_all(&work).unwrap();
    }

    // beta.023: a RAR pack's comic whose name the watched folder already has lands beside it as
    // " (copy 1)", the file there untouched (a timestamp prefix before).
    #[test]
    fn rar_pack_comic_with_a_taken_name_lands_as_copy() {
        if !test_support::unrar_or_skip() { return; }

        let work = std::env::temp_dir().join(format!("omnibus_rar_nested_{}", uuid::Uuid::new_v4()));
        let dest = work.join("watched");
        fs::create_dir_all(&dest).unwrap();
        fs::write(dest.join("Comic A 001.cbz"), b"already there").unwrap();

        let written = extract_nested_archives(&rar_fixture(), &dest).unwrap();

        assert!(written.contains(&dest.join("Comic A 001 (copy 1).cbz")), "{:?}", written);
        assert_eq!(fs::read(dest.join("Comic A 001.cbz")).unwrap(), b"already there");
        let bytes = fs::read(dest.join("Comic A 001 (copy 1).cbz")).unwrap();
        assert!(is_zip_signature(&bytes[..4.min(bytes.len())]));
        fs::remove_dir_all(&work).unwrap();
    }

    // ==== beta.028: a RAR unrar calls damaged, though every page came out, converts - and its
    // original is kept beside the CBZ under a hidden name, never deleted. Fixture:
    // tests/fixtures/damaged_extra.cbr = reader_pages.cbr's three pages + a stored notes.txt whose
    // checksum is broken (make_damaged_rar_fixture.py): unrar extracts the pages and exits 3.

    fn damaged_rar_fixture() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/damaged_extra.cbr")
    }

    /// The hidden "<name>.original-..." files in `dir`.
    fn kept_originals(dir: &Path) -> Vec<std::path::PathBuf> {
        let mut kept: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.file_name().unwrap().to_string_lossy().contains(".original-"))
            .collect();
        kept.sort();
        kept
    }

    #[test]
    fn a_kept_original_is_hidden_and_never_a_comic_name() {
        let kept = kept_original_path(Path::new("/lib/Batman/Batman 001.cbr"));
        let name = kept.file_name().unwrap().to_string_lossy().to_string();
        assert_eq!(kept.parent(), Some(Path::new("/lib/Batman")));
        let token = name.strip_prefix(".Batman 001.cbr.original-").expect(&name);
        assert_eq!(token.len(), 12);
        assert!(token.chars().all(|c| c.is_ascii_hexdigit()), "{}", name);
        let ext = kept.extension().unwrap().to_string_lossy().to_lowercase();
        assert!(!["cbz", "cbr", "zip", "rar", "cb7", "epub", "tmp"].contains(&ext.as_str()), "{}", name);
        assert_ne!(kept_original_path(Path::new("/lib/a.cbr")), kept_original_path(Path::new("/lib/a.cbr")), "each keep gets its own name");

        let long = format!("{}.cbr", "é".repeat(200));
        let kept_long = kept_original_path(&Path::new("/lib").join(&long));
        assert!(kept_long.file_name().unwrap().len() <= 255);
    }

    #[test]
    fn a_damaged_cbr_converts_and_keeps_its_original_hidden() {
        if !test_support::unrar_or_skip() { return; }
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = dir.join("Damaged 001.cbr");
        fs::copy(damaged_rar_fixture(), &cbr).unwrap();

        let cbz = convert_cbr_to_cbz(&cbr).expect("every page came out, so it converts");
        assert_eq!(cbz, dir.join("Damaged 001.cbz"));
        let mut archive = zip::ZipArchive::new(File::open(&cbz).unwrap()).unwrap();
        assert_eq!(sorted_image_entries(&mut archive), vec!["01.png", "02.png", "10.png"]);

        assert!(!cbr.exists(), "the original's own name is free: a scan sees only the CBZ");
        let kept = kept_originals(&dir);
        assert_eq!(kept.len(), 1, "{:?}", kept);
        assert!(kept[0].file_name().unwrap().to_string_lossy().starts_with(".Damaged 001.cbr.original-"));
        assert_eq!(fs::read(&kept[0]).unwrap(), fs::read(damaged_rar_fixture()).unwrap(), "the original, byte for byte");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_clean_cbr_conversion_keeps_nothing_aside() {
        if !test_support::unrar_or_skip() { return; }
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = dir.join("Clean 001.cbr");
        fs::copy(reader_rar_fixture(), &cbr).unwrap();

        convert_cbr_to_cbz(&cbr).unwrap();
        assert!(!cbr.exists());
        assert_eq!(kept_originals(&dir), Vec::<std::path::PathBuf>::new());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_damaged_rar_wearing_a_cbz_name_is_rebuilt_and_still_kept() {
        if !test_support::unrar_or_skip() { return; }
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let wearing = dir.join("Wearing 001.cbz");
        fs::copy(damaged_rar_fixture(), &wearing).unwrap();

        let out = convert_cbr_to_cbz(&wearing).unwrap();
        assert_eq!(out, wearing, "rebuilt under its own name");
        assert!(is_zip_signature(&read_file_signature(&wearing)), "the name now holds a real ZIP");
        let kept = kept_originals(&dir);
        assert_eq!(kept.len(), 1, "{:?}", kept);
        assert_eq!(fs::read(&kept[0]).unwrap(), fs::read(damaged_rar_fixture()).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn every_rewrite_of_a_damaged_rar_wearing_a_cbz_name_keeps_it() {
        if !test_support::unrar_or_skip() { return; }
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        type Rewrite = (&'static str, fn(&Path));
        let rewrites: [Rewrite; 3] = [
            ("processed", |p| { process_archive(p, false, 80.0).unwrap(); }),
            ("pages removed", |p| { remove_pages_from_archive(p, &["10.png".to_string()]).unwrap(); }),
            ("cover added", |p| { insert_cover_into_archive(p, b"cover", "jpg").unwrap(); }),
        ];
        for (what, rewrite) in rewrites {
            let dir = scratch_dir();
            let wearing = dir.join("Wearing 002.cbz");
            fs::copy(damaged_rar_fixture(), &wearing).unwrap();

            rewrite(&wearing);
            assert!(is_zip_signature(&read_file_signature(&wearing)), "{what}: the name now holds a real ZIP");
            let kept = kept_originals(&dir);
            assert_eq!(kept.len(), 1, "{what}: {:?}", kept);
            assert_eq!(fs::read(&kept[0]).unwrap(), fs::read(damaged_rar_fixture()).unwrap(), "{what}");
            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn processing_a_damaged_cbr_keeps_its_original_too() {
        if !test_support::unrar_or_skip() { return; }
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = dir.join("Processed 001.cbr");
        fs::copy(damaged_rar_fixture(), &cbr).unwrap();

        let cbz = process_archive(&cbr, false, 80.0).unwrap();
        assert_eq!(cbz, dir.join("Processed 001.cbz"));
        assert!(!cbr.exists());
        let kept = kept_originals(&dir);
        assert_eq!(kept.len(), 1, "{:?}", kept);
        assert_eq!(fs::read(&kept[0]).unwrap(), fs::read(damaged_rar_fixture()).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn removing_pages_from_a_damaged_cbr_keeps_its_original() {
        if !test_support::unrar_or_skip() { return; }
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = dir.join("Pages 001.cbr");
        fs::copy(damaged_rar_fixture(), &cbr).unwrap();

        let (final_path, remaining) = remove_pages_from_archive(&cbr, &["10.png".to_string()]).unwrap();
        assert_eq!((final_path, remaining), (dir.join("Pages 001.cbz"), 2));
        assert!(!cbr.exists());
        let kept = kept_originals(&dir);
        assert_eq!(kept.len(), 1, "{:?}", kept);
        assert_eq!(fs::read(&kept[0]).unwrap(), fs::read(damaged_rar_fixture()).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_cover_added_to_a_damaged_cbr_keeps_its_original() {
        if !test_support::unrar_or_skip() { return; }
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = dir.join("Cover 001.cbr");
        fs::copy(damaged_rar_fixture(), &cbr).unwrap();

        let (final_path, _, count) = insert_cover_into_archive(&cbr, b"cover", "jpg").unwrap();
        assert_eq!((final_path, count), (dir.join("Cover 001.cbz"), 4));
        assert!(!cbr.exists());
        let kept = kept_originals(&dir);
        assert_eq!(kept.len(), 1, "{:?}", kept);
        assert_eq!(fs::read(&kept[0]).unwrap(), fs::read(damaged_rar_fixture()).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn removing_pages_from_a_clean_cbr_keeps_nothing_aside() {
        if !test_support::unrar_or_skip() { return; }
        std::env::set_var("OMNIBUS_CACHE_DIR", std::env::temp_dir());
        let dir = scratch_dir();
        let cbr = dir.join("Pages 002.cbr");
        fs::copy(reader_rar_fixture(), &cbr).unwrap();

        remove_pages_from_archive(&cbr, &["10.png".to_string()]).unwrap();
        assert!(!cbr.exists());
        assert_eq!(kept_originals(&dir), Vec::<std::path::PathBuf>::new());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn natural_cmp_orders_pages_numerically() {
        assert_eq!(natural_cmp("page2.jpg", "page10.jpg"), Ordering::Less);
        assert_eq!(natural_cmp("page10.jpg", "page2.jpg"), Ordering::Greater);
        assert_eq!(natural_cmp("page01.jpg", "page1.jpg"), Ordering::Equal); // 01 == 1
        assert_eq!(natural_cmp("A.jpg", "a.jpg"), Ordering::Equal); // case-insensitive
        assert_eq!(natural_cmp("cover.jpg", "page1.jpg"), Ordering::Less); // c < p

        let mut v = vec!["page10.jpg", "page2.jpg", "page1.jpg"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, vec!["page1.jpg", "page2.jpg", "page10.jpg"]);
    }

    #[test]
    fn zip_signature_detects_pk_header() {
        assert!(is_zip_signature(&[0x50, 0x4B, 0x03, 0x04]));
        assert!(is_zip_signature(&[0x50, 0x4B])); // 2 bytes are enough
        assert!(!is_zip_signature(&[0x52, 0x61, 0x72, 0x21])); // "Rar!"
        assert!(!is_zip_signature(&[0x50])); // too short
        assert!(!is_zip_signature(&[]));
    }

    #[test]
    fn image_listing_counts_only_image_lines() {
        // unrar lb output: bare entry names, one per line.
        let listing = "cover.jpg\npage_001.JPG\npage_002.png\nComicInfo.xml\nsubdir/page_003.webp\nnotes.txt\n";
        assert_eq!(count_image_lines(listing), 4);
        assert_eq!(count_image_lines(""), 0);
        assert_eq!(count_image_lines("ComicInfo.xml\nreadme.nfo"), 0);
    }

    #[test]
    fn extraction_validation_judges_page_count_not_exit_code() {
        // A non-zero unrar exit with all pages present is a SUCCESS (salvage behavior).
        let quirky = NativeExtraction {
            expected_pages: Some(36),
            unrar_exit_detail: Some("missing end-of-archive block".to_string()),
        };
        assert!(validate_extraction(&quirky, 36).is_ok());
        // Missing pages fail with the salvaged detail.
        let err = validate_extraction(&quirky, 20).unwrap_err().to_string();
        assert!(err.contains("20 of 36"));
        assert!(err.contains("missing end-of-archive block"));
        // No listing (unar/zip path) -> nothing to validate.
        let unar = NativeExtraction { expected_pages: None, unrar_exit_detail: None };
        assert!(validate_extraction(&unar, 0).is_ok());
    }

    #[test]
    fn extract_first_image_picks_first_page_and_skips_comicinfo() {
        let dir = std::env::temp_dir().join(format!("omnibus_cov_first_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let zip_path = dir.join("test.cbz");
        {
            let f = File::create(&zip_path).unwrap();
            let mut zw = ZipWriter::new(f);
            let opt = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            // Intentionally out of natural order + a ComicInfo.xml that must be ignored.
            zw.start_file("page10.jpg", opt).unwrap(); zw.write_all(b"TEN").unwrap();
            zw.start_file("ComicInfo.xml", opt).unwrap(); zw.write_all(b"<x/>").unwrap();
            zw.start_file("page2.jpg", opt).unwrap(); zw.write_all(b"TWO").unwrap();
            zw.start_file("page1.jpg", opt).unwrap(); zw.write_all(b"ONE").unwrap();
            zw.finish().unwrap();
        }
        let (bytes, ext) = extract_first_image(&zip_path).unwrap().expect("an image page");
        assert_eq!(ext, "jpg");
        assert_eq!(bytes, b"ONE"); // page1 wins via natural sort
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ensure_folder_cover_keeps_an_existing_cover() {
        let dir = std::env::temp_dir().join(format!("omnibus_cov_skip_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("cover.jpg"), b"existing").unwrap();
        // A bogus archive path must not even be opened, because a cover already exists.
        let got = ensure_folder_cover(&dir, Path::new("does_not_exist.cbz"));
        assert_eq!(got, Some(dir.join("cover.jpg")));
        assert_eq!(fs::read(dir.join("cover.jpg")).unwrap(), b"existing");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn comic_files_sorted_orders_naturally_and_ignores_noncomics() {
        let dir = std::env::temp_dir().join(format!("omnibus_first_comic_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("Series 010.cbz"), b"").unwrap();
        fs::write(dir.join("Series 002.cbz"), b"").unwrap();
        fs::write(dir.join("cover.jpg"), b"").unwrap(); // not a comic
        fs::write(dir.join("notes.txt"), b"").unwrap();
        let got: Vec<String> = comic_files_sorted(&dir).iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().to_string()).collect();
        assert_eq!(got, vec!["Series 002.cbz", "Series 010.cbz"]);
        let _ = fs::remove_dir_all(&dir);
    }

    // ==== #282 D: image is built with only the formats a page comes in, and without jpeg_rayon,
    // which decoded each JPEG on rayon's shared pool from inside a page job already running there.

    /// A 400x40 page in `format`.
    fn page_in(format: image::ImageOutputFormat) -> Vec<u8> {
        use std::io::Cursor;
        let mut out = Vec::new();
        DynamicImage::ImageRgb8(image::RgbImage::from_pixel(400, 40, image::Rgb([200, 120, 10])))
            .write_to(&mut Cursor::new(&mut out), format).unwrap();
        out
    }

    /// One page of every format a page is taken in (`is_image_name`), by extension.
    fn pages_of_every_format() -> Vec<(&'static str, Vec<u8>)> {
        let jpeg = page_in(image::ImageOutputFormat::Jpeg(90));
        let webp = Encoder::from_rgb(&[90u8; 400 * 40 * 3], 400, 40).encode(90.0).to_vec();
        vec![
            ("jpg", jpeg.clone()),
            ("jpeg", jpeg),
            ("png", page_in(image::ImageOutputFormat::Png)),
            ("gif", page_in(image::ImageOutputFormat::Gif)),
            ("bmp", page_in(image::ImageOutputFormat::Bmp)),
            ("webp", webp),
        ]
    }

    #[test]
    fn a_page_of_every_format_is_served_as_a_fitted_webp() {
        for (ext, bytes) in pages_of_every_format() {
            let out = webp_from_image_bytes(&bytes, 200, 80.0).unwrap_or_else(|e| panic!("a .{ext} page: {e}"));
            assert!(out.len() > 12 && &out[0..4] == b"RIFF" && &out[8..12] == b"WEBP", "a .{ext} page comes out as WebP");
            let back = image::load_from_memory(&out).unwrap();
            assert_eq!((back.width(), back.height()), (200, 20), "a .{ext} page fitted to 200 wide");
        }
    }

    #[test]
    fn a_page_of_every_format_opens_for_conversion() {
        let dir = scratch_dir();
        for (ext, bytes) in pages_of_every_format() {
            let page = dir.join(format!("page.{ext}"));
            fs::write(&page, &bytes).unwrap();
            let img = image::open(&page).unwrap_or_else(|e| panic!("a .{ext} page: {e}"));
            assert_eq!((img.width(), img.height()), (400, 40), "a .{ext} page");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_build_has_one_image_crate_and_a_jpeg_decoder_without_rayon() {
        // webp's default `img` feature brought image 0.25 in for an encoder Omnibus doesn't call;
        // image's defaults brought jpeg_rayon and an OpenEXR decoder that runs on rayon too.
        let lock = include_str!("../Cargo.lock");
        let packages: Vec<&str> = lock.split("[[package]]").collect();
        let named = |name: &str| -> Vec<&str> {
            let line = format!("name = \"{name}\"");
            packages.iter().copied().filter(|p| p.lines().any(|l| l.trim() == line)).collect()
        };
        assert_eq!(named("image").len(), 1, "one image crate in the build");
        let jpeg = named("jpeg-decoder");
        assert_eq!(jpeg.len(), 1, "image still reads JPEG");
        assert!(!jpeg[0].lines().any(|l| l.trim() == "\"rayon\","), "jpeg-decoder without rayon:{}", jpeg[0]);
        assert!(named("exr").is_empty(), "no OpenEXR decoder");
    }

    // ==== #282 E: an extracted archive's pages and a RAR pack's comics are gathered without
    // following links. unrar and unar can make the links an archive carries: one to a folder elsewhere put
    // that folder's images in the book, one back up the tree was walked again and again, and one to
    // a file put whatever it points at in the book as a page.

    use crate::walk::test_support::{file_names, link_dir, link_file, outside_tree, unlink_dir};

    #[test]
    fn find_images_finds_nested_pages_and_skips_mac_junk() {
        let dir = scratch_dir();
        fs::create_dir_all(dir.join("chapter").join("part")).unwrap();
        fs::create_dir_all(dir.join("__MACOSX").join("chapter")).unwrap();
        for page in ["01.jpg", "chapter/02.PNG", "chapter/part/03.webp", ".04.gif", "chapter/._05.jpg", "__MACOSX/chapter/06.jpg", "notes.txt"] {
            fs::write(dir.join(page), b"x").unwrap();
        }
        assert_eq!(file_names(find_images(&dir).unwrap()), [".04.gif", "01.jpg", "02.PNG", "03.webp"]);
        assert!(find_images(&dir.join("missing")).unwrap().is_empty(), "no folder, no pages");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_images_never_follows_a_folder_link_out_of_the_extraction() {
        let (dir, outside) = (scratch_dir(), outside_tree());
        fs::write(dir.join("01.jpg"), b"x").unwrap();
        fs::write(outside.join("elsewhere.jpg"), b"not this book's").unwrap();
        let (out_link, loop_link) = (dir.join("linked"), dir.join("again"));
        if !link_dir(&outside, &out_link) || !link_dir(&dir, &loop_link) {
            eprintln!("skipped: this machine can't link a folder");
        } else {
            let found = find_images(&dir).expect("a link back up the tree doesn't fail the walk");
            assert_eq!(found, [dir.join("01.jpg")]);
        }
        unlink_dir(&out_link);
        unlink_dir(&loop_link);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn find_images_never_reads_a_linked_file_as_a_page() {
        let (dir, outside) = (scratch_dir(), outside_tree());
        fs::write(dir.join("01.jpg"), b"x").unwrap();
        fs::write(outside.join("secret"), b"not a page").unwrap();
        if !link_file(&outside.join("secret"), &dir.join("02.jpg")) {
            eprintln!("skipped: this machine can't link a file");
        } else {
            assert_eq!(find_images(&dir).unwrap(), [dir.join("01.jpg")]);
        }
        let _ = fs::remove_file(dir.join("02.jpg"));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn a_rar_packs_comics_are_gathered_without_following_links() {
        let (dir, outside) = (scratch_dir(), outside_tree());
        fs::create_dir_all(dir.join("Vol 1")).unwrap();
        for file in ["Vol 1/Batman 001.cbz", "Batman 002.CBR", ".Batman 003.cb7", "readme.txt"] {
            fs::write(dir.join(file), b"x").unwrap();
        }
        fs::write(outside.join("Elsewhere 001.cbz"), b"x").unwrap();
        let mut comics = Vec::new();
        collect_comic_files(&dir, &mut comics);
        assert_eq!(file_names(comics), [".Batman 003.cb7", "Batman 001.cbz", "Batman 002.CBR"]);

        let (out_link, loop_link) = (dir.join("linked"), dir.join("Vol 1").join("again"));
        if !link_dir(&outside, &out_link) || !link_dir(&dir, &loop_link) {
            eprintln!("skipped: this machine can't link a folder");
        } else {
            let mut comics = Vec::new();
            collect_comic_files(&dir, &mut comics);
            assert_eq!(file_names(comics), [".Batman 003.cb7", "Batman 001.cbz", "Batman 002.CBR"], "nothing through a link");
        }
        if link_file(&outside.join("Elsewhere 001.cbz"), &dir.join("Batman 004.cbz")) {
            let mut comics = Vec::new();
            collect_comic_files(&dir, &mut comics);
            assert!(!file_names(comics).contains(&"Batman 004.cbz".to_string()), "a linked file isn't taken as a comic");
            let _ = fs::remove_file(dir.join("Batman 004.cbz"));
        }
        unlink_dir(&out_link);
        unlink_dir(&loop_link);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    /// The entry names of the zip `zip_tree` makes of `dir`, sorted.
    fn zipped_names(dir: &Path) -> Vec<String> {
        let mut buf = Vec::new();
        {
            let mut zip = ZipWriter::new(std::io::Cursor::new(&mut buf));
            zip_tree(&mut zip, dir, SimpleFileOptions::default()).unwrap();
            zip.finish().unwrap();
        }
        let archive = zip::ZipArchive::new(std::io::Cursor::new(&buf)).unwrap();
        let mut names: Vec<String> = archive.file_names().map(|n| n.unwrap().to_string()).collect();
        names.sort();
        names
    }

    #[test]
    fn a_rezip_takes_the_archives_files_by_their_paths_and_never_a_link() {
        let (dir, outside) = (scratch_dir(), outside_tree());
        fs::create_dir_all(dir.join("chapter")).unwrap();
        fs::write(dir.join("01.png"), b"one").unwrap();
        fs::write(dir.join("chapter").join("02.png"), b"two").unwrap();
        fs::create_dir_all(outside.join("folder")).unwrap();
        fs::write(outside.join("folder").join("03.png"), b"elsewhere").unwrap();
        fs::write(outside.join("secret"), b"not this book's").unwrap();
        assert_eq!(zipped_names(&dir), ["01.png", "chapter/02.png"]);

        if link_dir(&outside.join("folder"), &dir.join("linked")) {
            assert_eq!(zipped_names(&dir), ["01.png", "chapter/02.png"], "nothing through a folder link");
        }
        if !link_file(&outside.join("secret"), &dir.join("04.png")) {
            eprintln!("skipped: this machine can't link a file");
        } else {
            assert_eq!(zipped_names(&dir), ["01.png", "chapter/02.png"], "a linked file isn't zipped");
            let _ = fs::remove_file(dir.join("04.png"));
        }
        unlink_dir(&dir.join("linked"));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn a_page_removal_rewrites_the_archives_comic_info_and_never_writes_through_a_link() {
        let (dir, outside) = (scratch_dir(), outside_tree());
        let stale = "<ComicInfo><PageCount>4</PageCount><Pages><Page Image=\"0\" /></Pages></ComicInfo>";
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("ComicInfo.xml"), stale).unwrap();
        fs::write(outside.join("ComicInfo.xml"), stale).unwrap();

        fix_comic_info_pages(&dir, 3).unwrap();
        let fixed = fs::read_to_string(dir.join("ComicInfo.xml")).unwrap();
        assert!(fixed.contains("<PageCount>3</PageCount>") && !fixed.contains("<Pages"), "{fixed}");

        if !link_file(&outside.join("ComicInfo.xml"), &dir.join("sub").join("comicinfo.xml")) {
            eprintln!("skipped: this machine can't link a file");
        } else {
            fix_comic_info_pages(&dir, 3).unwrap();
            assert_eq!(fs::read_to_string(outside.join("ComicInfo.xml")).unwrap(), stale, "the file a link points at is untouched");
            let _ = fs::remove_file(dir.join("sub").join("comicinfo.xml"));
        }
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }
}