use codevalanche_projects::{snapshots, ProjectsContext};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn fixture() -> (tempfile::TempDir, ProjectsContext, Value, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("storage"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T12:00:00.000Z".into(),
        authorization: None,
    };
    let root = ctx.workspace_dir("fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let m = json!({
        "id":"fixture","tenantId":ctx.tenant_id,"ownerId":ctx.owner_id,"rootDir":root,
        "name":"Fixture","slug":"fixture","templateId":"general_code_project",
        "fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,
        "gitInitialized":false,"gitManagement":"codevalanche"
    });
    codevalanche_projects::fs::write_json(&root.join(".creator/workspace.json"), &m).unwrap();
    (dir, ctx, m, root)
}

fn selective_file(before: &str, after: &str, mixed: &str) {
    use codevalanche_projects::{compare, files};
    let (_dir, ctx, m, root) = fixture();
    let snapshot = snapshots::record(
        &ctx, &m, "file_save", "user", "Before review",
        vec![snapshots::snapshot_file("a.txt", None, Some(before))], None,
    ).unwrap();
    let path = root.join("a.txt");
    std::fs::write(&path, after).unwrap();
    let query = BTreeMap::from([
        ("snapshotId".to_owned(), snapshot["id"].as_str().unwrap().to_owned()),
        ("ignoreWhitespace".to_owned(), "0".to_owned()),
    ]);
    let full = compare::handle(&ctx, &m, "GET", "compare", &query, &Value::Null).unwrap();
    let diff = &full["compare"]["files"][0];
    let hunks = diff["hunks"].as_array().unwrap();
    assert_eq!(hunks.len(), 2);
    let select = |first: &str, second: &str, expected: &str| {
        let body = json!({
            "runId":"fixture", "snapshotId":snapshot["id"], "path":"a.txt",
            "diffSha256":diff["diffSha256"], "choices":[
                {"hunkId":hunks[0]["id"], "decision":first},
                {"hunkId":hunks[1]["id"], "decision":second}
            ]
        });
        let result = compare::handle(
            &ctx, &m, "POST", "compare/selective-apply", &BTreeMap::new(), &body,
        ).unwrap();
        let p = &result["proposal"];
        assert_eq!(p["action"], "write");
        assert_eq!(p["content"], expected);
        assert_eq!(p["receipt"]["proposalContentSha256"], snapshots::sha256(expected));
        assert_eq!(p["expectedPreviousContentSha256"], snapshots::sha256(after));
        p.clone()
    };
    let p = select("accepted", "rejected", mixed);
    select("accepted", "accepted", after);
    select("rejected", "rejected", before);
    assert_eq!(std::fs::read(&path).unwrap(), after.as_bytes());
    let saved = files::handle(&ctx, &m, "PUT", "files", &BTreeMap::new(), &json!({
        "path":"a.txt", "content":p["content"], "selectiveApplyReceipt":p["receipt"],
        "expectedPreviousContentSha256":p["expectedPreviousContentSha256"]
    })).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), mixed.as_bytes());
    assert_eq!(saved["selectiveApplyCompletion"]["appliedResultSha256"], snapshots::sha256(mixed));
}

#[test]
fn selective_review_preserves_the_final_newline() {
    // The final separator falls outside both three-line context windows.
    for (old, new) in [("", ""), ("", "\n"), ("\n", "")] {
        let base = "first\n1\n2\n3\n4\n5\n6\n7\n8\n9\nlast\na\nb\nc\nd";
        let current = base.replace("first", "FIRST").replace("last", "LAST");
        selective_file(
            &format!("{base}{old}"),
            &format!("{current}{new}"),
            &format!("{}{new}", base.replace("first", "FIRST")),
        );
    }
}

#[test]
fn selective_review_preserves_mixed_line_endings() {
    // An insertion shifts the second hunk. Its context and the gap must stay aligned.
    let base = "1\n2\n3\n4\n5\n6\n7\n8\n9\nold\na\nb\nc\nd\n";
    for (old, new) in [("\r\n", "\n"), ("\n", "\r\n"), ("\n", "\n")] {
        let before = base.replace('\n', old);
        let mut mixed = format!("inserted\n{base}").replace('\n', new);
        if old == new {
            mixed = mixed.replace("5\n", "5\r\n").replace("old\n", "old\r\n").replace("b\n", "b\r\n");
        }
        selective_file(&before, &mixed.replace("old", "new"), &mixed);
    }
    // Restoring a deleted last line needs a separator after the new last
    // context line, even when the file on disk has no final newline.
    let prefix = "first\n1\n2\n3\n4\n5\n6\n7\n8\n9";
    let disk = prefix.replace("first", "FIRST").replace('\n', "\r\n");
    selective_file(&format!("{prefix}\nremoved\n"), &disk, &format!("{disk}\r\nremoved"));
}

