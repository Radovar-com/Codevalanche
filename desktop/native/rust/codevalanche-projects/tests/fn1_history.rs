mod support;
use codevalanche_projects::compare::file_diff;
use serde_json::Value;

use codevalanche_projects::{git, search, snapshots, ProjectsContext};
use std::{collections::BTreeMap, path::{Path, PathBuf}};
fn sandbox() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent = std::env::var_os("FN1_TEST_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tools")
        });
    std::fs::create_dir_all(&parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let root = dir.path().join("workspaces/local-dev/cws_fixture");
    std::fs::create_dir_all(&root).unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("workspaces"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-28T12:00:00.000Z".into(),
        authorization: None,
    };
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn1/search-node-oracle.json"
    ))
    .unwrap();
    let mut m = fixture["workspace"].clone();
    m["id"] = serde_json::json!("cws_fixture");
    m["rootDir"] = serde_json::json!(root);
    m["createdAt"] = serde_json::json!(ctx.now);
    m["updatedAt"] = serde_json::json!(ctx.now);
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    std::fs::write(
        root.join(".creator/workspace.json"),
        serde_json::to_vec_pretty(&m).unwrap(),
    )
    .unwrap();
    (dir, ctx, m)
}

#[test]
fn fn1_snapshot_reads_node_disk_and_verifies_integrity() {
    let (_dir, ctx, m) = sandbox();
    let oracle: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn1/history-node-oracle.json"
    ))
    .unwrap();
    let mut detail = oracle["snapshots"]["detail"].clone();
    let mut index = oracle["snapshots"]["index"].clone();
    detail["workspaceId"] = m["id"].clone();
    index["workspaceId"] = m["id"].clone();
    index["snapshots"][0]["workspaceId"] = m["id"].clone();
    index["snapshots"][0]["detailSha256"] = serde_json::json!(snapshots::detail_hash(&detail));
    let base = ctx.metadata_root(&m).unwrap().join(".creator/snapshots");
    std::fs::create_dir_all(&base).unwrap();
    let sid = detail["id"].as_str().unwrap().to_string();
    std::fs::write(
        base.join(format!("{sid}.json")),
        serde_json::to_vec(&detail).unwrap(),
    )
    .unwrap();
    std::fs::write(base.join("index.json"), serde_json::to_vec(&index).unwrap()).unwrap();
    assert_eq!(
        snapshots::read_detail(&ctx, &m, &sid, true).unwrap(),
        detail
    );
    assert_eq!(snapshots::read_index(&ctx, &m).unwrap(), index);
    detail["files"][0]["content"] = serde_json::json!("tampered");
    std::fs::write(
        base.join(format!("{sid}.json")),
        serde_json::to_vec(&detail).unwrap(),
    )
    .unwrap();
    assert_eq!(
        snapshots::read_detail(&ctx, &m, &sid, true)
            .unwrap_err()
            .code,
        "snapshot_detail_integrity_mismatch"
    );
}
#[test]
fn fn1_snapshot_record_retains_forty_and_restores_reviewed_conflicts() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    std::fs::write(root.join("hello.txt"), "old\n").unwrap();
    let s = snapshots::record(
        &ctx,
        &m,
        "file_save",
        "user",
        "Saved hello",
        vec![snapshots::snapshot_file(
            "hello.txt",
            Some("old\n"),
            Some("old\n"),
        )],
        None,
    )
    .unwrap();
    std::fs::write(root.join("hello.txt"), "new\n").unwrap();
    let e = snapshots::restore(&ctx, &m, s["id"].as_str().unwrap(), None).unwrap_err();
    assert_eq!(e.code, "snapshot_restore_conflicts_unreviewed");
    let authority = e.details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
    let result = snapshots::restore(&ctx, &m, s["id"].as_str().unwrap(), Some(&authority)).unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("hello.txt")).unwrap(),
        "old\n"
    );
    assert_eq!(result["fileChanges"][0]["path"], "hello.txt");
    for _ in 0..40 {
        snapshots::record(
            &ctx,
            &m,
            "file_save",
            "user",
            "Saved hello",
            vec![snapshots::snapshot_file(
                "hello.txt",
                Some("old\n"),
                Some("old\n"),
            )],
            None,
        )
        .unwrap();
    }
    let i = snapshots::read_index(&ctx, &m).unwrap();
    assert_eq!(i["snapshots"].as_array().unwrap().len(), 40);
    assert_eq!(i["retentionReceipt"]["cleanupState"], "complete");
}

