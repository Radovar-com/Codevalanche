//! The artifact owner states what it observed and nothing else; its diff is
//! read from a real fs-journal turn snapshot.
use super::*;
use codevalanche_projects::ProjectsContext;

#[path = "frozen_host_artifacts_tests.rs"]
mod frozen_answers;

fn ctx() -> AgentContext {
    AgentContext {
        projects: ProjectsContext {
            storage_root: std::env::temp_dir(),
            profile_dir: std::env::temp_dir(),
            home_dir: std::env::temp_dir(),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: String::new(),
            authorization: None,
        },
        request_id: "req_fixture".into(),
        now: String::new(),
    }
}
fn scope() -> RunScope {
    RunScope {
        tenant_id: "local-dev".into(),
        actor_id: "local-user".into(),
        workspace_id: "w".into(),
        workspace_root: std::env::temp_dir(),
        conversation_id: "c".into(),
    }
}

#[test]
fn the_write_safety_report_is_the_incumbents_unobserved_answer_byte_for_byte() {
    // `JSON.stringify(unobservedCodevalancheDesktopWorkspaceWriteSafety())`.
    assert_eq!(
        unobserved_write_safety().to_string(),
        r#"{"format":"codevalanche.external_agent.workspace_write_safety.v1","baselineCaptured":false,"headMovedDuringRun":false,"createdPaths":[],"rewrittenPaths":[],"restoredEmptiedPaths":[],"unrestoredEmptiedPaths":[],"deletedPaths":[],"deletedTrackedPaths":[],"unobservedIgnoredPaths":[]}"#
    );
}

#[test]
fn mutation_evidence_is_absent_never_an_empty_record() {
    let evidence = NativeTurnArtifacts
        .read_mutation_evidence(&ctx(), &scope(), "run_x", &json!({}))
        .unwrap();
    assert!(evidence.undo_preimage.is_none() && evidence.workspace_mutation_audit.is_none());
    let unavailable = json!({"content": "", "unavailable": true});
    let evidence = NativeTurnArtifacts
        .read_mutation_evidence(&ctx(), &scope(), "run_x", &unavailable)
        .unwrap();
    assert!(evidence.undo_preimage.is_none());
}