fn restore(files: &[(&str, &str, &str)], changed_after_review: bool) {
    let (_dir, ctx, m, root) = fixture();
    let entries = files.iter().map(|(path, original, _)| {
        std::fs::write(root.join(path), original).unwrap();
        snapshots::snapshot_file(path, Some(original), Some(original))
    }).collect();
    let snapshot = snapshots::record(&ctx, &m, "file_save", "user", "Saved", entries, None).unwrap();
    let id = snapshot["id"].as_str().unwrap();
    let detail = snapshots::read_detail(&ctx, &m, id, true).unwrap();
    for (i, (path, original, later)) in files.iter().enumerate() {
        assert_eq!(detail["files"][i]["content"], *original);
        std::fs::write(root.join(path), later).unwrap();
    }
    let post = |body: Value| {
        snapshots::handle(&ctx, &m, "POST", &format!("snapshots/{id}"), &BTreeMap::new(), &body)
    };
    let failure = post(json!({"action":"restore"})).unwrap_err();
    assert_eq!(failure.code, "snapshot_restore_conflicts_unreviewed");
    let mut authority = failure.details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
    assert_eq!(authority["conflicts"].as_array().unwrap().len(), files.len());
    for (path, _, later) in files {
        assert_eq!(std::fs::read(root.join(path)).unwrap(), later.as_bytes());
    }
    if changed_after_review {
        let changed = root.join(files[1].0);
        std::fs::write(&changed, "another edit\n").unwrap();
        let stale = post(json!({"action":"restore","reviewedConflictAuthority":authority})).unwrap_err();
        assert_eq!(stale.code, "snapshot_restore_conflict_authority_stale");
        assert_eq!(std::fs::read(root.join(files[0].0)).unwrap(), files[0].2.as_bytes());
        assert_eq!(std::fs::read(&changed).unwrap(), b"another edit\n");
        let updated = stale.details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
        assert_ne!(authority, updated);
        authority = updated;
    }
    let response = post(json!({"action":"restore","reviewedConflictAuthority":authority})).unwrap();
    let report = &response["result"]["recoveryReport"];
    for (path, original, _) in files {
        assert_eq!(std::fs::read(root.join(path)).unwrap(), original.as_bytes(), "{report}");
    }
    assert_eq!(response["ok"], true);
    assert_eq!(report["result"], "full");
    assert_eq!(report["completedIntendedScope"], true);
    assert!(report["surfaces"].as_array().unwrap().iter().any(|s| {
        s["surface"] == "filesystem" && s["state"] == "verified"
    }));
    let unchanged = post(json!({"action":"restore"})).unwrap();
    assert_eq!(unchanged["result"]["fileChanges"], json!([]));
    assert_eq!(unchanged["result"]["recoveryReport"]["result"], "full");
}

#[test]
fn snapshot_review_refuses_an_oversized_preimage_before_requesting_consent() {
    let (_dir, ctx, m, root) = fixture();
    let snapshot = snapshots::record(&ctx, &m, "file_save", "user", "Saved",
        vec![snapshots::snapshot_file("moved.txt", None, Some("small"))], None).unwrap();
    let path = root.join("moved.txt");
    let bytes = 16 * 1024 * 1024 + 1;
    std::fs::File::create(&path).unwrap().set_len(bytes).unwrap();
    let error = snapshots::restore(&ctx, &m, snapshot["id"].as_str().unwrap(), None).unwrap_err();
    assert_eq!(error.code, "mutation_engine_failed");
    assert_eq!(error.message, "snapshot_preimage_invalid");
    assert_eq!(path.metadata().unwrap().len(), bytes);
}

#[test]
fn invalid_utf8_is_not_a_match_for_the_replacement_character() {
    let (_dir, ctx, m, root) = fixture();
    let snapshot = snapshots::record(&ctx, &m, "file_save", "user", "Saved",
        vec![snapshots::snapshot_file("a.txt", None, Some("�"))], None).unwrap();
    std::fs::write(root.join("a.txt"), [0xff]).unwrap();
    let response = snapshots::restore(&ctx, &m, snapshot["id"].as_str().unwrap(), None);
    assert!(response.is_err());
    assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), [0xff]);
}

#[test]
fn unchanged_lf_convention() {
    restore(&[("a.txt", "a\nb\n", "other\n")], false);
}

#[test]
fn absent_at_capture_and_still_absent_needs_no_write() {
    let (_dir, ctx, m, root) = fixture();
    let files = vec![snapshots::snapshot_file("absent.txt", Some("before"), None)];
    let snapshot = snapshots::record(&ctx, &m, "file_operation", "user", "Absent", files, None).unwrap();
    let id = snapshot["id"].as_str().unwrap();
    let result = snapshots::restore(&ctx, &m, id, None).unwrap();
    assert_eq!(result["fileChanges"], json!([]));
    assert_eq!(result["recoveryReport"]["result"], "full");
    assert_eq!(result["recoveryReport"]["completedIntendedScope"], true);
    assert!(!root.join("absent.txt").try_exists().unwrap());
}

