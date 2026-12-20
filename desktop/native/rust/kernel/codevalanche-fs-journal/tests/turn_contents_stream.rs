//! A repeated binary fixture measures the cost of retaining blobs separately
//! from the rendered text, with CV_TURN_BLOB_KIB=1024 for the larger run.
use codevalanche_fs_journal::turn::TurnStore;
use std::fs;

#[test]
fn binary_changes_preserve_every_path_and_can_be_read_one_at_a_time() {
    let dir = std::env::temp_dir().join(format!(
        "cv-turn-reader-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
    fs::create_dir(&dir).unwrap();
    let root = dir.join("root");
    let state = dir.join("state");
    fs::create_dir(&root).unwrap();
    let store = TurnStore::open(&root, &state).unwrap();
    let size = std::env::var("CV_TURN_BLOB_KIB")
        .ok()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(1)
        .clamp(1, 1024)
        * 1024;
    store.begin("selected", 1).unwrap();
    let bytes = vec![0u8; size];
    for i in 0..64 {
        fs::write(root.join(format!("created-{i:02}")), &bytes).unwrap();
    }
    store.finish("selected", 2).unwrap();
    let mut count = 0;
    let reader = store.open_contents("selected", 1 << 20).unwrap();
    let names = reader.descriptions().unwrap();
    assert_eq!(names.len(), 64);
    assert!(names.iter().all(|row| row.after.as_ref().unwrap().bytes.is_none()));
    for next in reader.entries() {
        let entry = next.unwrap();
        assert_eq!(entry.change, names[count].change);
        assert!(reader.before(count).unwrap().is_none());
        assert_eq!(entry.change.path.to_str().unwrap(), format!("created-{count:02}"));
        assert!(entry.before.is_none());
        assert_eq!(entry.after.unwrap().bytes.unwrap(), bytes);
        count += 1;
    }
    assert_eq!(count, 64);
    let tiny = store.open_contents("selected", 1).unwrap();
    assert!(tiny.entries().next().unwrap().unwrap().after.unwrap().bytes.is_none());
    assert!(reader.before(64).is_err());
    drop(tiny);
    drop(reader);
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}