#[test]
fn fn1_git_freshness_and_containment() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    assert_eq!(
        git::status(&root).unwrap_err().code,
        "inside_another_repository"
    );
    git::run(&root, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&root, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&root, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(root.join("hello.txt"), "old\n").unwrap();
    git::run(&root, &["add", "hello.txt"]).unwrap();
    git::run(&root, &["commit", "-m", "fixture"]).unwrap();
    std::fs::write(root.join("hello.txt"), "new\n").unwrap();
    let first = git::status(&root).unwrap();
    assert_eq!(first["unstaged"][0]["path"], "hello.txt");
    std::fs::write(root.join("fresh.txt"), "fresh\n").unwrap();
    let second = git::status(&root).unwrap();
    assert_ne!(first["statusToken"], second["statusToken"]);
    let stale = serde_json::json!({"action":"stage","paths":["hello.txt"],"statusToken":first["statusToken"]});
    assert_eq!(
        git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &stale)
            .unwrap_err()
            .code,
        "status_stale"
    );
    let stage = serde_json::json!({"action":"stage","paths":["hello.txt"],"statusToken":second["statusToken"]});
    let result = git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &stage).unwrap();
    assert_eq!(result["changes"]["staged"][0]["path"], "hello.txt");
    let child = root.join("child");
    std::fs::create_dir(&child).unwrap();
    assert_eq!(
        git::status(&child).unwrap_err().code,
        "inside_another_repository"
    );
}
#[test]
fn fn1_checkpoint_capture_and_restore_rescue() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    std::fs::write(root.join("hello.txt"), "hello\n").unwrap();
    let bundle = snapshots::capture_checkpoint(&ctx, &m).unwrap();
    assert_eq!(bundle["version"], 2);
    std::fs::write(root.join("hello.txt"), "changed\n").unwrap();
    std::fs::write(root.join("new.txt"), "new\n").unwrap();
    let plan = snapshots::plan_checkpoint(&ctx, &m, bundle["id"].as_str().unwrap()).unwrap();
    assert_eq!(plan["summary"]["restoreReplace"], 1);
    assert_eq!(plan["summary"]["restoreDelete"], 1);
    let bad = snapshots::apply_checkpoint(
        &ctx,
        &m,
        bundle["id"].as_str().unwrap(),
        Some(&"0".repeat(64)),
    )
    .unwrap_err();
    assert_eq!(bad.code, "checkpoint_restore_plan_stale");
    let result = snapshots::apply_checkpoint(
        &ctx,
        &m,
        bundle["id"].as_str().unwrap(),
        plan["planSha256"].as_str(),
    )
    .unwrap();
    assert_eq!(result["status"], "restored");
    assert_eq!(
        std::fs::read_to_string(root.join("hello.txt")).unwrap(),
        "hello\n"
    );
    assert!(!root.join("new.txt").exists());
    let rescued =
        snapshots::plan_checkpoint(&ctx, &m, result["rescue"]["bundleId"].as_str().unwrap())
            .unwrap();
    assert_eq!(rescued["summary"]["restoreAdd"], 1);
}

#[test]
fn fn1_running_review_returns_bounded_summary_with_the_legacy_preview_totals() {
    use codevalanche_projects::{compare, fs::json_stringify};
    use serde_json::json;

    let (_dir, ctx, manifest) = sandbox();
    let root = ctx.root(&manifest).unwrap();
    let wide_before = vec!["wide before ".repeat(12); 600].join("\n");
    let wide_after = vec!["wide after ".repeat(12); 600].join("\n");
    let long_removed = vec!["old"; 130].join("\n");
    let long_added = vec!["new"; 150].join("\n");
    let snapshot = snapshots::record(
        &ctx,
        &manifest,
        "file_save",
        "user",
        "Before running review",
        vec![
            snapshots::snapshot_file("alpha.ts", None, Some("old\nkeep")),
            snapshots::snapshot_file("deleted.ts", None, Some("gone")),
            snapshots::snapshot_file("wide.ts", None, Some(&wide_before)),
            snapshots::snapshot_file("z-fallback.ts", None, Some(&long_removed)),
        ],
        None,
    ).unwrap();
    for (path, content) in [
        ("alpha.ts", "new\nkeep\nplus"),
        ("new.ts", "added"),
        ("wide.ts", wide_after.as_str()),
        ("z-fallback.ts", long_added.as_str()),
        ("next-env.d.ts", "generated"),
    ] {
        std::fs::write(root.join(path), content).unwrap();
    }
    let mut query = BTreeMap::from([("snapshotId".into(), snapshot["id"].as_str().unwrap().into())]);
    let full = compare::handle(&ctx, &manifest, "GET", "compare", &query, &Value::Null).unwrap();
    query.insert("view".into(), "running-review".into());
    let compact = compare::handle(&ctx, &manifest, "GET", "compare", &query, &Value::Null).unwrap();
    // Logical lines, independent of how many fit in the preview. Only
    // "keep" survives in alpha.ts. No lines match in the two rewrites.
    let added = 2 + 1 + wide_after.lines().count() + long_added.lines().count();
    let deleted = 1 + 1 + wide_before.lines().count() + long_removed.lines().count();
    assert_eq!((added, deleted), (753, 732));
    assert_eq!(compact, json!({"ok":true,"runningReview":{
        "fileCount":5,"addedLineCount":added,"deletedLineCount":deleted,"firstChangedPath":"alpha.ts"
    }}));
    assert!(full["compare"]["files"].as_array().unwrap().iter().any(|file| file["hunks"].as_array().is_some_and(|hunks| !hunks.is_empty())));
    let full_bytes = json_stringify(&full, false).len();
    let summary_bytes = json_stringify(&compact, false).len();
    assert!(summary_bytes <= 2 * 1024);
    assert!(summary_bytes * 10 < full_bytes);
    println!("running review response bytes: full {full_bytes}, summary {summary_bytes}");
}

