//! Compare peak process memory of this single test binary on identical histories.
//! CV_HISTORY_FILES=5000 uses 20 complete turns, two 5000-path trees each.
//! Expand a real manifest rather than touching thousands of developer files.
use codevalanche_fs_journal::turn::TurnStore;
use serde_json::{json, Value};
use std::{fs, time::Instant};

#[test]
fn sweep_retains_shared_blobs_and_both_sides_of_large_histories() {
    let count =
        std::env::var("CV_HISTORY_FILES").ok().and_then(|v| v.parse::<usize>().ok()).unwrap_or(20);
    assert!((1..=10000).contains(&count));
    let dir = std::env::temp_dir().join(format!(
        "turn-peak-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
    fs::create_dir(&dir).unwrap();
    let root = dir.join("workspace");
    let state = dir.join("state");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("file"), b"before").unwrap();
    let store = TurnStore::open(&root, &state).unwrap();
    store.begin("selected", 1).unwrap();
    fs::write(root.join("file"), b"after").unwrap();
    store.finish("selected", 2).unwrap();
    let turns = fs::read_dir(state.join("agent-turns"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path()
        .join("turns");
    {
        let mut sample: Value =
            serde_json::from_slice(&fs::read(turns.join("selected.json")).unwrap()).unwrap();
        for side in ["before", "after"] {
            let node = sample[side]["file"].take();
            assert!(node["blob"].is_string());
            sample[side] = Value::Object(
                (0..count).map(|i| (format!("path-{i:06}.txt"), node.clone())).collect(),
            );
        }
        sample["record"]["changes"] = json!([]);
        for i in 0..20 {
            let id = format!("history-{i:02}");
            sample["record"]["id"] = json!(id);
            sample["record"]["createdAtMs"] = json!(i + 3);
            sample["record"]["updatedAtMs"] = json!(i + 3);
            fs::write(turns.join(format!("{id}.json")), serde_json::to_vec(&sample).unwrap())
                .unwrap();
        }
    }
    let at = Instant::now();
    let report = store.sweep(30).unwrap();
    eprintln!(
        "sweep files={count} retained={} elapsed_ms={}",
        report.retained_turns,
        at.elapsed().as_millis()
    );
    assert_eq!(report.removed_turns, ["selected"]);
    assert_eq!(report.retained_turns, 20);
    assert!(report.retained_bytes >= 11);
    assert_eq!(report.freed_bytes, 0);
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}
