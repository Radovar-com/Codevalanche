use super::*;
use std::fs;

struct Folder(PathBuf);
impl Folder {
    fn new(name: &str) -> Self {
        let base = std::env::temp_dir().join(format!("cv-tree-files-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("workspace")).unwrap();
        Self(base)
    }
    fn write(&self, path: &str, bytes: impl AsRef<[u8]>) {
        let path = self.0.join("workspace").join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }
    fn blobs(&self) -> BlobStore {
        BlobStore::open(&self.0.join("blobs")).unwrap()
    }
    fn capture(&self, limits: &FsLimits) -> (FsResult<(Tree, Volatile)>, bool) {
        let filesystem = WorkspaceFs::open(&self.0.join("workspace")).unwrap();
        capture_fs_with_budget_status(&filesystem, &self.blobs(), limits, None)
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn many_files_are_read_together_and_each_keeps_its_own_content() {
    let folder = Folder::new("many");
    // Every third file has the same bytes as others: one blob, written once.
    let bytes = |n: usize| if n % 3 == 0 { "the same".to_owned() } else { format!("file {n}") };
    for n in 0..400 {
        folder.write(&format!("d{}/f{n}.txt", n % 7), bytes(n));
    }
    let (tree, volatile) = folder.capture(&FsLimits::DEFAULT).0.unwrap();
    assert!(volatile.is_empty(), "{volatile:?}");
    assert_eq!(tree.len(), 407);
    let blobs = folder.blobs();
    for n in 0..400 {
        let node = &tree[&PathBuf::from(format!("d{}/f{n}.txt", n % 7))];
        assert_eq!(blobs.get_bytes(node.blob.as_ref().unwrap(), &FsLimits::DEFAULT).unwrap(), bytes(n).as_bytes());
    }
    let again = folder.capture(&FsLimits::DEFAULT).0.unwrap().0;
    assert_eq!(again, tree);
}

/// The room is counted by content, whichever thread is first: files that fit are never
/// refused, and one byte too many is told as a full store.
#[test]
fn the_disk_budget_is_exact_when_threads_share_it() {
    let folder = Folder::new("budget");
    for n in 0..200 {
        // Ten different contents, twenty files each: 10 x 1000 bytes on disk.
        folder.write(&format!("f{n}.txt"), format!("{:01000}", n % 10));
    }
    let fits = FsLimits { max_blob_store_bytes: 10_000, ..FsLimits::DEFAULT };
    let (tree, exhausted) = folder.capture(&fits);
    assert_eq!(tree.unwrap().0.len(), 200);
    assert!(!exhausted);

    let small = Folder::new("budget-small");
    for n in 0..200 {
        small.write(&format!("f{n}.txt"), format!("{:01000}", n % 10));
    }
    let (tree, exhausted) = small.capture(&FsLimits { max_blob_store_bytes: 9_999, ..FsLimits::DEFAULT });
    assert_eq!(tree.unwrap_err().code, FsErrorCode::LimitExceeded);
    assert!(exhausted, "a full store retires old history and tries again");
}

#[test]
fn a_folder_that_cannot_fit_the_time_left_is_given_up_early() {
    let s = Duration::from_secs;
    // Nothing is judged in the first seconds.
    assert!(!hopeless(0, 1_000_000, s(2), s(13)));
    // 100 files in 4 s, 100,000 to go: more than an hour in the 11 s left.
    assert!(hopeless(100, 100_000, s(4), s(11)));
    // 12 more seconds of reading do not fit in 11, 8 do.
    assert!(hopeless(10_000, 40_000, s(4), s(11)));
    assert!(!hopeless(10_000, 30_000, s(4), s(11)));
    // An ordinary project keeps its whole time, however slow the disk is.
    assert!(!hopeless(100, 2_522, s(4), s(11)));
}

/// A file saved while the snapshot reads it is left out, as any other that changes;
/// growing past the size it was given must not cost the whole folder its Undo.
#[test]
fn a_file_that_grows_while_it_is_read_does_not_end_the_snapshot() {
    let folder = Folder::new("grows");
    folder.write("log.txt", "");
    let path = folder.0.join("workspace/log.txt");
    let filesystem = WorkspaceFs::open(&folder.0.join("workspace")).unwrap();
    let blobs = folder.blobs();
    let stop = AtomicBool::new(false);
    let failed = std::thread::scope(|threads| {
        threads.spawn(|| {
            while !stop.load(Ordering::Relaxed) {
                let _ = fs::write(&path, "saved");
            }
        });
        let room = AtomicU64::new(1_000_000);
        let failed = (0..5_000)
            .find_map(|_| read_one(&filesystem, &blobs, &FsLimits::DEFAULT, Path::new("log.txt"), &room, &mut None).err());
        stop.store(true, Ordering::Relaxed);
        failed
    });
    assert!(failed.is_none(), "{failed:?}");
}

/// Nobody walked it, so it must not count as a folder with nothing inside.
#[test]
fn a_folder_that_took_a_listed_file_s_place_is_left_out() {
    let folder = Folder::new("replaced");
    folder.write("notes/inside.txt", "the person's");
    let filesystem = WorkspaceFs::open(&folder.0.join("workspace")).unwrap();
    let room = AtomicU64::new(1_000);
    let read = read_one(&filesystem, &folder.blobs(), &FsLimits::DEFAULT, Path::new("notes"), &room, &mut None).unwrap();
    assert!(matches!(read, Read::Volatile));
}