#[test]
fn fn1_selective_receipt_consumption_replay_and_completion() {
    use codevalanche_projects::{compare, files};
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    std::fs::write(root.join("hello.txt"), "before\r\n").unwrap();
    let snapshot = snapshots::record(
        &ctx,
        &m,
        "file_save",
        "user",
        "Before",
        vec![snapshots::snapshot_file(
            "hello.txt",
            None,
            Some("before\r\n"),
        )],
        None,
    )
    .unwrap();
    std::fs::write(root.join("hello.txt"), "after\r\n").unwrap();
    let diff = file_diff("hello.txt", Some("before\r\n"), Some("after\r\n"), false);
    let request = serde_json::json!({"conversationId":"default","runId":"run-fixture","snapshotId":snapshot["id"],"path":"hello.txt","diffSha256":diff["diffSha256"],"choices":diff["hunks"].as_array().unwrap().iter().map(|h|serde_json::json!({"hunkId":h["id"],"decision":"rejected"})).collect::<Vec<_>>()});
    let proposal = compare::proposal(&ctx, &m, &request).unwrap();
    assert_eq!(proposal["content"], "before\r\n");
    let mut forged = proposal["receipt"].clone();
    forged["path"] = serde_json::json!("other.txt");
    assert_eq!(
        compare::verify_consume_receipt(
            &ctx,
            &m,
            &forged,
            "hello.txt",
            "write",
            Some(&snapshots::sha256("before\r\n")),
            proposal["expectedPreviousContentSha256"].as_str().unwrap()
        )
        .unwrap_err()
        .details
        .unwrap()["reason"],
        "forged"
    );
    let saved=files::handle(&ctx,&m,"PUT","files",&BTreeMap::new(),&serde_json::json!({"path":"hello.txt","content":proposal["content"],"expectedPreviousContentSha256":proposal["expectedPreviousContentSha256"],"selectiveApplyReceipt":proposal["receipt"]})).unwrap();
    assert_eq!(
        saved["selectiveApplyCompletion"]["kind"],
        "review.apply_set_materialized"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("hello.txt")).unwrap(),
        "before\r\n"
    );
    let e = compare::verify_consume_receipt(
        &ctx,
        &m,
        &proposal["receipt"],
        "hello.txt",
        "write",
        Some(&snapshots::sha256("before\r\n")),
        proposal["expectedPreviousContentSha256"].as_str().unwrap(),
    )
    .unwrap_err();
    assert_eq!(e.details.unwrap()["reason"], "consumed");
}

#[test]
fn fn1_two_reviewed_files_of_one_run_leave_the_project_writable() {
    use codevalanche_projects::{compare, files};
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    let put = |body: Value| files::handle(&ctx, &m, "PUT", "files", &BTreeMap::new(), &body);
    for path in ["one.txt", "two.txt"] {
        let before = vec![snapshots::snapshot_file(path, None, Some("before\n"))];
        let snapshot =
            snapshots::record(&ctx, &m, "file_save", "user", "Before", before, None).unwrap();
        std::fs::write(root.join(path), "after\n").unwrap();
        let diff = file_diff(path, Some("before\n"), Some("after\n"), false);
        let choices = diff["hunks"].as_array().unwrap().iter()
            .map(|h| serde_json::json!({"hunkId":h["id"],"decision":"rejected"})).collect::<Vec<_>>();
        let proposal = compare::proposal(&ctx, &m, &serde_json::json!({"conversationId":"default","runId":"run-fixture","snapshotId":snapshot["id"],"path":path,"diffSha256":diff["diffSha256"],"choices":choices})).unwrap();
        put(serde_json::json!({"path":path,"content":proposal["content"],"expectedPreviousContentSha256":proposal["expectedPreviousContentSha256"],"selectiveApplyReceipt":proposal["receipt"]})).unwrap();
        assert_eq!(std::fs::read_to_string(root.join(path)).unwrap(), "before\n");
    }
    put(serde_json::json!({"path":"ordinary.txt","content":"text\n","expectedPreviousContentSha256":"absent"})).unwrap();
}