#[test]
fn missing_now_requires_explicit_review_before_recreating_captured_bytes() {
    let (_dir, ctx, m, root) = fixture();
    let original = "\u{feff}selected\r\n";
    let files = vec![snapshots::snapshot_file("stored.txt", None, Some(original))];
    let snapshot = snapshots::record(&ctx, &m, "file_save", "user", "Saved", files, None).unwrap();
    let id = snapshot["id"].as_str().unwrap();
    let failed = snapshots::restore(&ctx, &m, id, None).unwrap_err();
    assert_eq!(failed.code, "snapshot_restore_conflicts_unreviewed");
    let authority = failed.details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
    assert_eq!(authority["conflicts"][0]["expectedCurrentContentSha256"], "absent");
    assert!(!root.join("stored.txt").try_exists().unwrap());
    let result = snapshots::restore(&ctx, &m, id, Some(&authority)).unwrap();
    assert_eq!(result["recoveryReport"]["result"], "full");
    assert_eq!(std::fs::read(root.join("stored.txt")).unwrap(), original.as_bytes());
}

#[test]
fn changed_text_and_newlines() {
    restore(&[("a.txt", "a\nb\n", "other\r\n")], false);
}

#[test]
fn only_newlines_changed() {
    restore(&[("a.txt", "a\nb\n", "a\r\nb\r\n")], false);
}

#[test]
fn only_bom_changed() {
    restore(&[("a.txt", "a\nb\n", "\u{feff}a\nb\n")], false);
}

#[test]
fn stale_review_of_one_file_prevents_both_writes_until_confirmed_again() {
    restore(&[
        ("a.txt", "\u{feff}a\r\nb\r\n", "other\n"),
        ("b.txt", "first\r\nsecond\n", "second\n"),
    ], true);
}

/// A file already gone is already restored: the rest is brought back.
#[test]
fn a_file_recorded_as_deleted_and_already_gone_does_not_stop_the_others() {
    let (_dir, ctx, m, root) = fixture();
    let files = vec![snapshots::snapshot_file("kept.ts", None, Some("original\n")), snapshots::snapshot_file("gone.ts", Some("before"), None)];
    let snapshot = snapshots::record(&ctx, &m, "file_save", "user", "Mixed", files, None).unwrap();
    std::fs::write(root.join("kept.ts"), "changed later\n").unwrap();
    let id = snapshot["id"].as_str().unwrap();
    let refused = snapshots::restore(&ctx, &m, id, None).unwrap_err();
    let authority = refused.details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
    assert_eq!(authority["conflicts"].as_array().unwrap().len(), 1);
    let result = snapshots::restore(&ctx, &m, id, Some(&authority)).unwrap();
    assert_eq!(result["recoveryReport"]["result"], "full");
    assert_eq!(std::fs::read_to_string(root.join("kept.ts")).unwrap(), "original\n");
    assert!(!root.join("gone.ts").try_exists().unwrap());
}

/// What a file imports or how it looks is the person's, as when they save it.
#[test]
fn a_restore_brings_back_a_file_whatever_it_imports_but_never_a_credential() {
    let (_dir, ctx, m, root) = fixture();
    let restore = |path: &str, content: &str| {
        let files = vec![snapshots::snapshot_file(path, None, Some(content))];
        let snapshot = snapshots::record(&ctx, &m, "file_save", "user", "Saved", files, None).unwrap();
        let id = snapshot["id"].as_str().unwrap();
        let refused = snapshots::restore(&ctx, &m, id, None).unwrap_err();
        let authority = refused.details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
        snapshots::restore(&ctx, &m, id, Some(&authority))
    };
    for (path, content) in [
        ("app/bad/page.tsx", "export default function BadPage() {\n  return <main><button style={{ color: '#fff' }}>Unsafe</button></main>\n}\n"),
        ("app/import/page.tsx", "import { GhostControl } from \"@/components/ui\"\nexport default () => <GhostControl />\n"),
    ] {
        restore(path, content).unwrap_or_else(|e| panic!("{path}: {} {}", e.code, e.message));
        assert_eq!(std::fs::read_to_string(root.join(path)).unwrap(), content);
    }    let token = format!("const t = '{}{}'\n", "ghp_", "A1b2".repeat(9));
    assert_eq!(restore("app/token.ts", &token).unwrap_err().code, "conformance_hard_gate");
    assert!(!root.join("app/token.ts").exists());
}
