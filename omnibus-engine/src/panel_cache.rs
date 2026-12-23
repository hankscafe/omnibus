//! Guided view (beta.064): a page's panels, looked for once and kept.
//!
//! One small JSON file per page under `<cache>/panels`, named by the finder's version and the page's own
//! key (converter::page_key). Nothing here is in the database or in a backup: it can always be worked out
//! again, and the daily cache clean-up removes files no one has read for a month (src/lib/panel-cache.ts).

use anyhow::Result;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime};
use tokio::sync::Semaphore;

use crate::converter;
use crate::panels::{self, PagePanels, ALGO_VERSION};

pub struct Found {
    pub page: PagePanels,
    pub key: String,
    /// The page's real entry name in the archive.
    pub entry: String,
    /// Read from the cache rather than looked for now.
    pub cached: bool,
}

/// How many pages are searched at once. A page being searched is decoded in full, so this is half the
/// engine's CPU setting (rayon's pool is sized by it): reading a comic mustn't starve an import.
pub fn permits() -> Arc<Semaphore> {
    static PERMITS: OnceLock<Arc<Semaphore>> = OnceLock::new();
    PERMITS.get_or_init(|| Arc::new(Semaphore::new((rayon::current_num_threads() / 2).max(1)))).clone()
}

pub fn folder() -> PathBuf {
    converter::extraction_temp_base().join("panels")
}

/// A page's panels, from the cache or by looking. None when the archive has no such page.
pub fn for_page(folder: &Path, archive: &Path, entry: &str) -> Result<Option<Found>> {
    let Some((entry, key)) = converter::page_key(archive, entry)? else { return Ok(None) };
    let file = folder.join(format!("v{ALGO_VERSION}-{key}.json"));
    if let Some(page) = read(&file) { return Ok(Some(Found { page, key, entry, cached: true })); }
    let Some((entry, bytes)) = converter::read_page_bytes(archive, &entry)? else { return Ok(None) };
    let page = search(&bytes)?;
    if let Err(e) = write(&file, &page) { log::warn!("[Panels] Couldn't keep a page's panels in {}: {}", folder.display(), e); }
    Ok(Some(Found { page, key, entry, cached: false }))
}

/// Its size comes from the header, so a strip too long to search is never decoded.
fn search(bytes: &[u8]) -> Result<PagePanels> {
    let (width, height) = image::io::Reader::new(Cursor::new(bytes)).with_guessed_format()?.into_dimensions()?;
    if let Some(why) = panels::skip_reason(width, height) { return Ok(panels::skipped(width, height, why)); }
    Ok(panels::detect(&image::load_from_memory(bytes)?))
}

/// A file that isn't readable, or isn't this version's, is looked for again.
fn read(file: &Path) -> Option<PagePanels> {
    let page: PagePanels = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
    if page.v != ALGO_VERSION { return None; }
    // The clean-up goes by when a file was last wanted. Once a day is often enough to say so.
    let old = std::fs::metadata(file).and_then(|m| m.modified()).ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok()).is_some_and(|age| age > Duration::from_secs(24 * 60 * 60));
    if old { let _ = std::fs::File::options().write(true).open(file).and_then(|f| f.set_modified(SystemTime::now())); }
    Some(page)
}