#[test]
fn fn1_replace_apply_undo_and_mixed_newline_verification() {
    for mixed in [false, true] {
        let (_dir, ctx, m) = sandbox();
        let root = ctx.root(&m).unwrap();
        let content = if mixed { "old\r\nold\n" } else { "old\nold\n" };
        std::fs::write(root.join("hello.txt"), content).unwrap();
        let report =
            search::search(&ctx, &m, &BTreeMap::from([("query".into(), "old".into())])).unwrap();
        let file = &report["files"][0];
        let selections=file["matches"].as_array().unwrap().iter().map(|v|serde_json::json!({"path":file["path"],"preimageSha256":file["contentSha256"],"startOffset":v["startOffset"],"endOffset":v["endOffset"],"byteStart":v["byteStart"],"byteEnd":v["byteEnd"],"matchText":v["matchText"]})).collect::<Vec<_>>();
        let mut request = serde_json::json!({"query":"old","replacement":"$literal","selections":selections,"dirtyPaths":[]});
        let plan = search::plan(&ctx, &m, &request).unwrap();
        request["expectedPlanSha256"] = plan["planSha256"].clone();
        let applied = search::apply(&ctx, &m, &request).unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("hello.txt")).unwrap(),
            content.replace("old", "$literal")
        );
        let undo = serde_json::json!({"undoSnapshotId":applied["undoSnapshotId"],"acknowledgeExternalChanges":false});
        std::fs::write(root.join("hello.txt"), "external\n").unwrap();
        let stale = search::undo(&ctx, &m, &undo).unwrap_err();
        assert_eq!(stale.code, "undo_stale");
        let mut reviewed = undo;
        reviewed["reviewedStateSha256"] = stale.details.unwrap()["reviewedStateSha256"].clone();
        reviewed["acknowledgeExternalChanges"] = serde_json::json!(true);
        search::undo(&ctx, &m, &reviewed).unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("hello.txt")).unwrap(),
            content
        );
    }
}
#[test]
fn fn1_checkpoint_route_requires_owner_projection() {
    let (_dir, ctx, m) = sandbox();
    let body = serde_json::json!({"action":"capture-checkpoint-bundle"});
    assert_eq!(
        snapshots::handle(&ctx, &m, "POST", "snapshots", &BTreeMap::new(), &body)
            .unwrap_err()
            .code,
        "checkpoint_runtime_sources_unavailable"
    );
    let projection = serde_json::json!({"state":"not-collected","note":"No validated events were observed.","artifacts":[]});
    let sources = snapshots::CheckpointRuntimeSources {
        tool_approval: projection.clone(),
        usage_budget: projection.clone(),
        runtime_generation: projection.clone(),
        mcp_operations: projection,
    };
    let captured = snapshots::handle_with_sources(
        &ctx,
        &m,
        "POST",
        "snapshots",
        &BTreeMap::new(),
        &body,
        Some(&sources),
    )
    .unwrap();
    assert_eq!(
        captured["bundle"]["surfaces"][6]["note"],
        "No Agent tool/approval receipts were observed for this workspace."
    );
    assert_eq!(
        captured["bundle"]["surfaces"][6]["artifacts"],
        serde_json::json!([])
    );
}
#[test]
fn fn1_git_worktrees_refuse_unreviewed_work() {
    let (_dir, ctx, mut m) = sandbox();
    let root = ctx.root(&m).unwrap();
    git::run(&root, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&root, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&root, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(root.join("hello.txt"), "old\n").unwrap();
    git::run(&root, &["add", "hello.txt"]).unwrap();
    git::run(&root, &["commit", "-m", "fixture"]).unwrap();
    m["gitInitialized"] = serde_json::json!(true);
    let request =
        serde_json::json!({"action":"worktree-create","branch":"test-branch","createBranch":true});
    let made = git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &request).unwrap();
    assert_eq!(made["ok"], true, "{made}");
    let target = PathBuf::from(made["worktreePath"].as_str().unwrap());
    std::fs::write(target.join("new.txt"), "new\n").unwrap();
    let remove = serde_json::json!({"action":"worktree-remove","worktreePath":made["worktreePath"],"originalBranch":"main"});
    let refused = git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &remove).unwrap();
    assert_eq!(refused["reason"], "would_discard_work", "{refused}");
    assert_eq!(
        refused["inspection"]["uncommittedFiles"],
        serde_json::json!(["?? new.txt"])
    );
    let mut confirmed = remove;
    confirmed["discardChanges"] = serde_json::json!(true);
    assert_eq!(
        git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &confirmed).unwrap()["ok"],
        true
    );
    assert!(!target.exists());
}
#[cfg(windows)]
#[test]
fn fn1_mission_worktree_creation_fits_the_windows_git_path_budget() {
    use std::os::windows::ffi::OsStrExt;
    let (dir, mut ctx, mut manifest) = sandbox();
    let suffix = PathBuf::from("local-dev").join("cws_fixture");
    let base_units = dir.path().join(&suffix).as_os_str().encode_wide().count();
    ctx.storage_root = dir.path().join("p".repeat(174 - base_units - 1));
    let root = ctx.storage_root.join(suffix);
    assert_eq!(root.as_os_str().encode_wide().count(), 174);
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    manifest["rootDir"] = serde_json::json!(root);
    manifest["gitInitialized"] = serde_json::json!(true);
    std::fs::write(root.join(".creator/workspace.json"), serde_json::to_vec(&manifest).unwrap()).unwrap();
    git::run(&root, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&root, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&root, &["config", "user.email", "fixture@example.test"]).unwrap();
    git::run(&root, &["config", "core.autocrlf", "false"]).unwrap();
    std::fs::write(root.join("hello.txt"), "fixture\n").unwrap();
    git::run(&root, &["add", "hello.txt"]).unwrap();
    git::run(&root, &["commit", "-m", "fixture"]).unwrap();
    let head = git::run(&root, &["rev-parse", "HEAD"]).unwrap();

    let branch = "projects/worker-0123456789abcdef1234";
    let request = serde_json::json!({"action":"worktree-create","branch":branch,"createBranch":true});
    let result = git::handle(&ctx, &manifest, "POST", "git", &BTreeMap::new(), &request).unwrap();
    assert_eq!(result["ok"], true, "{result}");
    let checkout = PathBuf::from(result["worktreePath"].as_str().unwrap());
    assert_eq!(checkout.parent(), Some(root.join(".creator-worktrees").as_path()));
    assert_eq!(git::run(&checkout, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(git::run(&checkout, &["branch", "--show-current"]).unwrap().trim(), branch);
    assert_eq!(std::fs::read_to_string(checkout.join("hello.txt")).unwrap(), "fixture\n");
}

#[test]
fn fn1_worktree_remove_canonicalizes_before_managed_containment() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    git::run(&root, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&root, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&root, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(root.join("hello.txt"), "old\n").unwrap();
    git::run(&root, &["add", "hello.txt"]).unwrap();
    git::run(&root, &["commit", "-m", "fixture"]).unwrap();
    let sibling = root.parent().unwrap().join("outside");
    let sibling_arg = sibling
        .to_string_lossy()
        .strip_prefix(r"\\?\")
        .unwrap_or(sibling.to_str().unwrap())
        .to_string();
    git::run(
        &root,
        &[
            "worktree",
            "add",
            "--quiet",
            "-b",
            "outside",
            &sibling_arg,
            "main",
        ],
    )
    .unwrap();
    std::fs::create_dir(root.join(".creator-worktrees")).unwrap();
    let root_arg = root
        .to_string_lossy()
        .strip_prefix(r"\\?\")
        .unwrap_or(root.to_str().unwrap())
        .to_string();
    // `\` on Windows (as recorded), `/` elsewhere: the same lexical escape.
    let sep = std::path::MAIN_SEPARATOR;
    let crafted = format!("{root_arg}{sep}.creator-worktrees{sep}..{sep}..{sep}outside");
    let result=git::handle(&ctx,&m,"POST","git",&BTreeMap::new(),&serde_json::json!({"action":"worktree-remove","worktreePath":crafted,"originalBranch":"main","discardChanges":true})).unwrap();
    assert_eq!(result["reason"], "not_managed", "{result}");
    assert!(sibling.join("hello.txt").exists());
}
#[test]
fn fn1_retention_never_joins_untrusted_snapshot_ids() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    let saved = std::fs::read(root.join(".creator/workspace.json")).unwrap();
    let marker = root.parent().unwrap().join("outside.json");
    std::fs::write(&marker, "outside remains").unwrap();
    let mut snapshots = Vec::new();
    for n in 0..40 {
        snapshots.push(serde_json::json!({"id":if n==0{"../workspace".to_string()}else{format!("cwsn_{n}")},"workspaceId":m["id"],"source":"file_save","actor":"user","summary":"fixture","changedPaths":["hello.txt"],"fileCount":1,"turnId":null,"createdAt":ctx.now}));
    }
    let base = root.join(".creator/snapshots");
    std::fs::create_dir_all(&base).unwrap();
    std::fs::write(base.join("index.json"),serde_json::to_vec(&serde_json::json!({"workspaceId":m["id"],"snapshots":snapshots,"warnings":[],"retentionReceipt":null})).unwrap()).unwrap();
    snapshots::record(
        &ctx,
        &m,
        "file_save",
        "user",
        "Saved",
        vec![snapshots::snapshot_file("hello.txt", None, Some("new\n"))],
        None,
    )
    .unwrap();
    assert_eq!(
        std::fs::read(root.join(".creator/workspace.json")).unwrap(),
        saved
    );
    assert_eq!(std::fs::read_to_string(marker).unwrap(), "outside remains");
    assert!(snapshots::read_index(&ctx, &m).unwrap()["snapshots"]
        .as_array()
        .unwrap()
        .iter()
        .all(|s| !s["id"].as_str().unwrap().contains('/')));
}
#[cfg(windows)]
#[test]
fn fn1_final_links_bind_link_bytes_and_discard_never_follows_targets() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    git::run(&root, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&root, &["config", "core.symlinks", "true"]).unwrap();
    let outside = root.parent().unwrap().join("outside.txt");
    std::fs::write(&outside, "outside preserved\n").unwrap();
    std::os::windows::fs::symlink_file("../outside.txt",root.join("file-link")).expect("Windows Developer Mode/file-symlink privilege is required for this real containment regression");
    let target = root.parent().unwrap().join("outside-dir");
    std::fs::create_dir(&target).unwrap();
    std::fs::write(target.join("kept.txt"), "target preserved\n").unwrap();
    let cmd = std::process::Command::new("cmd")
        .args([
            "/d",
            "/c",
            "mklink",
            "/J",
            root.join("junction").to_str().unwrap(),
            target.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        cmd.status.success(),
        "{}",
        String::from_utf8_lossy(&cmd.stderr)
    );
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap();
    let oracle = std::process::Command::new(support::pinned_node(&repo))
        .args([
            "scripts/fn1-git-status-oracle.mts",
            root.to_str().unwrap(),
            "--identities",
        ])
        .current_dir(&repo)
        .output()
        .unwrap();
    assert!(
        oracle.status.success(),
        "{}",
        String::from_utf8_lossy(&oracle.stderr)
    );
    let expected: Value = serde_json::from_slice(&oracle.stdout).unwrap();
    for (p, e) in expected["identities"].as_object().unwrap() {
        assert_eq!(
            serde_json::json!(git::untracked_identity(&root, p)),
            *e,
            "{p}"
        );
    }
    // The token is this side's own: it also names the folder and the branch, which the oracle's does not.
    let (mut current, mut oracle) = (git::status(&root).unwrap(), expected["status"].clone());
    assert!(current["statusToken"].is_string() && current["statusToken"] != oracle["statusToken"]);
    oracle["statusToken"] = current["statusToken"].clone();
    assert_eq!(current, oracle);
    current = git::status(&root).unwrap();
    assert_eq!(current["statusToken"], oracle["statusToken"], "nothing changed between the two");
    let refuse=git::handle(&ctx,&m,"POST","git",&BTreeMap::new(),&serde_json::json!({"action":"discard","paths":["junction/kept.txt"],"statusToken":current["statusToken"],"confirm":true})).unwrap_err();
    assert_eq!(refuse.code, "path_through_link");
    assert_eq!(
        std::fs::read_to_string(target.join("kept.txt")).unwrap(),
        "target preserved\n"
    );
    let current = git::status(&root).unwrap();
    git::handle(&ctx,&m,"POST","git",&BTreeMap::new(),&serde_json::json!({"action":"discard","paths":["file-link"],"statusToken":current["statusToken"],"confirm":true})).unwrap();
    assert!(std::fs::symlink_metadata(root.join("file-link")).is_err());
    assert_eq!(
        std::fs::read_to_string(outside).unwrap(),
        "outside preserved\n"
    );
}
#[cfg(windows)]
#[test]
fn fn1_failed_worktree_checkout_compensates_owned_branch_and_directory() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    git::run(&root, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&root, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&root, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(root.join("hello.txt"), "blob\n").unwrap();
    git::run(&root, &["add", "hello.txt"]).unwrap();
    git::run(&root, &["commit", "-m", "fixture"]).unwrap();
    let blob = git::run(&root, &["hash-object", "-w", "hello.txt"]).unwrap();
    git::run(
        &root,
        &[
            "-c",
            "core.protectNTFS=false",
            "update-index",
            "--add",
            "--cacheinfo",
            "100644",
            blob.trim(),
            "CON",
        ],
    )
    .unwrap();
    git::run(
        &root,
        &[
            "-c",
            "core.protectNTFS=false",
            "commit",
            "-m",
            "unmaterializable Windows fixture",
        ],
    )
    .unwrap();
    let before = git::run(&root, &["rev-parse", "HEAD"]).unwrap();
    let result=git::handle(&ctx,&m,"POST","git",&BTreeMap::new(),&serde_json::json!({"action":"worktree-create","branch":"failed-checkout","createBranch":true})).unwrap();
    assert_eq!(
        result["ok"], false,
        "fixture must fail a real Windows checkout: {result}"
    );
    assert!(
        git::run(
            &root,
            &["rev-parse", "--verify", "refs/heads/failed-checkout"]
        )
        .is_err(),
        "failed worktree creation left a newly owned branch: {result}"
    );
    assert_eq!(git::run(&root, &["rev-parse", "HEAD"]).unwrap(), before);
    let target = root.join(".creator-worktrees").join(format!(
        "failed-checkout-{}",
        &snapshots::sha256("failed-checkout")[..12]
    ));
    assert!(
        !target.exists(),
        "failed checkout remained at {}",
        target.display()
    );
    let listing = git::run(&root, &["worktree", "list", "--porcelain", "-z"]).unwrap();
    assert!(!listing.contains("failed-checkout"));
}
#[test]
fn fn1_git_settings_patch_uses_original_normalization() {
    let oracle: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn1/git-settings-node-oracle.json"
    ))
    .unwrap();
    for case in oracle.as_array().unwrap() {
        let (_dir, ctx, m) = sandbox();
        // A new profile defaults to draft. Keep the historical Node oracle
        // unchanged by explicitly persisting its original application choice.
        assert_eq!(git::settings(&ctx, &m).unwrap()["effective"]["createDraftPullRequests"], true);
        codevalanche_projects::fs::write_json(
            &ctx.profile_dir.join("settings.json"),
            &serde_json::json!({"git":{"createDraftPullRequests":false}}),
        ).unwrap();
        let response = git::handle(
            &ctx,
            &m,
            "POST",
            "git",
            &BTreeMap::new(),
            &serde_json::json!({"surface":"git_settings","patch":case["input"]}),
        )
        .unwrap();
        assert_eq!(response["settings"], case["settings"]);
    }
}

#[test]
fn fn1_activity_git_remote_actions_are_native() {
    let (dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    let bare = dir.path().join("remote.git");
    std::fs::create_dir_all(&bare).unwrap();
    git::run(&bare, &["init", "--bare", "--initial-branch", "main"]).unwrap();
    git::run(&root, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&root, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&root, &["config", "user.email", "fixture@example.test"]).unwrap();
    git::run(&root, &["remote", "add", "origin", bare.to_str().unwrap()]).unwrap();
    std::fs::write(root.join("hello.txt"), "one\n").unwrap();
    let act = |body: Value| {
        let mut body = body;
        body["surface"] = serde_json::json!("activity_git");
        git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &body).unwrap()
    };
    // The default branch needs a confirmation, as in Node.
    let first = act(serde_json::json!({"action":"commit_and_push","message":"first"}));
    assert_eq!(first["result"]["ok"], true, "{first}");
    assert_eq!(first["result"]["push"], serde_json::json!({"remote":"origin","branch":"main","lease":null}));
    assert_eq!(first["result"]["state"]["upstream"], "origin/main", "{first}");
    let gated = act(serde_json::json!({"action":"push"}));
    assert_eq!(gated["result"]["code"], "default_branch_confirmation_required", "{gated}");
    let fetched = act(serde_json::json!({"action":"fetch"}));
    assert_eq!(fetched["result"]["ok"], true, "{fetched}");
    let wrong = act(serde_json::json!({"action":"fetch","remote":"nowhere"}));
    assert_eq!(wrong["result"]["code"], "invalid_remote_name");
    // Someone else pushes: a plain push is refused in plain words.
    let other = dir.path().join("other");
    git::run(dir.path(), &["clone", bare.to_str().unwrap(), other.to_str().unwrap()]).unwrap();
    git::run(&other, &["config", "user.name", "Other"]).unwrap();
    git::run(&other, &["config", "user.email", "other@example.test"]).unwrap();
    std::fs::write(other.join("theirs.txt"), "theirs\n").unwrap();
    git::run(&other, &["add", "theirs.txt"]).unwrap();
    git::run(&other, &["commit", "-m", "theirs"]).unwrap();
    git::run(&other, &["push", "origin", "main"]).unwrap();
    std::fs::write(root.join("hello.txt"), "two\n").unwrap();
    let moved = act(serde_json::json!({"action":"commit_and_push","message":"second","confirmDefaultBranch":true}));
    assert_eq!(moved["result"]["code"], "git_command_failed", "{moved}");
    assert_eq!(moved["result"]["failure"], "remote_moved", "{moved}");
    assert!(moved["result"]["detail"].as_str().unwrap().contains("rejected"), "{moved}");
    // Diverged: a fast-forward-only pull is refused, never merged.
    let pulled = act(serde_json::json!({"action":"pull","confirmDefaultBranch":true}));
    assert_eq!(pulled["result"]["code"], "git_command_failed", "{pulled}");
    assert_eq!(pulled["result"]["failure"], "not_fast_forward", "{pulled}");
    // A leased force push over commits the branch never held is refused.
    git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &serde_json::json!({"surface":"git_settings","patch":{"forcePushWithLease":true}})).unwrap();
    act(serde_json::json!({"action":"fetch"}));
    let unseen = act(serde_json::json!({"action":"push","confirmDefaultBranch":true}));
    assert_eq!(unseen["result"]["code"], "force_push_unseen_remote_commits", "{unseen}");
    assert_eq!(unseen["result"]["failure"], "remote_moved");
}
/// P1-8 (installed 1.1.71 defect): ticking A in Changes while B was already
/// staged committed A and B. The ticked files are now the whole commit; B keeps
/// its staged entry and its newer edit on disk, an untracked C stays untouched.
#[test]
fn p1_8_commit_takes_only_the_ticked_files() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    let q = BTreeMap::new();
    git::run(&root, &["init"]).unwrap();
    git::run(&root, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&root, &["config", "user.email", "fixture@example.test"]).unwrap();
    git::run(&root, &["config", "core.autocrlf", "false"]).unwrap();
    std::fs::write(root.join("a.txt"), "base A\n").unwrap();
    std::fs::write(root.join("b.txt"), "base B\n").unwrap();
    git::run(&root, &["add", "--", "a.txt", "b.txt"]).unwrap();
    let status = git::status(&root).unwrap();
    let baseline = serde_json::json!({"action":"commit","message":"baseline","paths":["a.txt","b.txt"],"statusToken":status["statusToken"]});
    let receipt = git::handle(&ctx, &m, "POST", "git", &q, &baseline).unwrap();
    assert_eq!(receipt["commit"]["committedPaths"], serde_json::json!(["a.txt", "b.txt"]));
    let head = git::run(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
    std::fs::write(root.join("a.txt"), "A worktree\n").unwrap();
    std::fs::write(root.join("b.txt"), "B staged\n").unwrap();
    git::run(&root, &["add", "--", "b.txt"]).unwrap();
    std::fs::write(root.join("b.txt"), "B later\n").unwrap();
    std::fs::write(root.join("c.txt"), "C untracked\n").unwrap();
    let staged_b = git::run(&root, &["ls-files", "--stage", "--", "b.txt"]).unwrap();

    let status = git::status(&root).unwrap();
    let body = serde_json::json!({"action":"commit","message":"only A","paths":["a.txt"],"statusToken":status["statusToken"]});
    let result = git::handle(&ctx, &m, "POST", "git", &q, &body).unwrap();
    assert_eq!(result["commit"]["committedPaths"], serde_json::json!(["a.txt"]));
    let sha = result["commit"]["sha"].as_str().unwrap().to_string();
    assert_eq!(git::run(&root, &["rev-parse", "HEAD"]).unwrap().trim(), sha);
    assert_eq!(git::run(&root, &["rev-parse", &format!("{sha}^")]).unwrap().trim(), head);
    assert_eq!(git::run(&root, &["show", &format!("{sha}:a.txt")]).unwrap(), "A worktree\n");
    assert_eq!(git::run(&root, &["show", &format!("{sha}:b.txt")]).unwrap(), "base B\n");
    assert_eq!(git::run(&root, &["ls-files", "--stage", "--", "b.txt"]).unwrap(), staged_b);
    assert_eq!(std::fs::read_to_string(root.join("b.txt")).unwrap(), "B later\n");
    assert_eq!(std::fs::read_to_string(root.join("c.txt")).unwrap(), "C untracked\n");
    let porcelain = git::run(&root, &["status", "--porcelain=v1", "--untracked-files=all", "--", "a.txt", "b.txt", "c.txt"]).unwrap();
    assert_eq!(porcelain, "MM b.txt\n?? c.txt\n");
    assert_eq!(result["changes"]["staged"][0]["path"], "b.txt");

    // A ticked untracked file goes in alone too; B stays staged.
    let status = git::status(&root).unwrap();
    let body = serde_json::json!({"action":"commit","message":"only C","paths":["c.txt"],"statusToken":status["statusToken"]});
    let result = git::handle(&ctx, &m, "POST", "git", &q, &body).unwrap();
    assert_eq!(result["commit"]["committedPaths"], serde_json::json!(["c.txt"]));
    assert_eq!(git::run(&root, &["ls-files", "--stage", "--", "b.txt"]).unwrap(), staged_b);

    // B has a staged version and a newer edit: which one was meant is unclear,
    // so nothing is committed.
    let before = git::run(&root, &["rev-parse", "HEAD"]).unwrap();
    let status = git::status(&root).unwrap();
    let body = serde_json::json!({"action":"commit","message":"B","paths":["b.txt"],"statusToken":status["statusToken"]});
    assert_eq!(git::handle(&ctx, &m, "POST", "git", &q, &body).unwrap_err().code, "selection_ambiguous");
    assert_eq!(git::run(&root, &["rev-parse", "HEAD"]).unwrap(), before);
    assert_eq!(git::run(&root, &["ls-files", "--stage", "--", "b.txt"]).unwrap(), staged_b);

    // Without a selection the commit is still the staged set.
    let status = git::status(&root).unwrap();
    let body = serde_json::json!({"action":"commit","message":"staged","statusToken":status["statusToken"]});
    let result = git::handle(&ctx, &m, "POST", "git", &q, &body).unwrap();
    assert_eq!(result["commit"]["committedPaths"], serde_json::json!(["b.txt"]));

    // A staged deletion and its untracked replacement share one checkbox.
    git::run(&root, &["rm", "--", "a.txt"]).unwrap();
    std::fs::write(root.join("a.txt"), b"recreated A\n").unwrap();
    let head = git::run(&root, &["rev-parse", "HEAD"]).unwrap();
    let status = git::status(&root).unwrap();
    let body = serde_json::json!({
        "action": "commit", "message": "recreated A", "paths": ["a.txt"],
        "statusToken": status["statusToken"]
    });
    let refusal = git::handle(&ctx, &m, "POST", "git", &q, &body).unwrap_err();
    assert_eq!(refusal.code, "selection_ambiguous");
    assert_eq!(git::run(&root, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(git::run(&root, &["status", "--porcelain=v1", "--", "a.txt"]).unwrap(), "D  a.txt\n?? a.txt\n");
    assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), b"recreated A\n");
}

