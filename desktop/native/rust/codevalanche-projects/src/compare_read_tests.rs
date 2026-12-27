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
fn compare_preserves_absence_empty_text_and_the_direction_of_the_edit() {
    let rows = Some("one\ntwo\n");
    for (before, after, status, added, deleted, sign) in [
        (None, None, "unchanged", 0, 0, None),
        (Some(""), None, "removed", 0, 0, None),
        (None, Some(""), "added", 0, 0, None),
        (rows, rows, "unchanged", 0, 0, None),
        (None, rows, "added", 2, 0, Some("add")),
        (rows, None, "removed", 0, 2, Some("remove")),
        (rows, Some("one\nthree\n"), "modified", 1, 1, None),
    ] {
        let diff = file_diff("note.txt", before, after, false);
        assert_eq!(diff["status"], status);
        assert_eq!(diff["addedLineCount"], added);
        assert_eq!(diff["deletedLineCount"], deleted);
        if let Some(kind) = sign {
            assert_eq!(diff["hunks"][0]["lines"][1]["type"], kind);
            assert_eq!(diff["hunks"][0]["lines"][1]["value"], "two");
            assert_eq!(diff["hunks"][0]["newCount"], added);
            assert_eq!(diff["hunks"][0]["oldCount"], deleted);
        }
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
        let report = build_compare_from_tree(&ctx, &m, "s", false, false, false, copy, None).unwrap();
        samples.push(start.elapsed().as_millis());
        assert_eq!(report["summary"]["unchangedFileCount"], 32);
        assert_eq!(report["summary"]["changedFileCount"], 1);
        assert_eq!(report["files"].as_array().unwrap().len(), 1);
        assert_eq!(report["files"][0]["path"], "changed.txt");
    }
    let count = DIFF_CALLS.get();
    eprintln!("4 MiB comparison: {samples:?} ms, {count} diffs");
    assert_eq!(count, 1);
    let all = build_compare_from_tree(&ctx, &m, "s", true, false, false, base, None).unwrap();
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

/// `changed.txt` really changed. `linked.txt` was in the snapshot and
/// `new.txt` was not; both now have a second name outside the project.
fn linked_project() -> (tempfile::TempDir, std::path::PathBuf, BTreeMap<String, String>) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("project");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("changed.txt"), "after\n").unwrap();
    for name in ["linked.txt", "new.txt"] {
        let outside = dir.path().join(name);
        std::fs::write(&outside, "same\n").unwrap();
        std::fs::hard_link(&outside, root.join(name)).unwrap();
    }
    let base = BTreeMap::from([
        ("changed.txt".to_owned(), "before\n".to_owned()),
        ("linked.txt".to_owned(), "same\n".to_owned()),
    ]);
    (dir, root, base)
}

/// Today the comparison is refused, which claims nothing. If it answers, a
/// file it did not read is neither removed nor unchanged, in all three forms.
fn assert_no_claim_about_unread(root: &std::path::Path, base: &BTreeMap<String, String>) {
    let ctx = context(root);
    let m = json!({"rootDir":root, "id":"fixture"});
    for unchanged in [false, true] {
        if let Ok(report) = build_compare_from_tree(&ctx, &m, "s", unchanged, false, false, base.clone(), None) {
            assert_eq!(report["summary"]["removedFileCount"], 0, "{report}");
            assert_eq!(report["summary"]["unchangedFileCount"], 0, "{report}");
            assert_eq!(report["summary"]["changedFileCount"], 1, "{report}");
        }
    }
    // The short review has a fixed size, so it gives only the number.
    if let Ok(review) = build_compare_from_tree(&ctx, &m, "s", false, false, true, base.clone(), None) {
        assert!(review.get("skippedFiles").is_none(), "{review}");
        assert!(review["skippedFileCount"].as_u64().is_some_and(|n| n > 0), "{review}");
        assert_eq!(review["fileCount"], 1, "{review}");
        assert_eq!(review["firstChangedPath"], "changed.txt", "{review}");
    }
}

#[test]
fn compare_read_survives_a_file_with_two_names() {
    let (_dir, root, base) = linked_project();
    let m = json!({"rootDir":root, "id":"fixture"});
    let report = build_compare_from_tree(&context(&root), &m, "s", false, false, false, base, None)
        .expect("one file with two names ended the whole comparison");
    let files = report["files"].as_array().unwrap();
    assert!(
        files.iter().any(|f| f["path"] == "changed.txt" && f["status"] == "modified"),
        "{report}"
    );
    assert_eq!(
        report["skippedFiles"],
        json!([
            {"path":"linked.txt","reason":"unreadable"},
            {"path":"new.txt","reason":"unreadable"},
        ])
    );
}

#[test]
fn compare_read_names_only_what_it_left_out_and_never_a_protected_file() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("project");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("a.txt"), "text\n").unwrap();
    std::fs::write(root.join("image.png"), "\0").unwrap();
    std::fs::write(root.join(".env.local"), "KEY=1\n").unwrap();
    std::fs::hard_link(root.join(".env.local"), dir.path().join("second")).unwrap();
    let m = json!({"rootDir":root, "id":"fixture"});
    let report =
        build_compare_from_tree(&context(&root), &m, "s", false, false, false, BTreeMap::new(), Some(std::time::UNIX_EPOCH)).unwrap();
    assert!(report.get("skippedFiles").is_none(), "{report}");
    let review =
        build_compare_from_tree(&context(&root), &m, "s", false, false, true, BTreeMap::new(), Some(std::time::UNIX_EPOCH)).unwrap();
    assert!(review.get("skippedFileCount").is_none(), "{review}");
}