/// Written beside and renamed into place, so a reader never sees half of one. The temp name is one the
/// daily sweep knows (temp-sweep.ts), should a restart leave it behind.
fn write(file: &Path, page: &PagePanels) -> Result<()> {
    std::fs::create_dir_all(file.parent().unwrap_or(Path::new(".")))?;
    let ms = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let random = uuid::Uuid::new_v4().simple().to_string();
    let temp = PathBuf::from(format!("{}.{:013}.{}.tmp", file.display(), ms, &random[..8]));
    let done = std::fs::write(&temp, serde_json::to_vec(page)?).and_then(|_| std::fs::rename(&temp, file));
    if done.is_err() { let _ = std::fs::remove_file(&temp); }
    Ok(done?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::panels::Kind;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    struct Dir(PathBuf);
    impl Dir {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("omnibus_panel_cache_{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            Dir(p)
        }
    }
    impl Drop for Dir { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }

    /// Two dark panels, one above the other, on white.
    fn page(split: u32) -> Vec<u8> {
        let mut img = image::RgbImage::from_pixel(600, 900, image::Rgb([255; 3]));
        for y in 0..900 { for x in 30..570 { if (30..split - 10).contains(&y) || (split + 10..870).contains(&y) { img.put_pixel(x, y, image::Rgb([90, 60, 40])); } } }
        png(&img)
    }
    fn png(img: &image::RgbImage) -> Vec<u8> {
        let mut out = Vec::new();
        image::DynamicImage::ImageRgb8(img.clone()).write_to(&mut Cursor::new(&mut out), image::ImageOutputFormat::Png).unwrap();
        out
    }
    fn cbz(path: &Path, pages: &[(&str, Vec<u8>)]) {
        let mut zw = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for (name, bytes) in pages { zw.start_file(*name, SimpleFileOptions::default()).unwrap(); zw.write_all(bytes).unwrap(); }
        zw.finish().unwrap();
    }
    fn files(folder: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(folder).map(|d| d.map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect()).unwrap_or_default();
        names.sort();
        names
    }

    #[test]
    fn a_page_is_searched_once_and_kept_whatever_happens_to_its_file() {
        let dir = Dir::new();
        let (folder, book) = (dir.0.join("panels"), dir.0.join("book.cbz"));
        cbz(&book, &[("01.png", page(300)), ("02.png", page(500))]);

        let first = for_page(&folder, &book, "01.png").unwrap().unwrap();
        assert!(!first.cached);
        assert_eq!((first.page.kind, first.page.panels.len()), (Kind::Panels, 2));
        assert_eq!(files(&folder), [format!("v{ALGO_VERSION}-{}.json", first.key)], "one file, no temp file left");
        let again = for_page(&folder, &book, "01.png").unwrap().unwrap();
        assert!(again.cached);
        assert_eq!(again.page, first.page);

        // Another page has its own answer, and so its own key.
        let other = for_page(&folder, &book, "02.png").unwrap().unwrap();
        assert!(!other.cached);
        assert_ne!(other.page.panels, first.page.panels);

        // Renamed, with a page removed and the entry itself renamed: still the same picture.
        let moved = dir.0.join("renamed.cbz");
        cbz(&moved, &[("art/001.png", page(300))]);
        std::fs::remove_file(&book).unwrap();
        let after = for_page(&folder, &moved, "001.png").unwrap().unwrap();
        assert!(after.cached);
        assert_eq!(after.entry, "art/001.png", "found by its file name, like the page image");
        // The same name holding another picture is looked at again.
        cbz(&moved, &[("art/001.png", page(620))]);
        let replaced = for_page(&folder, &moved, "art/001.png").unwrap().unwrap();
        assert!(!replaced.cached);
        assert_ne!(replaced.page.panels, first.page.panels);
    }

    #[test]
    fn a_kept_answer_that_cannot_be_used_is_worked_out_again() {
        let dir = Dir::new();
        let (folder, book) = (dir.0.join("panels"), dir.0.join("book.cbz"));
        cbz(&book, &[("01.png", page(300))]);
        let first = for_page(&folder, &book, "01.png").unwrap().unwrap();
        let file = folder.join(format!("v{ALGO_VERSION}-{}.json", first.key));
        for bad in [String::from("{half"), serde_json::to_string(&PagePanels { v: ALGO_VERSION + 1, ..first.page.clone() }).unwrap()] {
            std::fs::write(&file, bad).unwrap();
            let again = for_page(&folder, &book, "01.png").unwrap().unwrap();
            assert!(!again.cached);
            assert_eq!(again.page, first.page);
        }
        // A cache that can't be written costs time, not the answer.
        let blocked = dir.0.join("a-file");
        std::fs::write(&blocked, "x").unwrap();
        assert_eq!(for_page(&blocked, &book, "01.png").unwrap().unwrap().page, first.page);
    }

    #[test]
    fn reading_a_kept_answer_keeps_it_from_the_clean_up() {
        let dir = Dir::new();
        let (folder, book) = (dir.0.join("panels"), dir.0.join("book.cbz"));
        cbz(&book, &[("01.png", page(300))]);
        let key = for_page(&folder, &book, "01.png").unwrap().unwrap().key;
        let file = folder.join(format!("v{ALGO_VERSION}-{key}.json"));
        let age = |f: &Path| SystemTime::now().duration_since(std::fs::metadata(f).unwrap().modified().unwrap()).unwrap_or_default();
        let set = |days: u64| std::fs::File::options().write(true).open(&file).unwrap().set_modified(SystemTime::now() - Duration::from_secs(days * 86_400)).unwrap();
        set(20);
        assert!(for_page(&folder, &book, "01.png").unwrap().unwrap().cached);
        assert!(age(&file) < Duration::from_secs(60), "wanted today");
    }

    #[test]
    fn a_long_strip_is_not_decoded_and_a_missing_page_is_none() {
        let dir = Dir::new();
        let (folder, book) = (dir.0.join("panels"), dir.0.join("strip.cbz"));
        let mut strip = png(&image::RgbImage::from_pixel(300, 1200, image::Rgb([255; 3])));
        strip.truncate(60); // the header survives; the picture doesn't, so decoding it would fail
        cbz(&book, &[("01.png", strip), ("02.png", b"not a picture".to_vec())]);
        let found = for_page(&folder, &book, "01.png").unwrap().unwrap();
        assert_eq!((found.page.kind, found.page.width, found.page.height), (Kind::Skipped, 300, 1200));
        assert!(for_page(&folder, &book, "nope.png").unwrap().is_none());
        assert!(for_page(&folder, &book, "02.png").is_err());
        assert_eq!(files(&folder).len(), 1, "a page that couldn't be read isn't remembered");
    }

    /// The 7z and RAR fixtures hold the same three pages (RAR needs unrar, as in converter's tests).
    #[test]
    fn pages_of_a_7z_and_a_rar_have_keys_too() {
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
        let seven = converter::page_key(&fixtures.join("reader_pages.cb7"), "02.png").unwrap().unwrap();
        assert_eq!(seven.0, "02.png");
        assert!(seven.1.starts_with('c'), "its own checksum: {}", seven.1);
        assert_ne!(seven.1, converter::page_key(&fixtures.join("reader_pages.cb7"), "01.png").unwrap().unwrap().1);
        assert!(converter::page_key(&fixtures.join("reader_pages.cb7"), "nope.png").unwrap().is_none());

        if std::process::Command::new("unrar").output().is_err() { return; }
        let dir = Dir::new();
        let rar = dir.0.join("copy.cbr");
        std::fs::copy(fixtures.join("reader_pages.cbr"), &rar).unwrap();
        let (_, one) = converter::page_key(&rar, "02.png").unwrap().unwrap();
        assert!(one.starts_with('f'));
        assert_eq!(converter::page_key(&rar, "02.png").unwrap().unwrap().1, one);
        assert_ne!(converter::page_key(&rar, "01.png").unwrap().unwrap().1, one);
        // Rewritten since: the page inside may be another.
        std::fs::File::options().write(true).open(&rar).unwrap().set_modified(SystemTime::now() - Duration::from_secs(500)).unwrap();
        assert_ne!(converter::page_key(&rar, "02.png").unwrap().unwrap().1, one);
        assert!(converter::page_key(&rar, "nope.png").unwrap().is_none());
    }
}
