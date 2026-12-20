use super::*;
use std::cell::Cell;
use std::sync::{atomic::AtomicBool, Arc};
use std::time::Instant;

thread_local! {
    pub(super) static DIFF_CALLS: Cell<usize> = const { Cell::new(0) };
}

fn context(root: &std::path::Path) -> ProjectsContext {
    ProjectsContext {
        storage_root: root.join("projects"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    }
}

#[test]
fn compare_read_avoids_diff_work_for_hidden_unchanged_files() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let ctx = context(root);
    let m = json!({"rootDir":root, "id":"fixture"});
    let mut base = BTreeMap::new();
    let text = "a\n".repeat(65536);
    for i in 0..32 {
        let path = format!("same{i}.txt");
        std::fs::write(root.join(&path), &text).unwrap();
        base.insert(path, text.clone());
    }
    std::fs::write(root.join("changed.txt"), "after\n").unwrap();
    base.insert("changed.txt".into(), "before\n".into());
    let mut samples = vec![];
    for _ in 0..3 {
        DIFF_CALLS.set(0);
        let copy = base.clone();
        let start = Instant::now();
        let report = build_compare_from_tree(&ctx, &m, "s", false, false, false, copy).unwrap();
        samples.push(start.elapsed().as_millis());
        assert_eq!(report["summary"]["unchangedFileCount"], 32);
        assert_eq!(report["summary"]["changedFileCount"], 1);
        assert_eq!(report["files"].as_array().unwrap().len(), 1);
        assert_eq!(report["files"][0]["path"], "changed.txt");
    }
    let count = DIFF_CALLS.get();
    eprintln!("4 MiB comparison: {samples:?} ms, {count} diffs");
    assert_eq!(count, 1);
    let all = build_compare_from_tree(&ctx, &m, "s", true, false, false, base).unwrap();
    assert_eq!(all["files"].as_array().unwrap().len(), 33);
    assert_eq!(all["files"][1]["status"], "unchanged");
    assert_eq!(all["files"][1]["afterSha256"], sha256(&text));
}

#[test]
fn compare_read_disconnect_precedes_snapshot_file_access() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let ctx = context(root);
    let m = json!({"rootDir":root, "id":"fixture"});
    let index = json!({"snapshots":[{"id":"s"}]});
    for route in ["compare", "studio-files"] {
        let error = crate::read_scope::serve(
            "GET",
            &format!("/api/codevalanche/workspaces/[workspaceId]/{route}"),
            Arc::new(AtomicBool::new(true)),
            || snapshot_tree_from_index(&ctx, &m, "s", &index),
        )
        .unwrap_err();
        assert_eq!(error.code, "workspace_read_cancelled");
    }
}