fn sha(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn the_undo_preimage_is_every_changed_paths_turn_start_state() {
    let t = turn();
    let w = |p: &str, b: &[u8]| std::fs::write(t.workspace.join(p), b).unwrap();
    w("a.txt", b"one\ntwo\nthree\n");
    w("gone.txt", b"bye\n");
    w("r1.txt", b"moved\n");
    w("same.txt", b"untouched\n");
    let id = turn_id("run_undo_fixture");
    let store = TurnStore::open(&t.workspace, &t.state).unwrap();
    store.begin(&id, 1).unwrap();
    w("a.txt", b"one\n2\nthree\n");
    w("bin.dat", &[0, 1, 2]);
    w("new.txt", b"hello");
    std::fs::remove_file(t.workspace.join("gone.txt")).unwrap();
    std::fs::rename(t.workspace.join("r1.txt"), t.workspace.join("r2.txt")).unwrap();
    store.finish(&id, 2).unwrap();
    let preimage = turn_undo_preimage(&t.state, &t.workspace, "run_undo_fixture").unwrap();
    assert_eq!(
        preimage,
        json!({
            "format": "codevalanche.external_agent.undo_preimage.v1",
            "unrecoverablePaths": [],
            "files": [
                {"path": "a.txt", "previousContent": "one\ntwo\nthree\n", "contentSha256": sha(b"one\n2\nthree\n")},
                {"path": "bin.dat", "previousContent": null, "contentSha256": sha(&[0, 1, 2])},
                {"path": "gone.txt", "previousContent": "bye\n", "contentSha256": "absent"},
                {"path": "new.txt", "previousContent": null, "contentSha256": sha(b"hello")},
                {"path": "r1.txt", "previousContent": "moved\n", "contentSha256": "absent"},
                {"path": "r2.txt", "previousContent": null, "contentSha256": sha(b"moved\n")},
            ],
        })
    );
    // Key order is the incumbent's, so the persisted output hashes the same.
    assert!(preimage.to_string().starts_with(r#"{"format":"codevalanche.external_agent.undo_preimage.v1","unrecoverablePaths":[],"files":[{"path":"a.txt","previousContent":"#));
}

#[test]
fn a_binary_or_unspellable_turn_start_is_named_unrecoverable_not_mangled() {
    let t = turn();
    std::fs::write(t.workspace.join("img.bin"), [0u8, 159, 146, 150]).unwrap();
    std::fs::write(t.workspace.join("latin1.txt"), [0x63u8, 0x61, 0x66, 0xe9]).unwrap();
    std::fs::write(t.workspace.join("ok.txt"), b"fine\n").unwrap();
    let id = turn_id("run_undo_binary");
    let store = TurnStore::open(&t.workspace, &t.state).unwrap();
    store.begin(&id, 1).unwrap();
    for name in ["img.bin", "latin1.txt", "ok.txt"] {
        std::fs::write(t.workspace.join(name), b"rewritten\n").unwrap();
    }
    store.finish(&id, 2).unwrap();
    let preimage = turn_undo_preimage(&t.state, &t.workspace, "run_undo_binary").unwrap();
    assert_eq!(preimage["unrecoverablePaths"], json!(["img.bin", "latin1.txt"]));
    assert_eq!(preimage["files"], json!([{"path": "ok.txt", "previousContent": "fine\n", "contentSha256": sha(b"rewritten\n")}]));
    // A turn that changed nothing has no preimage.
    let id = turn_id("run_undo_nothing");
    store.begin(&id, 3).unwrap();
    store.finish(&id, 4).unwrap();
    assert!(turn_undo_preimage(&t.state, &t.workspace, "run_undo_nothing").is_none());
}

/// The preimage of a kept turn is read after its answer is on screen. What the
/// person saves meanwhile is not the agent's: Undo has to find it changed.
#[test]
fn an_edit_saved_after_the_turn_was_sealed_is_not_taken_for_the_agents() {
    let t = turn();
    for name in ["edited.txt", "deleted.txt"] {
        std::fs::write(t.workspace.join(name), b"before\n").unwrap();
    }
    let store = TurnStore::open(&t.workspace, &t.state).unwrap();
    let id = turn_id("run_undo_late_edit");
    store.begin(&id, 1).unwrap();
    std::fs::write(t.workspace.join("edited.txt"), b"agent\n").unwrap();
    std::fs::remove_file(t.workspace.join("deleted.txt")).unwrap();
    store.finish(&id, 2).unwrap();
    std::fs::write(t.workspace.join("edited.txt"), b"person\n").unwrap();
    std::fs::write(t.workspace.join("deleted.txt"), b"person\n").unwrap();
    let preimage = turn_undo_preimage(&t.state, &t.workspace, "run_undo_late_edit").unwrap();
    assert_eq!(preimage["files"][0]["contentSha256"], "absent");
    assert_eq!(preimage["files"][1]["contentSha256"], sha(b"agent\n"));
}

#[test]
fn closure_goes_through_the_bound_host_or_is_refused() {
    // Process-global: only meaningful while no test has bound the host.
    if bound_host().is_err() {
        let error = NativeTurnArtifacts.close_write_safety(&ctx(), &scope(), "run_x").unwrap_err();
        assert_eq!(error.code, "native_owner_unavailable");
        let error = NativeTurnArtifacts.observe_retained_write_safety(&ctx(), &scope(), "run_x").unwrap_err();
        assert_eq!(error.code, "native_owner_unavailable");
    }
}

struct Turn {
    _temp: tempfile::TempDir,
    workspace: std::path::PathBuf,
    state: std::path::PathBuf,
}
fn turn() -> Turn {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    let state = temp.path().join("profile");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::create_dir_all(&state).unwrap();
    Turn { _temp: temp, workspace, state }
}

#[test]
fn the_turn_diff_is_read_from_the_native_turn_snapshot() {
    let t = turn();
    let w = |p: &str, b: &[u8]| std::fs::write(t.workspace.join(p), b).unwrap();
    // Dirty before the turn: the diff starts from the turn-start bytes.
    w("a.txt", b"one\ntwo\nthree\n");
    w("gone.txt", b"bye\n");
    w("r1.txt", b"moved\n");
    w("same.txt", b"untouched\n");
    std::fs::write(t.workspace.join(".gitignore"), b"ignored.log\n").unwrap();
    let id = turn_id("run_diff_fixture");
    let store = TurnStore::open(&t.workspace, &t.state).unwrap();
    store.begin(&id, 1).unwrap();
    w("a.txt", b"one\n2\nthree\n");
    w("bin.dat", &[0, 1, 2]);
    w("new.txt", b"hello");
    w("ignored.log", b"not observed\n");
    std::fs::remove_file(t.workspace.join("gone.txt")).unwrap();
    std::fs::rename(t.workspace.join("r1.txt"), t.workspace.join("r2.txt")).unwrap();
    store.finish(&id, 2).unwrap();
    let artifact = turn_diff(&t.state, &t.workspace, "run_diff_fixture").unwrap();
    let expected = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n\
diff --git a/bin.dat b/bin.dat\nnew file mode 100644\nBinary files /dev/null and b/bin.dat differ\n\
diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n\
diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello\n\\ No newline at end of file\n\
diff --git a/r1.txt b/r2.txt\nsimilarity index 100%\nrename from r1.txt\nrename to r2.txt\n";
    assert_eq!(artifact["content"].as_str().unwrap(), expected);
    assert_eq!(artifact["artifactId"], "diff_external_agent");
    assert_eq!(artifact["format"], "unified_diff");
    assert!(artifact.get("omittedCreatedPaths").is_none());
    // The runtime's own path parser reads every changed path from it.
    let parsed = codevalanche_agent_runtime::runtime::diffs::parse_paths(expected);
    assert_eq!(parsed["paths"], json!(["a.txt", "bin.dat", "gone.txt", "new.txt", "r1.txt", "r2.txt"]));
}

#[test]
fn an_unknown_or_open_turn_is_refused_not_reported_empty() {
    let t = turn();
    let error = turn_diff(&t.state, &t.workspace, "run_never").unwrap_err();
    assert_eq!((error.status, error.code.as_str()), (503, "native_run_diff_unavailable"));
    let store = TurnStore::open(&t.workspace, &t.state).unwrap();
    store.begin(&turn_id("run_open"), 1).unwrap();
    assert_eq!(turn_diff(&t.state, &t.workspace, "run_open").unwrap_err().code, "native_run_diff_unavailable");
}

#[test]
fn created_files_past_the_section_cap_are_named_not_diffed() {
    let t = turn();
    let id = turn_id("run_many");
    let store = TurnStore::open(&t.workspace, &t.state).unwrap();
    store.begin(&id, 1).unwrap();
    for n in 0..diff::MAX_CREATED_SECTIONS + 2 {
        std::fs::write(t.workspace.join(format!("f{n:04}.txt")), b"x\n").unwrap();
    }
    store.finish(&id, 2).unwrap();
    let artifact = turn_diff(&t.state, &t.workspace, "run_many").unwrap();
    assert_eq!(artifact["omittedCreatedPaths"], json!(["f0256.txt", "f0257.txt"]));
    assert_eq!(artifact["content"].as_str().unwrap().matches("new file mode").count(), diff::MAX_CREATED_SECTIONS);
}

#[test]
fn hunks_keep_three_lines_of_context_and_merge_like_git() {
    use codevalanche_fs_journal::turn::{contents::{TurnChangeContents, TurnEntryKind, TurnEntrySide}, TurnChange};
    let file = |text: &str| Some(TurnEntrySide { kind: TurnEntryKind::File, bytes: Some(text.as_bytes().to_vec()), executable: false, target: None });
    let change = |before: &str, after: &str| TurnChangeContents {
        change: TurnChange { path: "f.txt".into(), kind: "modified".into(), from_path: None },
        before: file(before),
        after: file(after),
    };
    let ten = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";
    let merged = diff::render(&[change(ten, "1\nB\n3\n4\n5\n6\n7\n8\nI\n10\n")]).content;
    assert_eq!(merged, "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,10 +1,10 @@\n 1\n-2\n+B\n 3\n 4\n 5\n 6\n 7\n 8\n-9\n+I\n 10\n");
    let split = diff::render(&[change(ten, "1\nB\n3\n4\n5\n6\n7\n8\n9\nJ\n")]).content;
    assert_eq!(split, "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,5 +1,5 @@\n 1\n-2\n+B\n 3\n 4\n 5\n@@ -7,4 +7,4 @@\n 7\n 8\n 9\n-10\n+J\n");
    // Only the final newline changed.
    let eol = diff::render(&[change("a\nb", "a\nb\n")]).content;
    assert_eq!(eol, "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n");
    // Equal bytes: no section at all.
    assert_eq!(diff::render(&[change(ten, ten)]).content, "");
    assert_eq!(diff::quote_path("a/", "dir/naïve \"x\".txt"), "\"a/dir/na\\303\\257ve \\\"x\\\".txt\"");
}

#[test]
fn streamed_checkout_undo_rebases_both_sides_of_a_rename_and_hashes_all_blocks() {
    let t = turn();
    let root = dunce::canonicalize(&t.workspace).unwrap();
    let folder = root.join("worker");
    std::fs::create_dir(&folder).unwrap();
    let bytes = "worker\n".repeat(15000).into_bytes();
    std::fs::write(folder.join("z.txt"), &bytes).unwrap();
    let store = TurnStore::open(&folder, &t.state).unwrap();
    store.begin("task", 1).unwrap();
    std::fs::rename(folder.join("z.txt"), folder.join("a.txt")).unwrap();
    store.finish("task", 2).unwrap();
    let patch = turn_diff_at(&t.state, &root, &folder, "task").unwrap();
    assert!(patch["content"].as_str().unwrap().contains("rename from worker/z.txt\nrename to worker/a.txt"));
    let preimage = turn_undo_preimage_at(&t.state, &root, &folder, "task").unwrap();
    assert_eq!(preimage["files"][0]["path"], "worker/a.txt");
    assert_eq!(preimage["files"][0]["contentSha256"], sha(&bytes));
    assert_eq!(preimage["files"][1]["path"], "worker/z.txt");
    assert_eq!(preimage["files"][1]["previousContent"].as_str().unwrap().as_bytes(), bytes);
    assert_eq!(preimage["files"][1]["contentSha256"], "absent");
}

#[test]
fn an_oversized_creation_keeps_its_sealed_digest_after_a_human_save() {
    let t = turn();
    let id = turn_id("run_undo_large_creation");
    let file = t.workspace.join("large.txt");
    let store = TurnStore::open(&t.workspace, &t.state).unwrap();
    store.begin(&id, 1).unwrap();
    let original = vec![b'x'; MAX_SIDE_BYTES as usize + 1];
    std::fs::write(&file, &original).unwrap();
    store.finish(&id, 2).unwrap();
    std::fs::write(&file, b"human").unwrap();
    let image = turn_undo_preimage(&t.state, &t.workspace, "run_undo_large_creation").unwrap();
    assert_eq!(image["files"][0]["contentSha256"], sha(&original));
    assert_ne!(image["files"][0]["contentSha256"], sha(b"human"));
    assert!(store.undo(&id, 3).is_err());
    assert_eq!(std::fs::read(file).unwrap(), b"human");
}

#[test]
fn operation_undo_refuses_the_human_replacement_of_a_large_creation() {
    use codevalanche_agent_runtime::workspace::{undo, undo_record};
    use codevalanche_projects::registry;
    let t = turn();
    let mut c = ctx().projects;
    c.storage_root = t._temp.path().join("workspaces");
    c.home_dir = t._temp.path().join("home");
    c.profile_dir = t.state;
    c.now = "2026-10-29T10:00:00.000Z".into();
    for dir in [&c.storage_root, &c.home_dir] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let made = registry::handle(&c, "POST", None, &Default::default(),
        &json!({"name":"Large creation","rootDir":t.workspace,"startRequestId":"csr_undo_large_creation"})).unwrap();
    let id = made["workspace"]["id"].as_str().unwrap();
    let manifest = registry::get(&c, id).unwrap();
    let root = c.root(&manifest).unwrap();
    let file = root.join("large.txt");
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    store.begin("large", 1).unwrap();
    std::fs::write(&file, vec![b'x'; MAX_SIDE_BYTES as usize + 1]).unwrap();
    store.finish("large", 2).unwrap();
    std::fs::write(&file, b"human").unwrap();
    let image = turn_undo_preimage(&c.profile_dir, &root, "large").unwrap();
    let state = json!({"toolCalls":[{"toolCallId":"external_large","capabilityId":"external_agent.run",
        "status":"resolved","output":{"undoPreimage":image}}]});
    undo_record::record_native_turn(&c, id, &state, &c.now).unwrap();
    let plan = undo::plan(&c, &manifest, Some("large")).unwrap();
    assert_eq!(plan["mode"], "operation");
    let request = json!({"reviewedSelection":{"workspaceId":id,"runId":"large","conversationId":"c",
        "operationRunId":plan["operationRunId"],"operationRevision":plan["operationRevision"],
        "affectedPaths":plan["affectedPaths"]}});
    let reply = undo::handle(&c, &manifest, &request).unwrap();
    assert_eq!(reply.status, 409, "{:?}", reply.body);
    assert_eq!(reply.body["plan"]["code"], "operation_post_state_conflict");
    assert_eq!(std::fs::read(file).unwrap(), b"human");
    assert_eq!(undo::plan(&c, &manifest, Some("large")).unwrap(), plan);
}