#[test]
fn connections_activity_follows_an_explicit_tracking_branch_on_pull() {
    let (dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    let remote = dir.path().join("upstream.git");
    git::run(dir.path(), &["init","--bare","--initial-branch","main",remote.to_str().unwrap()]).unwrap();
    git::run(&root, &["init","--initial-branch","main"]).unwrap();
    git::run(&root, &["config","user.name","Test"]).unwrap();
    git::run(&root, &["config","user.email","user@example.test"]).unwrap();
    let act = |action:&str| git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(),
        &serde_json::json!({"surface":"activity_git","action":action,"message":"first","confirmDefaultBranch":true})).unwrap();
    std::fs::write(root.join("note"),"one").unwrap();
    let no_remote = act("commit_and_push");
    assert_eq!(no_remote["result"]["code"], "invalid_remote_name");
    assert!(git::run(&root,&["rev-parse","--verify","HEAD"]).is_err());
    git::run(&root, &["remote","add","origin",remote.to_str().unwrap()]).unwrap();
    assert_eq!(act("commit_and_push")["ok"],true);
    git::run(&root,&["switch","-c","work","--track","origin/main"]).unwrap();
    let other=dir.path().join("other");
    git::run(dir.path(),&["clone",remote.to_str().unwrap(),other.to_str().unwrap()]).unwrap();
    git::run(&other, &["config","user.name","Other"]).unwrap();
    git::run(&other, &["config","user.email","other@example.test"]).unwrap();
    std::fs::write(other.join("note"),"two").unwrap();
    git::run(&other,&["commit","-am","next"]).unwrap();
    git::run(&other,&["push","origin","main"]).unwrap();
    std::fs::write(root.join("note"),"draft").unwrap();
    assert_eq!(act("pull")["result"]["code"],"dirty_worktree");
    assert_eq!(std::fs::read_to_string(root.join("note")).unwrap(),"draft");
    std::fs::write(root.join("note"),"one").unwrap();
    let pull=act("pull");
    assert_eq!(pull["ok"],true,"{pull}");
    assert_eq!(std::fs::read_to_string(root.join("note")).unwrap(),"two");
    assert_eq!(git::run(&root,&["rev-parse","HEAD"]).unwrap(),git::run(&other,&["rev-parse","HEAD"]).unwrap());
    git::run(&root,&["remote","rename","origin","team"]).unwrap();
    let decoy = dir.path().join("decoy.git");
    git::run(dir.path(), &["init","--bare",decoy.to_str().unwrap()]).unwrap();
    git::run(&root,&["remote","add","origin",decoy.to_str().unwrap()]).unwrap();
    std::fs::write(root.join("note"),"three").unwrap();
    let before=git::run(&root,&["rev-parse","HEAD"]).unwrap();
    let denied=git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(),
        &serde_json::json!({"surface":"activity_git","action":"commit_and_push","message":"must wait"})).unwrap();
    assert_eq!(denied["result"]["code"], "default_branch_confirmation_required");
    assert_eq!(git::run(&root,&["rev-parse","HEAD"]).unwrap(),before);
    let pushed=act("commit_and_push");
    assert_eq!(pushed["ok"],true,"{pushed}");
    assert_eq!(pushed["result"]["push"]["branch"],"main");
    assert_eq!(pushed["result"]["push"]["remote"],"team");
    assert_eq!(git::run(&remote,&["rev-parse","refs/heads/main"]).unwrap(),git::run(&root,&["rev-parse","HEAD"]).unwrap());
    assert!(git::run(&remote,&["rev-parse","--verify","refs/heads/work"]).is_err());
    assert!(git::run(&decoy,&["for-each-ref","refs/heads"]).unwrap().trim().is_empty());
}
/// A copy is given back without asking when its agent is closed. What Git
/// ignores in it exists nowhere else, unless a tool makes it again.
#[test]
fn removing_a_copy_keeps_ignored_files_that_no_tool_makes_again() {
    let (_dir, ctx, mut m) = sandbox();
    let root = ctx.root(&m).unwrap();
    git::run(&root, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&root, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&root, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(root.join("hello.txt"), "old\n").unwrap();
    std::fs::write(root.join(".gitignore"), ".env\ndata/\n*.sqlite\nnode_modules/\ndist/\n*.pyc\n.creator/\n").unwrap();
    git::run(&root, &["add", "hello.txt", ".gitignore"]).unwrap();
    git::run(&root, &["commit", "-m", "fixture"]).unwrap();
    m["gitInitialized"] = serde_json::json!(true);
    for (at, (file, kept)) in [
        (".env", true),
        ("data/people.csv", true),
        ("app/local.sqlite", true),
        (".creator/notes.md", true),
        ("node_modules/left-pad/index.js", false),
        ("packages/web/dist/app.js", false),
        ("tool.pyc", false),
    ].into_iter().enumerate() {
        let create = serde_json::json!({"action":"worktree-create","branch":format!("copy-{at}"),"createBranch":true});
        let made = git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &create).unwrap();
        let copy = PathBuf::from(made["worktreePath"].as_str().unwrap());
        std::fs::create_dir_all(copy.join(file).parent().unwrap()).unwrap();
        std::fs::write(copy.join(file), "local\n").unwrap();
        // A repository that lists no untracked files hides none from this.
        git::run(&root, &["config", "status.showUntrackedFiles", "no"]).unwrap();
        let mut remove = serde_json::json!({"action":"worktree-remove","worktreePath":made["worktreePath"],"originalBranch":"main"});
        let answer = git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &remove).unwrap();
        if kept {
            assert_eq!(answer["reason"], "would_discard_work", "{file}: {answer}");
            assert_eq!(std::fs::read_to_string(copy.join(file)).unwrap(), "local\n", "{file}");
            // Asked for with the list of what goes, it still goes.
            remove["discardChanges"] = serde_json::json!(true);
            assert_eq!(git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &remove).unwrap()["ok"], true, "{file}");
        } else {
            assert_eq!(answer["ok"], true, "{file}: {answer}");
        }
        assert!(!copy.exists(), "{file}");
    }
}

#[path = "support/review.rs"]
mod review;
