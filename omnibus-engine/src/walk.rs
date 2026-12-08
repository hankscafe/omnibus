//! Folder walks (#282). jwalk reads directories on rayon's shared pool by default, and two things go
//! wrong there:
//! - When the pool is too busy to start a walk within jwalk's 1 s (a conversion's page jobs can keep
//!   every thread busy), jwalk gives back a single "thread-pool busy" error and no entries. Every
//!   `.flatten()` dropped that error, so the walk looked like an empty folder.
//! - Walks started side by side (the Deep Storage Scan runs up to `scan_workers` at once) run on top of
//!   each other's stacks on the pool's threads.
//!
//! `serial` walks on the calling thread, for walks that already have a blocking thread of their own.
//! `parallel` uses the pool, and walks again on the calling thread when the pool is too busy.
//! Both keep jwalk's defaults otherwise: hidden entries skipped, symlinks not followed.
//! `within` is for the walks that used to recurse by hand (#282 E): an extracted archive's pages, a
//! RAR pack's comics, the watched folder's empty folders.

use std::ffi::OsStr;
use std::path::Path;

pub type Entry = jwalk::DirEntry<((), ())>;
pub type Item = Result<Entry, jwalk::Error>;

/// A walk on the calling thread.
pub fn serial(root: &Path) -> impl Iterator<Item = Item> {
    jwalk::WalkDir::new(root).parallelism(jwalk::Parallelism::Serial).into_iter()
}

/// A walk on rayon's shared pool. jwalk reports a pool too busy to start the walk as the walk's only
/// item, so that item is checked first and the folder is walked on this thread instead.
pub fn parallel(root: &Path) -> Box<dyn Iterator<Item = Item> + Send> {
    let mut walk = jwalk::WalkDir::new(root).into_iter().peekable();
    if matches!(walk.peek(), Some(Err(e)) if e.is_busy()) {
        log::warn!(
            "[Walk] The shared worker pool was too busy to walk {} in parallel; walking it on this thread instead.",
            root.display()
        );
        return Box::new(serial(root));
    }
    Box::new(walk)
}

/// How many folders down `within` goes: far deeper than any real archive or watched folder, so it
/// only ever stops a tree built to be walked forever.
pub const MAX_DEPTH: usize = 64;

/// A walk that stays inside `root`, on the calling thread. Links are listed but never followed: a
/// link in an extracted archive or a watched folder can point anywhere, back up the tree included,
/// so a caller that wants files or folders reads `file_type()`, which is the link's own. Hidden
/// entries are listed (a hand-rolled walk saw them too), at most `MAX_DEPTH` folders down. `keep`
/// picks, by name, the entries of each folder that are listed and walked into.
pub fn within(root: &Path, keep: fn(&OsStr) -> bool) -> impl Iterator<Item = Item> {
    jwalk::WalkDir::new(root)
        .parallelism(jwalk::Parallelism::Serial)
        .follow_links(false)
        .skip_hidden(false)
        .max_depth(MAX_DEPTH)
        .process_read_dir(move |_, _, _, children| {
            children.retain(|child| child.as_ref().map_or(true, |e| keep(&e.file_name)));
        })
        .into_iter()
}

