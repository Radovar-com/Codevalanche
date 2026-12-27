use super::*;
use std::sync::atomic::AtomicU64;

struct Fixture {
    base: PathBuf,
    root: PathBuf,
}
impl Fixture {
    fn new(files: usize) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let base = std::env::temp_dir().join(format!("cv-skim-{}-{}-{}", std::process::id(), clock_ms(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let root = base.join("project");
        fs::create_dir_all(root.join("src")).unwrap();
        for n in 0..files {
            fs::write(root.join(format!("src/f{n}.txt")), format!("content {n}")).unwrap();
        }
        Self { base, root }
    }
    fn store(&self) -> TurnStore {
        TurnStore::open(&self.root, &self.base.join("profile")).unwrap()
    }
    fn at(&self, name: &str) -> PathBuf {
        self.root.join("src").join(name)
    }
    fn turn(&self, id: &str, text: &str) {
        self.store().begin(id, 1).unwrap();
        fs::write(self.at("f1.txt"), text).unwrap();
        self.store().finish(id, 2).unwrap();
    }
    /// Another content in every kept copy, of the same size.
    fn damage_copies(&self) {
        for digest in blob_refs(&self.store().snapshots().unwrap()) {
            let copy = self.store().blobs.root().join(&digest[..2]).join(&digest[2..]);
            let size = fs::metadata(&copy).unwrap().len() as usize;
            fs::write(&copy, vec![b'#'; size]).unwrap();
        }
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

#[test]
fn a_skimmed_turn_names_what_its_whole_manifest_names() {
    let f = Fixture::new(3);
    f.turn("one", "by the first");
    f.store().begin("two", 3).unwrap();
    let store = f.store();
    // What a version that captured the app's own folders left in a manifest.
    let mut old = store.read("one").unwrap();
    let node = Node { blob: Some("f".repeat(64)), ..old.before[Path::new("src/f0.txt")].clone() };
    old.before.insert(".creator/journal.bin".into(), node);
    store.save(&old).unwrap();

    let skimmed = store.snapshots().unwrap();
    assert_eq!(skimmed.len(), 2);
    for turn in skimmed {
        let whole = store.read(&turn.record.id).unwrap();
        assert_eq!((turn.record.status, turn.has_after), (whole.record.status, whole.after.is_some()));
        let named: BTreeSet<_> = whole.before.into_values().chain(whole.after.into_iter().flat_map(Tree::into_values)).filter_map(|node| node.blob).collect();
        assert_eq!(turn.blobs, named.into_iter().collect::<Vec<_>>());
    }
}

#[test]
fn a_damaged_manifest_is_refused_wherever_the_damage_is() {
    let f = Fixture::new(2);
    f.turn("one", "by the turn");
    let store = f.store();
    let path = store.manifest("one").unwrap();
    let text = fs::read_to_string(&path).unwrap();
    let mut wrong: Vec<String> = [(r#""kind":"file""#, r#""kind":"filo""#), (r#""before":{"#, r#""before":[{"#), (r#""readOnly":false"#, r#""readOnly":0"#), (r#""id":"one""#, r#""id":"two""#)]
        .into_iter().map(|(is, becomes)| { assert!(text.contains(is), "{is}"); text.replacen(is, becomes, 1) }).collect();
    wrong.push(text[..text.len() - 1].to_owned());
    for text in wrong {
        fs::write(&path, text).unwrap();
        assert_eq!(store.begin("next", 3).unwrap_err().code, FsErrorCode::JournalCorrupt);
    }
    fs::write(&path, text).unwrap();
    store.begin("next", 3).unwrap();
}

/// The opening no longer reads every kept copy before the files: a damaged one is found when a
/// file needs it, and written again.
#[test]
fn copies_damaged_between_two_turns_cost_time_never_the_next_undo() {
    let f = Fixture::new(20);
    f.turn("one", "by the first");
    f.damage_copies();
    f.store().begin("two", 3).unwrap();
    for n in 0..20 { fs::write(f.at(&format!("f{n}.txt")), "by a command").unwrap(); }
    f.store().finish("two", 4).unwrap();
    f.store().undo("two", 5).unwrap();
    assert_eq!(fs::read_to_string(f.at("f1.txt")).unwrap(), "by the first");
    assert_eq!(fs::read_to_string(f.at("f7.txt")).unwrap(), "content 7");
}

/// The copies are read once for a turn, the person's files at both passes: what is saved between
/// them is theirs, also when neither its size nor its time says so.
#[test]
fn a_file_saved_between_the_two_readings_with_the_same_size_and_time_stays() {
    let f = Fixture::new(3);
    let mut store = f.store();
    let edited = f.at("f1.txt");
    let time = fs::metadata(&edited).unwrap().modified().unwrap();
    store.set_observer(Some(TurnObserver::new(move |point| {
        if point == "capture:first-pass" {
            fs::write(&edited, "CONTENT 1").unwrap();
            fs::File::options().write(true).open(&edited).unwrap().set_modified(time).unwrap();
        }
    })));
    store.begin("run", 1).unwrap();
    store.set_observer(None);
    for name in ["f1.txt", "f2.txt"] { fs::write(f.at(name), "by the turn").unwrap(); }
    store.finish("run", 2).unwrap();
    store.undo("run", 3).unwrap();
    assert_eq!(fs::read_to_string(f.at("f1.txt")).unwrap(), "by the turn", "left out: it changed while the turn began");
    assert_eq!(fs::read_to_string(f.at("f2.txt")).unwrap(), "content 2");
}

#[test]
fn a_store_remembers_a_copy_only_for_one_turn_and_only_while_it_is_there() {
    let f = Fixture::new(0);
    let (blobs, limits) = (f.store().blobs, FsLimits::DEFAULT);
    let turn = blobs.remembering();
    let digest = turn.put_bytes(b"kept", &limits).unwrap();
    let copy = blobs.root().join(&digest[..2]).join(&digest[2..]);
    assert_eq!(turn.put_bytes(b"kept", &limits).unwrap(), digest);
    fs::write(&copy, b"kep").unwrap();
    assert_eq!(turn.put_bytes(b"kept", &limits).unwrap_err().code, FsErrorCode::JournalCorrupt, "another size");
    fs::write(&copy, b"KEPT").unwrap();
    assert_eq!(turn.put_bytes(b"kept", &limits).unwrap(), digest, "not read a second time");
    assert_eq!(blobs.remembering().put_bytes(b"kept", &limits).unwrap_err().code, FsErrorCode::JournalCorrupt, "the next turn reads it");
    fs::remove_file(&copy).unwrap();
    turn.put_bytes(b"kept", &limits).unwrap();
    assert_eq!(fs::read(&copy).unwrap(), b"kept", "a copy that went away is written again");
}

#[test]
fn two_lists_differ_where_an_entry_was_made_removed_or_changed() {
    let list = |entries: &[(&str, u32)]| entries.iter().map(|(path, n)| (PathBuf::from(path), *n)).collect::<BTreeMap<_, _>>();
    let (before, after) = (list(&[("a", 1), ("b", 1), ("c/d", 1), ("x", 1)]), list(&[("b", 1), ("c/d", 2), ("c/e", 1), ("y", 1), ("z", 1)]));
    let expected = ["a", "c/d", "c/e", "x", "y", "z"].map(PathBuf::from);
    for (one, other) in [(&before, &after), (&after, &before)] {
        assert_eq!(differing(one, other).cloned().collect::<Vec<_>>(), expected);
    }
    assert_eq!(differing(&before, &before).count(), 0);
    assert_eq!(differing(&BTreeMap::new(), &after).count(), after.len());
}