#[test]
fn guard_compare_makes_no_claim_about_a_file_with_two_names() {
    let (_dir, root, base) = linked_project();
    assert_no_claim_about_unread(&root, &base);
}

#[cfg(unix)]
#[test]
fn guard_compare_makes_no_claim_about_a_closed_folder() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let closed = root.join("closed");
    std::fs::create_dir(&closed).unwrap();
    std::fs::write(closed.join("in.txt"), "same\n").unwrap();
    std::fs::write(root.join("changed.txt"), "after\n").unwrap();
    let base = BTreeMap::from([
        ("changed.txt".to_owned(), "before\n".to_owned()),
        ("closed/in.txt".to_owned(), "same\n".to_owned()),
    ]);
    struct Reopen(std::path::PathBuf);
    impl Drop for Reopen {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
        }
    }
    let _reopen = Reopen(closed.clone());
    std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read_dir(&closed).is_ok() {
        eprintln!("SKIPPED, NOT PROVEN: this account opens entries without permission (root?)");
        return;
    }
    assert_no_claim_about_unread(root, &base);
}

#[test]
fn compare_read_reads_a_known_file_over_a_limit_and_makes_no_claim_about_the_rest() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let deep = "d/".repeat(13);
    std::fs::create_dir_all(root.join(&deep)).unwrap();
    std::fs::write(root.join(format!("{deep}in.txt")), "same\n").unwrap();
    std::fs::write(root.join("grown.txt"), "a".repeat(256 * 1024 + 1)).unwrap();
    let huge = std::fs::File::create(root.join("huge.txt")).unwrap();
    huge.set_len(5 * 1024 * 1024 + 1).unwrap();
    std::io::Write::write_all(&mut &huge, &[b'a'; 1024]).unwrap();
    std::fs::write(root.join("changed.txt"), "after\n").unwrap();
    let mut base = BTreeMap::from([
        ("changed.txt".to_owned(), "before\n".to_owned()),
        ("huge.txt".to_owned(), "small\n".to_owned()),
    ]);
    assert_no_claim_about_unread(root, &base);
    let m = json!({"rootDir":root, "id":"fixture"});
    let build = |base, since| build_compare_from_tree(&context(root), &m, "s", false, false, false, base, since).unwrap();
    let row = |path: &str, reason: &str| json!({"path":path,"reason":reason});
    let (in_deep, grown, huge) =
        (row(&format!("{deep}in.txt"), "depth_cap"), row("grown.txt", "size_cap"), row("huge.txt", "size_cap"));
    assert_eq!(build(base.clone(), None)["skippedFiles"], json!([in_deep, grown, huge]));
    // Untouched since that version: not a change, so not a gap either.
    let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
    assert_eq!(build(base.clone(), Some(later))["skippedFiles"], json!([huge]));
    // A file that the saved version holds is read, whatever left it out.
    base.insert("grown.txt".to_owned(), "small\n".to_owned());
    base.insert(format!("{deep}in.txt"), "same\n".to_owned());
    let known = build(base.clone(), None);
    assert_eq!(known["summary"]["modifiedFileCount"], 2, "{known}");
    assert_eq!(known["summary"]["unchangedFileCount"], 1);
    assert_eq!(known["skippedFiles"], json!([huge]));
    // A text file that became binary is a gap. Only the absent file is gone.
    std::fs::write(root.join("now-binary.txt"), "\0").unwrap();
    for name in ["now-binary.txt", "deleted.txt"] {
        base.insert(name.to_owned(), "text\n".to_owned());
    }
    let result = build(base, None);
    assert_eq!(result["summary"]["removedFileCount"], 1);
    assert!(result["files"].as_array().unwrap().iter().any(|f|
        f["path"] == "deleted.txt" && f["status"] == "removed"));
    assert_eq!(result["skippedFiles"], json!([huge, row("now-binary.txt", "not_text")]));
}

#[test]
fn review_rechecks_replacement_characters_and_nuls_beyond_the_inventory_sample() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let ctx = context(root);
    let m = json!({"rootDir":root, "id":"fixture"});
    let base = ["bad.txt", "late.txt", "literal.txt"].map(|p| (p.to_string(), "before".to_string()));
    std::fs::write(root.join("bad.txt"), [0xff, 0xfe, 0xf0]).unwrap();
    std::fs::write(root.join("late.txt"), format!("{}\0", "valid".repeat(500))).unwrap();
    std::fs::write(root.join("literal.txt"), "valid \u{fffd}").unwrap();
    let result = build_compare_from_tree(&ctx, &m, "s", false, false, false, base.into(), None).unwrap();
    assert_eq!(result["summary"]["removedFileCount"], 0);
    assert_eq!(result["skippedFileCount"], 2);
    assert_eq!(result["files"][0]["path"], "literal.txt");
    assert_eq!(result["files"][0]["status"], "modified");
}