/// The `keep` for a walk that wants every entry.
pub fn everything(_: &OsStr) -> bool {
    true
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::path::{Path, PathBuf};
    use std::sync::mpsc;
    use std::time::Duration;

    /// Runs `f` on a two-thread rayon pool whose other thread is held, so a walk that needs the pool
    /// can't start within jwalk's 1 s - the state a conversion's page jobs put the shared pool in.
    /// (jwalk spawns onto the pool of the thread that starts the walk.)
    pub(crate) fn busy_pool<R: Send>(f: impl FnOnce() -> R + Send) -> R {
        let pool = rayon::ThreadPoolBuilder::new().num_threads(2).build().unwrap();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (held_tx, held_rx) = mpsc::channel::<()>();
        pool.spawn(move || {
            held_tx.send(()).ok();
            let _ = release_rx.recv_timeout(Duration::from_secs(60));
        });
        held_rx.recv().unwrap();
        let out = pool.install(f);
        drop(release_tx);
        out
    }

    /// A folder tree for walk tests: `root/a.cbz`, `root/sub/b.cbr`, `root/sub/deeper/c.zip`,
    /// `root/sub/notes.txt`, and a hidden `root/.hidden/d.cbz` that walks skip. Sizes 3, 5, 7, 11, 13.
    pub(crate) fn walk_tree() -> PathBuf {
        let root = std::env::temp_dir().join(format!("omnibus_walk_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("sub").join("deeper")).unwrap();
        std::fs::create_dir_all(root.join(".hidden")).unwrap();
        std::fs::write(root.join("a.cbz"), b"aaa").unwrap();
        std::fs::write(root.join("sub").join("b.cbr"), b"bbbbb").unwrap();
        std::fs::write(root.join("sub").join("deeper").join("c.zip"), b"ccccccc").unwrap();
        std::fs::write(root.join("sub").join("notes.txt"), b"nnnnnnnnnnn").unwrap();
        std::fs::write(root.join(".hidden").join("d.cbz"), b"ddddddddddddd").unwrap();
        root
    }

    /// The file names a walk found, sorted.
    pub(crate) fn file_names(paths: impl IntoIterator<Item = PathBuf>) -> Vec<String> {
        let mut v: Vec<String> = paths.into_iter().filter(|p| p.is_file())
            .map(|p| p.file_name().unwrap().to_string_lossy().to_string()).collect();
        v.sort();
        v
    }

    /// A second path to the folder `target`: a symlink on Unix, a junction on Windows (no admin
    /// needed). False when this machine can't make one.
    pub(crate) fn link_dir(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(windows)]
        {
            std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target)
                .output().map(|o| o.status.success()).unwrap_or(false)
        }
    }

    /// Removes the link itself, never what it points at.
    pub(crate) fn unlink_dir(link: &Path) {
        #[cfg(unix)]
        let _ = std::fs::remove_file(link);
        #[cfg(windows)]
        let _ = std::fs::remove_dir(link);
    }

    /// A link to the file `target`: a symlink on Unix and on a Windows that allows them (Developer
    /// Mode or admin). False when this machine can't make one.
    pub(crate) fn link_file(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(target, link).is_ok()
        }
    }

    /// Where a link test's outside folder goes: beside the tree, never inside it.
    pub(crate) fn outside_tree() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("omnibus_walk_outside_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{busy_pool, file_names, walk_tree};
    use super::*;

    fn walked(items: impl Iterator<Item = Item>) -> Vec<String> {
        file_names(items.flatten().map(|e| e.path()))
    }

    const ALL: [&str; 4] = ["a.cbz", "b.cbr", "c.zip", "notes.txt"];

    #[test]
    fn a_serial_walk_lists_every_file_while_the_pool_is_busy() {
        let root = walk_tree();
        let found = busy_pool(|| walked(serial(&root)));
        assert_eq!(found, ALL, "hidden entries skipped, the rest found");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_parallel_walk_lists_every_file_while_the_pool_is_busy() {
        let root = walk_tree();
        let found = busy_pool(|| walked(parallel(&root)));
        assert_eq!(found, ALL, "a busy pool never reads as an empty folder");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_parallel_walk_lists_every_file_on_an_idle_pool() {
        let root = walk_tree();
        assert_eq!(walked(parallel(&root)), ALL);
        assert_eq!(walked(serial(&root)), ALL);
        let _ = std::fs::remove_dir_all(&root);
    }

    // ==== #282 E: walks that stay inside their folder.

    use super::test_support::{link_dir, outside_tree, unlink_dir};

    #[test]
    fn a_walk_within_lists_hidden_entries_too() {
        let root = walk_tree();
        assert_eq!(walked(within(&root, everything)), ["a.cbz", "b.cbr", "c.zip", "d.cbz", "notes.txt"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_walk_within_leaves_out_what_keep_turns_down_and_never_walks_into_it() {
        fn no_sub(name: &OsStr) -> bool {
            name != "sub"
        }
        let root = walk_tree();
        assert_eq!(walked(within(&root, no_sub)), ["a.cbz", "d.cbz"], "sub, and deeper inside it, never read");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_walk_within_lists_a_link_to_a_folder_but_never_walks_into_it() {
        let (root, outside) = (walk_tree(), outside_tree());
        std::fs::write(outside.join("elsewhere.cbz"), b"e").unwrap();
        let (out_link, loop_link) = (root.join("out"), root.join("sub").join("loop"));
        if !link_dir(&outside, &out_link) || !link_dir(&root, &loop_link) {
            eprintln!("skipped: this machine can't link a folder");
        } else {
            let entries: Vec<Entry> = within(&root, everything).flatten().collect();
            let names: Vec<String> = entries.iter().map(|e| e.file_name.to_string_lossy().to_string()).collect();
            assert!(!names.contains(&"elsewhere.cbz".to_string()), "nothing from outside the tree: {names:?}");
            assert_eq!(names.iter().filter(|n| *n == "a.cbz").count(), 1, "the loop back to the root isn't walked: {names:?}");
            for link in [&out_link, &loop_link] {
                let entry = entries.iter().find(|e| &e.path() == link).expect("the link itself is listed");
                assert!(entry.file_type().is_symlink() && !entry.file_type().is_dir(), "and reads as a link, not a folder");
            }
            unlink_dir(&out_link);
            unlink_dir(&loop_link);
        }
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn a_walk_within_a_folder_reached_by_a_link_walks_it() {
        // A watched folder mounted through a link is still the folder to walk.
        let (root, outside) = (walk_tree(), outside_tree());
        let linked_root = outside.join("watched");
        if !link_dir(&root, &linked_root) {
            eprintln!("skipped: this machine can't link a folder");
        } else {
            assert_eq!(walked(within(&linked_root, everything)), ["a.cbz", "b.cbr", "c.zip", "d.cbz", "notes.txt"]);
            unlink_dir(&linked_root);
        }
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn a_walk_within_stops_max_depth_folders_down() {
        let root = std::env::temp_dir().join(format!("omnibus_walk_deep_{}", uuid::Uuid::new_v4()));
        let mut deepest = root.clone();
        for _ in 0..MAX_DEPTH + 2 {
            deepest = deepest.join("d");
        }
        std::fs::create_dir_all(&deepest).unwrap();
        let depth = within(&root, everything).flatten().map(|e| e.depth).max();
        assert_eq!(depth, Some(MAX_DEPTH));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_walk_of_a_missing_folder_still_reports_its_error() {
        let missing = std::env::temp_dir().join(format!("omnibus_walk_missing_{}", uuid::Uuid::new_v4()));
        for items in [busy_pool(|| parallel(&missing).collect::<Vec<_>>()), serial(&missing).collect(), within(&missing, everything).collect()] {
            assert_eq!(items.len(), 1, "one error item, then the walk ends");
            let err = items[0].as_ref().unwrap_err();
            assert!(!err.is_busy(), "the folder's own error, not a busy pool: {err}");
        }
    }
}
