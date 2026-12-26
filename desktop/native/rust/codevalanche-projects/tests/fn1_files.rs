use codevalanche_projects::{files, studio, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};
fn context_at(directory: &std::path::Path) -> ProjectsContext {
    ProjectsContext {
        storage_root: directory.join("storage"),
        profile_dir: directory.join("profile"),
        home_dir: directory.join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    }
}

fn setup() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent = std::env::var_os("FN1_TEST_ROOT")
        .map(PathBuf::from)
        .expect("FN1_TEST_ROOT must name worktree-local test storage");
    std::fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::tempdir_in(parent).unwrap();
    let ctx = context_at(temp.path());
    let root = ctx.workspace_dir("fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let manifest = json!({"id":"fixture","tenantId":"fixture","ownerId":"owner","rootDir":root,"name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    codevalanche_projects::fs::write_json(&root.join(".creator/workspace.json"), &manifest)
        .unwrap();
    (temp, ctx, manifest)
}

#[test]
fn ui_drafts_survive_restart_and_clear_rejects_old_save() {
    let (_t, ctx, m) = setup();
    let q = BTreeMap::new();
    let draft = json!({"conversationId":" c1 ","composerDraft":{"body":"Hello","updatedAt":"2026-10-27T00:00:00.000Z"}});
    let first = studio::handle(&ctx, &m, "PATCH", "studio-ui-state", &q, &draft).unwrap();
    assert_eq!(first["composerDrafts"]["c1"]["mode"], "chat");
    studio::handle(
        &ctx,
        &m,
        "PATCH",
        "studio-ui-state",
        &q,
        &json!({"conversationId":"c1","composerDraft":null}),
    )
    .unwrap();
    let stale = studio::handle(&ctx, &m, "PATCH", "studio-ui-state", &q, &draft).unwrap();
    assert_eq!(stale["composerDrafts"], json!({}));
    assert_eq!(
        studio::handle(&ctx, &m, "GET", "studio-ui-state", &q, &Value::Null).unwrap()
            ["composerDrafts"],
        json!({})
    );
}

#[test]
fn durable_file_operations_cas_and_refusals() {
    let (_t, mut ctx, m) = setup();
    let q = BTreeMap::new();
    let created = files::handle(
        &ctx,
        &m,
        "PUT",
        "files",
        &q,
        &json!({"path":"src/șir.txt","content":"first\n","expectedPreviousContentSha256":"absent"}),
    )
    .unwrap();
    let root = ctx.root(&m).unwrap();
    assert!(root.join(".creator/mutations/journal").is_dir());
    let stale = files::handle(
        &ctx,
        &created["workspace"],
        "PUT",
        "files",
        &q,
        &json!({"path":"src/șir.txt","content":"stale","expectedPreviousContentSha256":"absent"}),
    )
    .unwrap_err();
    assert_eq!(stale.status, 409);
    assert_eq!(
        std::fs::read_to_string(root.join("src/șir.txt")).unwrap(),
        "first\n"
    );
    ctx.now = "2026-10-28T00:00:01.000Z".into();
    let duplicate = files::handle(
        &ctx,
        &created["workspace"],
        "POST",
        "files/operation",
        &q,
        &json!({"operation":"duplicate","path":"src/șir.txt","targetPath":"src/copy.txt"}),
    )
    .unwrap();
    assert_eq!(duplicate["fileChanges"][0]["changeType"], "created");
    ctx.now = "2026-10-28T00:00:02.000Z".into();
    let renamed = files::handle(
        &ctx,
        &duplicate["workspace"],
        "POST",
        "files/operation",
        &q,
        &json!({"operation":"rename","path":"src/copy.txt","targetPath":"src/moved.txt"}),
    )
    .unwrap();
    assert_eq!(renamed["fileChanges"].as_array().unwrap().len(), 2);
    assert!(!root.join("src/copy.txt").exists());
    ctx.now = "2026-10-28T00:00:03.000Z".into();
    files::handle(
        &ctx,
        &renamed["workspace"],
        "POST",
        "files/operation",
        &q,
        &json!({"operation":"delete","path":"src/moved.txt"}),
    )
    .unwrap();
    assert!(!root.join("src/moved.txt").exists());
    let activity = serde_json::from_slice::<Value>(
        &std::fs::read(
            ctx.metadata_root(&m)
                .unwrap()
                .join(".creator/activity.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(activity["entries"].as_array().unwrap().len(), 4);
}
/// The Files panel words a refusal from its code, so each refusal the engine
/// really makes must be one of the published ones.
#[test]
fn every_refused_file_write_carries_a_published_code() {
    use codevalanche_projects::http::FILE_WRITE_REFUSAL_CODES;
    let (_t, ctx, m) = setup();
    let q = BTreeMap::new();
    let save = |path: &str| files::handle(&ctx, &m, "PUT", "files", &q, &json!({"path":path,"content":"x","expectedPreviousContentSha256":"absent"}));
    let operation = |operation: &str, path: &str, target: &str| {
        files::handle(&ctx, &m, "POST", "files/operation", &q, &json!({"operation":operation,"path":path,"targetPath":target}))
    };
    let root = ctx.root(&m).unwrap();
    std::fs::write(root.join("one.txt"), "one").unwrap();
    std::fs::write(root.join("two.txt"), "two").unwrap();
    let refused = [
        ("workspace_file_exists", operation("rename", "one.txt", "two.txt")),
        ("workspace_file_exists", operation("duplicate", "one.txt", "two.txt")),
        ("unsafe_workspace_path", operation("rename", "one.txt", "one.txt")),
        ("unsafe_workspace_path", operation("duplicate", "one.txt", "../out.txt")),
        ("unsafe_workspace_path", save("../out.txt")),
        ("protected_workspace_path", operation("rename", "one.txt", ".env")),
        ("protected_workspace_path", save(".env")),
    ];
    for (at, (code, answer)) in refused.into_iter().enumerate() {
        assert_eq!(answer.unwrap_err().code, code, "case {at}");
        assert!(FILE_WRITE_REFUSAL_CODES.contains(&code));
    }
    assert_eq!(std::fs::read_to_string(root.join("two.txt")).unwrap(), "two");
}

#[test]
fn protected_and_non_utf8_refuse_without_mutation() {
    let (_t, ctx, m) = setup();
    let q = BTreeMap::new();
    let root = ctx.root(&m).unwrap();
    std::fs::write(root.join("legacy.txt"), [0xe9]).unwrap();
    // Its text is never read or shown as something else.
    let e = files::handle(
        &ctx,
        &m,
        "GET",
        "files",
        &BTreeMap::from([("path".into(), "legacy.txt".into())]),
        &Value::Null,
    )
    .unwrap_err();
    assert_eq!(e.code, "workspace_file_unsupported");
    // A copy and a new name need no text: the bytes go over as they are.
    for (op, from, to) in [
        ("duplicate", "legacy.txt", "copy.txt"),
        ("rename", "legacy.txt", "renamed.txt"),
    ] {
        files::handle(
            &ctx,
            &m,
            "POST",
            "files/operation",
            &q,
            &json!({"operation":op,"path":from,"targetPath":to}),
        )
        .unwrap();
        assert_eq!(std::fs::read(root.join(to)).unwrap(), [0xe9]);
        assert_eq!(root.join(from).exists(), op == "duplicate");
    }
    let denied = files::handle(
        &ctx,
        &m,
        "GET",
        "files",
        &BTreeMap::from([("path".into(), ".env".into())]),
        &Value::Null,
    )
    .unwrap_err();
    assert_eq!(denied.status, 403);
    let traversal = files::handle(
        &ctx,
        &m,
        "GET",
        "files",
        &BTreeMap::from([("path".into(), "../escape".into())]),
        &Value::Null,
    )
    .unwrap_err();
    assert_eq!(traversal.status, 400);
}

/// The gate for generated code also stood in front of the person's own Save: an
/// alias, an image or a file still to be written was "cannot be resolved".
#[test]
fn a_person_saves_a_file_whatever_it_imports() {
    let (_t, ctx, m) = setup();
    let q = BTreeMap::new();
    let root = ctx.root(&m).unwrap();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/logo.png"), [0x89, 0]).unwrap();
    let content = "import a from '@/lib/alias'\nimport logo from './logo.png'\nimport next from './still-to-write'\n";
    files::handle(&ctx, &m, "PUT", "files", &q,
        &json!({"path":"src/a.ts","content":content,"expectedPreviousContentSha256":"absent"})).unwrap();
    assert_eq!(std::fs::read_to_string(root.join("src/a.ts")).unwrap(), content);
    files::handle(&ctx, &m, "POST", "files/operation", &q,
        &json!({"operation":"rename","path":"src/a.ts","targetPath":"src/b.ts"})).unwrap();
    assert_eq!(std::fs::read_to_string(root.join("src/b.ts")).unwrap(), content);
    // A credential is still kept out of a file, and one that is already there
    // does not lock the file.
    let token = format!("{}{}", "ghp_", "A1b2".repeat(9));
    let save = |path: &str, content: &str, before: &str| files::handle(&ctx, &m, "PUT", "files", &q,
        &json!({"path":path,"content":content,"expectedPreviousContentSha256":before}));
    let refused = save("src/c.ts", &format!("const t = '{token}'\n"), "absent").unwrap_err();
    assert_eq!(refused.code, "conformance_hard_gate");
    assert!(!root.join("src/c.ts").exists());
    let old = format!("const t = '{token}'\n");
    std::fs::write(root.join("src/c.ts"), &old).unwrap();
    use sha2::{Digest, Sha256};
    save("src/c.ts", &format!("// note\n{old}"), &format!("{:x}", Sha256::digest(&old))).unwrap();
}
#[cfg(unix)]
#[test]
fn a_renamed_or_duplicated_script_stays_runnable() {
    use std::os::unix::fs::PermissionsExt;
    let (_t, ctx, m) = setup();
    let root = ctx.root(&m).unwrap();
    std::fs::write(root.join("run.sh"), "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(root.join("run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
    for (operation, path, target) in [("duplicate", "run.sh", "copy.sh"), ("rename", "run.sh", "moved.sh")] {
        files::handle(&ctx, &m, "POST", "files/operation", &BTreeMap::new(),
            &json!({"operation":operation,"path":path,"targetPath":target})).unwrap();
        let mode = std::fs::metadata(root.join(target)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o755, "{operation}");
    }
}

#[test]
fn studio_files_and_panels_preserve_resource_shapes() {
    let (_t, ctx, m) = setup();
    let root = ctx.root(&m).unwrap();
    std::fs::write(root.join("README.md"), "# Fixture\n").unwrap();
    let out = studio::handle(
        &ctx,
        &m,
        "GET",
        "studio-files",
        &BTreeMap::new(),
        &Value::Null,
    )
    .unwrap();
    assert_eq!(out["details"]["selectedPath"], "README.md");
    assert_eq!(out["details"]["selectedFileContent"], "# Fixture\n");
    assert_eq!(
        out["details"]["intakeReport"]["currentProjectShape"]["fileCount"],
        1
    );
    assert!(out["details"]["latestReviewCompare"].is_null());
    studio::set_preview_session(&ctx, &m, Value::Null).unwrap();
    let panels = studio::handle(
        &ctx,
        &m,
        "GET",
        "studio-panels",
        &BTreeMap::new(),
        &Value::Null,
    )
    .unwrap();
    assert_eq!(panels["panels"]["previewSession"]["status"], "idle");
    assert_eq!(
        panels["panels"]["workspaceDurability"]["journalStatus"],
        "clear"
    );
    assert_eq!(
        panels["panels"]["activityLedgerReport"]["summary"]["entryCount"],
        0
    );
}
#[test]
fn validation_preserves_raw_files_and_bounded_operation_issues() {
    let (_t, ctx, m) = setup();
    let oracle: Value = serde_json::from_str(include_str!(
        "../../../../../tests/git/fn1-files-oracle.json"
    ))
    .unwrap();
    for (name, method, tail, body) in [
        ("write-missing", "PUT", "files", json!({})),
        (
            "write-invalid",
            "PUT",
            "files",
            json!({"path":"","content":42,"expectedPreviousContentSha256":"no"}),
        ),
        (
            "create-invalid",
            "POST",
            "files",
            json!({"path":"","templateId":"x","title":42}),
        ),
    ] {
        let e = files::handle(&ctx, &m, method, tail, &BTreeMap::new(), &body).unwrap_err();
        assert_eq!(e.status, 400);
        assert_eq!(e.details.unwrap()["issues"], oracle["validation"][name]);
    }
    let e = files::handle(
        &ctx,
        &m,
        "POST",
        "files/operation",
        &BTreeMap::new(),
        &json!({"operation":"duplicate"}),
    )
    .unwrap_err();
    assert_eq!(
        e.details.unwrap()["issues"],
        json!([{"code":"invalid_type","path":["path"],"message":"Invalid input: expected string, received undefined"},{"code":"invalid_type","path":["targetPath"],"message":"Invalid input: expected string, received undefined"}])
    );
    let e = studio::handle(
        &ctx,
        &m,
        "PATCH",
        "studio-ui-state",
        &BTreeMap::new(),
        &json!({"conversationId":"c","composerDraft":{}}),
    )
    .unwrap_err();
    assert_eq!(
        e.details.unwrap()["issues"],
        json!([{"code":"invalid_type","path":["composerDraft","body"],"message":"Invalid input: expected string, received undefined"},{"code":"invalid_type","path":["composerDraft","updatedAt"],"message":"Invalid input: expected string, received undefined"}])
    );
}
#[test]
fn active_workspace_lease_refuses_without_writing() {
    let (_t, ctx, m) = setup();
    let path = ctx
        .metadata_root(&m)
        .unwrap()
        .join(".creator/workspace.lease.json");
    codevalanche_projects::fs::write_json(&path,&json!({"v":1,"ownerId":"fixture-live","acquiredAt":ctx.now,"heartbeatAt":ctx.now,"expiresAt":"2026-10-28T00:01:00.000Z","ownerPid":std::process::id()})).unwrap();
    let e = files::handle(
        &ctx,
        &m,
        "PUT",
        "files",
        &BTreeMap::new(),
        &json!({"path":"source.txt","content":"x","expectedPreviousContentSha256":"absent"}),
    )
    .unwrap_err();
    assert_eq!(
        e.message,
        "workspace_lease_held:fixture-live:expires=2026-10-28T00:01:00.000Z"
    );
    assert!(!ctx.root(&m).unwrap().join("source.txt").exists());
    assert_eq!(
        codevalanche_projects::fs::read_json(&path).unwrap()["ownerId"],
        "fixture-live"
    );
    assert!(!path.with_file_name("workspace.lease.json.lock").exists());
}
#[test]
fn invalid_receipt_refuses_before_file_existence_probe() {
    let (_t, ctx, m) = setup();
    let e=files::handle(&ctx,&m,"POST","files/operation",&BTreeMap::new(),&json!({"operation":"delete","path":"missing.txt","expectedContentSha256":"0000000000000000000000000000000000000000000000000000000000000000","selectiveApplyReceipt":{}})).unwrap_err();
    assert_eq!(e.status, 403);
    assert_eq!(e.code, "selective_apply_receipt_rejected");
    assert_eq!(
        e.message,
        "Selective apply receipt rejected (invalid_shape); the file was not deleted."
    );
}
#[test]
fn durability_completes_only_proven_legacy_journals() {
    let (_t, ctx, m) = setup();
    let root = ctx.root(&m).unwrap();
    std::fs::write(root.join("source.txt"), "after").unwrap();
    let path = ctx
        .metadata_root(&m)
        .unwrap()
        .join(".creator/mutation-journal.json");
    let journal = json!({"version":1,"workspaceId":"fixture","runId":"r","source":"file_save","actor":"user","summary":"Saved source.txt.","turnId":null,"createdAt":"2026-10-28T00:01:00.000Z","files":[{"relativePath":"source.txt","action":"write","contentSha256":files::tree::hash(b"after"),"previousContentSha256":files::tree::hash(b"before")}]});
    codevalanche_projects::fs::write_json(&path, &journal).unwrap();
    let s = studio::durability(&ctx, &m).unwrap();
    assert_eq!(s["recoveredMutation"], "completed");
    assert_eq!(s["interruptedMutation"], false);
    assert!(!path.exists());
    let mut unsafe_j = journal;
    unsafe_j["files"][0]["relativePath"] = json!("../outside.txt");
    unsafe_j["files"][0]["previousContentSha256"] = Value::Null;
    codevalanche_projects::fs::write_json(&path, &unsafe_j).unwrap();
    let s = studio::durability(&ctx, &m).unwrap();
    assert_eq!(s["interruptedMutation"], true);
    assert!(path.exists());
}
#[test]
fn mixed_newlines_keep_native_kernel_conventions() {
    let (_t, ctx, m) = setup();
    let root = ctx.root(&m).unwrap();
    let original = b"first\r\nsecond\n";
    std::fs::write(root.join("source.txt"), original).unwrap();
    files::handle(&ctx,&m,"PUT","files",&BTreeMap::new(),&json!({"path":"source.txt","content":"first\nchanged\n","expectedPreviousContentSha256":files::tree::hash(original)})).unwrap();
    assert_eq!(
        std::fs::read(root.join("source.txt")).unwrap(),
        b"first\r\nchanged\r\n"
    );
    assert!(!root.join(".creator/workspace.lease.json").exists());
}

#[test]
fn mixed_eof_replacement_preserves_exact_file_save_separators() {
    let (_t, ctx, m) = setup();
    let path = ctx.root(&m).unwrap().join("correction.ts");
    let before = b"keepFirst()\nkeepSecond()\r\nreplacement()";
    let restored = "keepFirst()\nkeepSecond()\r\nkeepThird()";
    std::fs::write(&path, before).unwrap();
    let result = files::handle(
        &ctx,
        &m,
        "PUT",
        "files",
        &BTreeMap::new(),
        &json!({
            "path": "correction.ts",
            "content": restored,
            "expectedPreviousContentSha256": files::tree::hash(before),
        }),
    )
    .unwrap();
    assert_eq!(result["ok"], true);
    assert_eq!(std::fs::read(path).unwrap(), restored.as_bytes());
}

#[test]
fn readonly_target_refuses_before_any_batch_entry_lands() {
    let (_t, ctx, m) = setup();
    let root = ctx.root(&m).unwrap();
    let locked = root.join("locked.txt");
    std::fs::write(&locked, "old").unwrap();
    let mut p = std::fs::metadata(&locked).unwrap().permissions();
    p.set_readonly(true);
    std::fs::set_permissions(&locked, p).unwrap();
    let result = files::apply_mutation(
        &ctx,
        &m,
        "file_operation",
        "atomic batch",
        vec![
            ("new.txt".into(), Some("new".into()), Some("absent".into())),
            (
                "locked.txt".into(),
                Some("changed".into()),
                Some(files::tree::hash(b"old")),
            ),
        ],
        None,
    );
    let mut p = std::fs::metadata(&locked).unwrap().permissions();
    p.set_readonly(false);
    std::fs::set_permissions(&locked, p).unwrap();
    assert!(result.unwrap_err().message.contains("read-only target"));
    assert!(!root.join("new.txt").exists());
    assert_eq!(std::fs::read(&locked).unwrap(), b"old");
    assert!(!root.join(".creator/mutations/journal").exists());
}
#[test]
fn missing_root_is_not_restored_by_reads_or_failed_saves() {
    let (_t, ctx, m) = setup();
    let root = ctx.root(&m).unwrap();
    let parent = PathBuf::from(std::env::var_os("FN1_TEST_ROOT").unwrap())
        .canonicalize()
        .unwrap();
    assert!(root.canonicalize().unwrap().starts_with(parent));
    std::fs::remove_dir_all(&root).unwrap();
    assert!(files::handle(
        &ctx,
        &m,
        "GET",
        "files/status",
        &BTreeMap::from([("path".into(), "missing.txt".into())]),
        &Value::Null
    )
    .is_err());
    assert!(files::handle(
        &ctx,
        &m,
        "PUT",
        "files",
        &BTreeMap::new(),
        &json!({"path":"new.txt","content":"x","expectedPreviousContentSha256":"absent"})
    )
    .is_err());
    assert!(!root.exists());
}
#[test]
fn malformed_nested_agent_run_is_not_rendered_as_success() {
    let (_t, ctx, m) = setup();
    let corpus: Value = serde_json::from_str(include_str!(
        "../../../../../tests/git/fn1-studio-history-oracle.json"
    ))
    .unwrap();
    let case = corpus
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "missing-readiness")
        .unwrap();
    codevalanche_projects::fs::write_json(
        &ctx.metadata_root(&m)
            .unwrap()
            .join(".creator/agent-loops.json"),
        &case["raw"],
    )
    .unwrap();
    assert!(
        studio::panels::ledger(&ctx, &m).is_err(),
        "Node refuses required nested readiness; native must refuse the same record"
    );
}

#[test]
fn studio_panel_documents_preserve_absent_blank_and_invalid_results() {
    let (_t, ctx, m) = setup();
    let metadata = ctx.metadata_root(&m).unwrap().join(".creator");
    let loops = metadata.join("agent-loops.json");
    let read = || studio::panels::ledger(&ctx, &m);
    let absent = read().unwrap();

    std::fs::write(&loops, " \n ").unwrap();
    assert_eq!(read().unwrap(), absent);
    std::fs::write(&loops, "{").unwrap();
    assert_eq!(read().unwrap_err().code, "invalid_json");
    std::fs::write(&loops, [0xffu8]).unwrap();
    assert_eq!(read().unwrap_err().code, "io_error");

    std::fs::write(&loops, " ").unwrap();
    std::fs::write(metadata.join("archive-deletions.json"), " ").unwrap();
    assert_eq!(read().unwrap_err().code, "invalid_json");
}

/// The ledger is derived from the saved histories at every read, so rows
/// written by any older version name their kind too.
#[test]
fn a_coordination_row_of_the_ledger_names_its_kind_by_code() {
    let (_t, ctx, m) = setup();
    let row = |id: &str, source: &str, actor: &str, summary: &str| {
        json!({"id":id,"workspaceId":"fixture","turnId":"run_1","source":source,"actor":actor,"summary":summary,"fileChanges":[],"createdAt":"2026-10-28T00:00:00.000Z"})
    };
    codevalanche_projects::fs::write_json(
        &ctx.metadata_root(&m).unwrap().join(".creator/activity.json"),
        &json!({"workspaceId":"fixture","entries":[
            row("changed", "agent_coordination", "system", "Workspace revision changed before execution; the agent continued with the latest context."),
            row("choice", "agent_coordination", "user", "User refreshed context after a stale workspace pause."),
            row("save", "file_save", "user", "Saved one file."),
        ]}),
    )
    .unwrap();
    let ledger = studio::panels::ledger(&ctx, &m).unwrap();
    let kind = |id: &str| {
        let id = format!("workspace-activity:{id}");
        ledger["entries"].as_array().unwrap().iter().find(|e| e["id"] == json!(id)).unwrap().get("coordination").cloned()
    };
    assert_eq!(kind("changed"), Some(json!("advisory")));
    assert_eq!(kind("choice"), Some(json!("recovery")));
    assert_eq!(kind("save"), None);
}

#[test]
fn stale_admitted_save_refuses_after_manifest_removal() {
    let (_t, ctx, m) = setup();
    let root = ctx.root(&m).unwrap();
    std::fs::remove_file(root.join(".creator/workspace.json")).unwrap();
    let result = files::handle(
        &ctx,
        &m,
        "PUT",
        "files",
        &BTreeMap::new(),
        &json!({"path":"resurrect.txt","content":"must not land","expectedPreviousContentSha256":"absent"}),
    );
    assert!(
        result.is_err(),
        "an admitted but deleted workspace must not be resurrected"
    );
    assert!(!root.join("resurrect.txt").exists());
    assert!(!root.join(".creator/workspace.json").exists());
}

#[test]
fn durable_journal_keeps_the_retained_node_transaction_namespace() {
    let (_d, mut ctx, m) = setup();
    ctx.now = "2026-10-28T00:00:02.000Z".into();
    files::handle(
        &ctx,
        &m,
        "PUT",
        "files",
        &BTreeMap::new(),
        &json!({"path":"journal.txt","content":"one","expectedPreviousContentSha256":"absent"}),
    )
    .unwrap();
    let plan = codevalanche_fs_journal::recovery::plan_recovery(
        &ctx.root(&m).unwrap().join(".creator/mutations"),
        &Default::default(),
    )
    .unwrap();
    let ids = plan
        .verdicts
        .into_iter()
        .filter_map(|v| match v {
            codevalanche_fs_journal::recovery::TransactionVerdict::Complete { id, .. } => {
                Some(id.to_string())
            }
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(ids.len(), 1);
    assert!(ids[0].starts_with("cwm-"), "{ids:?}");
    assert!(ids[0].ends_with("-2026-10-28T00-00-02.000Z"), "{ids:?}");
}

/// An ordinary editor save of a new file.
fn save_new(ctx: &ProjectsContext, m: &Value, path: &str) {
    let body = json!({"path":path,"content":"text\n","expectedPreviousContentSha256":"absent"});
    if let Err(error) = files::handle(ctx, m, "PUT", "files", &BTreeMap::new(), &body) {
        panic!("{path} was not saved: {} {}", error.code, error.message);
    }
}

#[test]
fn saves_of_one_instant_leave_the_project_writable() {
    let (_t, ctx, m) = setup();
    for path in ["first.txt", "second.txt", "third.txt"] {
        save_new(&ctx, &m, path);
    }
}

#[test]
fn writes_of_one_turn_leave_the_project_writable() {
    let (_t, ctx, m) = setup();
    // Alike for longer than an id may be, so the unique part must survive the cut.
    let turn = "t".repeat(200);
    for path in ["first.txt", "second.txt"] {
        let edits = vec![(path.into(), Some("text\n".into()), Some("absent".into()))];
        files::apply_mutation(&ctx, &m, "file_operation", "Wrote a file.", edits, Some(&turn)).unwrap();
    }
    save_new(&ctx, &m, "ordinary.txt");
}

/// Two transactions of one request: to a temporary name, then to the new one.
#[cfg(windows)]
#[test]
fn a_case_only_rename_leaves_the_project_writable() {
    let (_t, mut ctx, m) = setup();
    save_new(&ctx, &m, "readme.txt");
    ctx.now = "2026-10-28T00:00:02.000Z".into();
    files::handle(
        &ctx,
        &m,
        "POST",
        "files/operation",
        &BTreeMap::new(),
        &json!({"operation":"rename","path":"readme.txt","targetPath":"README.txt"}),
    )
    .unwrap();
    ctx.now = "2026-10-28T00:00:03.000Z".into();
    save_new(&ctx, &m, "ordinary.txt");
}

/// Another program holds the file for longer than the save waits. The save is
/// refused, and the project takes saves again.
#[cfg(windows)]
#[test]
fn a_save_refused_by_a_held_file_leaves_the_project_writable() {
    use codevalanche_fs_journal::journal::{read_dir, JournalRecord};
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ: u32 = 1;
    let (_t, mut ctx, m) = setup();
    let root = ctx.root(&m).unwrap();
    std::fs::write(root.join("held.txt"), "before\n").unwrap();
    let save = |ctx: &ProjectsContext, path: &str, previous: &str| {
        let body = json!({"path":path,"content":"after\n","expectedPreviousContentSha256":previous});
        files::handle(ctx, &m, "PUT", "files", &BTreeMap::new(), &body)
            .map(|_| ())
            .map_err(|error| (error.code, error.message))
    };
    let before = files::tree::hash(b"before\n");

    let held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(root.join("held.txt"))
        .unwrap();
    let (code, message) = save(&ctx, "held.txt", &before).unwrap_err();
    assert_eq!(code, "mutation_engine_failed", "{message}");
    assert_eq!(std::fs::read(root.join("held.txt")).unwrap(), b"before\n");
    let journal =
        read_dir(&root.join(".creator/mutations/journal"), &Default::default()).unwrap();
    let labels: Vec<_> = journal.records.iter().map(JournalRecord::label).collect();
    assert_eq!(labels.iter().filter(|label| **label == "rollback").count(), 1, "{labels:?}");
    assert!(!labels.contains(&"abandoned"), "{labels:?}");

    // Another file while this one is still held, then the same one once free.
    ctx.now = "2026-10-28T00:01:00.000Z".into();
    assert_eq!(save(&ctx, "other.txt", "absent"), Ok(()));
    drop(held);
    ctx.now = "2026-10-28T00:02:00.000Z".into();
    assert_eq!(save(&ctx, "held.txt", &before), Ok(()));
    assert_eq!(std::fs::read(root.join("held.txt")).unwrap(), b"after\n");
}

#[cfg(windows)]
#[test]
fn editor_save_waits_out_a_short_reader_without_losing_bom_or_line_endings() {
    use codevalanche_fs_journal::io_scope::{Observer, Scope};
    use std::{
        fs, io,
        os::windows::fs::OpenOptionsExt,
        path::Path,
        sync::{Arc, Mutex, OnceLock},
        time::{Duration, Instant},
    };

    struct Reader {
        target: PathBuf,
        opened: OnceLock<Instant>,
        held: Mutex<Option<fs::File>>,
    }
    impl Observer for Reader {
        fn transfer(
            &self,
            _: &str,
            path: &Path,
            _: u64,
            write: bool,
            requested: usize,
            transfer: &mut dyn FnMut(usize) -> io::Result<usize>,
        ) -> io::Result<usize> {
            let count = transfer(requested)?;
            if write
                && path.parent().unwrap().canonicalize()?
                    == self.target.parent().unwrap().canonicalize()?
                && self.opened.get().is_none()
            {
                let reader = fs::OpenOptions::new()
                    .read(true)
                    .share_mode(3)
                    .open(&self.target)?;
                *self.held.lock().unwrap() = Some(reader);
                self.opened.set(Instant::now()).unwrap();
            }
            Ok(count)
        }
        fn replaced(&self, _: &Path) {}
        fn operation(&self, _: &str, name: &'static str) {
            // Keep the full 450 ms contention window. Release only after a real
            // sharing conflict, before the next guarded rename attempt.
            if name == "rename_retry"
                && self.opened.get().is_some_and(|t| t.elapsed() >= Duration::from_millis(450))
            {
                self.held.lock().unwrap().take();
            }
        }
    }
    let (_fixture, ctx, manifest) = setup();
    let path = ctx.root(&manifest).unwrap().join("notițe.txt");
    let before = b"\xef\xbb\xbfhello\r\nworld\r\n";
    fs::write(&path, before).unwrap();
    let reader = Arc::new(Reader {
        target: path.clone(),
        opened: OnceLock::new(),
        held: Mutex::new(None),
    });
    let result = Scope::run(Some(Scope::new(reader.clone(), "editor")), || {
        files::handle(
            &ctx,
            &manifest,
            "PUT",
            "files",
            &BTreeMap::new(),
            &json!({"path":"notițe.txt","content":"hello\nnew\n","expectedPreviousContentSha256":files::tree::hash(before)}),
        )
    });
    assert!(reader.opened.get().is_some(), "staged editor document");
    assert!(reader.held.lock().unwrap().is_none(), "no retry while the document was held");
    assert_eq!(result.unwrap()["ok"], true);
    assert_eq!(fs::read(path).unwrap(), b"\xef\xbb\xbfhello\r\nnew\r\n");
}

#[cfg(windows)]
#[test]
fn editor_reopens_after_abrupt_exit_before_publication() {
    use codevalanche_fs_journal::io_scope::{Observer, Scope};
    use std::{fs, io, path::Path, process, sync::Arc};

    const INPUT: &[u8] = b"old\r\ntext\r\n";
    const OUTPUT: &[u8] = b"new\r\ntext\r\n";
    const NAME: &str = "document.txt";
    const MODE: &str = "CV_EDITOR_SAVE_PROBE";

    struct ExitDuringStage(PathBuf);
    impl Observer for ExitDuringStage {
        fn transfer(
            &self,
            _: &str,
            path: &Path,
            _: u64,
            write: bool,
            requested: usize,
            transfer: &mut dyn FnMut(usize) -> io::Result<usize>,
        ) -> io::Result<usize> {
            if write
                && requested == OUTPUT.len()
                && path.parent().unwrap().canonicalize()? == self.0
            {
                assert_ne!(path.file_name().unwrap(), NAME);
                assert_eq!(transfer(3)?, 3);
                // No Rust destructors, no transaction rollback, real bytes on disk.
                process::exit(73);
            }
            transfer(requested)
        }
        fn replaced(&self, _: &Path) {}
        fn operation(&self, _: &str, _: &'static str) {}
    }

    if let Ok(mode) = std::env::var(MODE) {
        let mut ctx = context_at(&std::env::current_dir().unwrap());
        let root = ctx.workspace_dir("fixture").unwrap();
        let manifest: Value =
            serde_json::from_slice(&fs::read(root.join(".creator/workspace.json")).unwrap())
                .unwrap();
        if mode == "stop" {
            let observer = Scope::new(
                Arc::new(ExitDuringStage(root.canonicalize().unwrap())),
                "save",
            );
            Scope::run(Some(observer), || {
                files::handle(
                    &ctx, &manifest, "PUT", "files", &BTreeMap::new(),
                    &json!({"path":NAME,"content":"new\ntext\n","expectedPreviousContentSha256":files::tree::hash(INPUT)}),
                ).unwrap();
            });
            panic!("the staging write never happened");
        }
        let query = BTreeMap::from([("path".to_owned(), NAME.to_owned())]);
        let reopened =
            files::handle(&ctx, &manifest, "GET", "files", &query, &Value::Null).unwrap();
        let expected = if mode == "retry" { INPUT } else { OUTPUT };
        assert_eq!(reopened["content"], std::str::from_utf8(expected).unwrap());
        if mode == "retry" {
            // Advance the synthetic clock past the prior writer's 30-second lease.
            ctx.now = "2026-10-28T00:02:00.000Z".into();
            files::handle(
                &ctx, &manifest, "PUT", "files", &BTreeMap::new(),
                &json!({"path":NAME,"content":"new\ntext\n","expectedPreviousContentSha256":files::tree::hash(INPUT)}),
            ).unwrap();
        }
        return;
    }

    let (fixture, ctx, manifest) = setup();
    let target = ctx.root(&manifest).unwrap().join(NAME);
    fs::write(&target, INPUT).unwrap();
    let run = |mode: &str| {
        process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                std::thread::current().name().unwrap(),
                "--nocapture",
            ])
            .current_dir(fixture.path())
            .env(MODE, mode)
            .status()
            .unwrap()
            .code()
    };
    assert_eq!(run("stop"), Some(73));
    assert_eq!(fs::read(&target).unwrap(), INPUT);
    assert_eq!(run("retry"), Some(0));
    assert_eq!(fs::read(&target).unwrap(), OUTPUT);
    assert_eq!(run("read"), Some(0));
}

/// 1.1.90 named every write of one turn (or instant) with one id.
#[test]
fn a_project_that_an_older_version_wrote_twice_under_one_id_can_be_saved() {
    use codevalanche_fs_journal::{ops::Precondition, txn::{execute, TransactionContext}, FileOp, FsLimits, TransactionId, TransactionPlan};
    let (_t, ctx, m) = setup();
    let root = ctx.root(&m).unwrap();
    for n in ["one.txt", "two.txt"] {
        let r = execute(
            TransactionContext { root: root.clone(), state_dir: root.join(".creator/mutations"), limits: FsLimits::default(), commit_observer: None },
            TransactionPlan { id: TransactionId::parse(&files::mutation_transaction_id("run-fixture")).unwrap(), root: root.clone(),
                ops: vec![FileOp::WriteFile { path: n.into(), content: b"x".to_vec(), precondition: Precondition::None, create_parents: true }], summary: "s".into() }, 1).unwrap();
        assert!(r.is_success());
    }
    save_new(&ctx, &m, "ordinary.txt");
}

#[test]
fn a_first_save_in_your_own_repository_leaves_only_your_file_to_commit() {
    let (_t, ctx, m) = setup();
    let root = ctx.root(&m).unwrap();
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git").arg("-C").arg(&root).args(args).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap()
    };
    git(&["init", "-q"]);
    let body = json!({"path":"a.txt","content":"a\n","expectedPreviousContentSha256":"absent"});
    files::handle(&ctx, &m, "PUT", "files", &BTreeMap::new(), &body).unwrap();
    assert!(root.join(".creator/mutations/journal").is_dir());
    assert_eq!(git(&["status", "--porcelain"]), "?? a.txt\n");
}

/// Also "demo.txt" to "DEMO.txt": one file on Windows, and one path for the engine everywhere.
#[test]
fn a_renamed_or_duplicated_file_keeps_its_bytes_and_leaves_nothing_else_behind() {
    for text in ["one\ntwo\n", "one\r\ntwo\r\n", "one\r\ntwo\nthree\r\n", "one\ntwo\r\nthree\n", "\u{feff}one\r\ntwo\n", "one\rtwo\n"] {
        for (operation, target) in [("duplicate", "copy.txt"), ("rename", "next.txt"), ("rename", "DEMO.txt")] {
            let (_t, ctx, m) = setup();
            let root = ctx.root(&m).unwrap();
            std::fs::write(root.join("demo.txt"), text).unwrap();
            files::handle(&ctx, &m, "POST", "files/operation", &BTreeMap::new(),
                &json!({"operation":operation,"path":"demo.txt","targetPath":target})).unwrap();
            assert_eq!(std::fs::read_to_string(root.join(target)).unwrap(), text, "{operation} {target} {text:?}");
            let mut names = std::fs::read_dir(&root).unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .filter(|name| name.ends_with(".txt")).collect::<Vec<_>>();
            names.sort();
            assert_eq!(names, if operation == "duplicate" { vec!["copy.txt", "demo.txt"] } else { vec![target] });
        }
    }
}

/// The record a holder of the project's lease leaves in `.creator`, and who may
/// take the lease over it. The fixture's clock moves only where a test moves it.
mod workspace_lease {
    use super::*;
    use codevalanche_projects::{files::lease::DirectoryLease, ProjectsResult};
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, Stdio};

    const OWNER: &str = "CODEVALANCHE_FILES_LEASE_OWNER_FIXTURE";
    /// 31 seconds after the fixture's clock: past the record's 30.
    const LATER: &str = "2026-10-28T00:00:31.000Z";
    /// Past the 30 seconds of a lock folder too, however slowly the test runs.
    const MUCH_LATER: &str = "2026-10-28T00:02:00.000Z";

    fn record(ctx: &ProjectsContext, m: &Value) -> PathBuf {
        ctx.metadata_root(m).unwrap().join(".creator/workspace.lease.json")
    }
    fn save_as(ctx: &ProjectsContext, m: &Value, name: &str) -> ProjectsResult<Value> {
        files::handle(
            ctx, m, "PUT", "files", &BTreeMap::new(),
            &json!({"path":name,"content":"saved\n","expectedPreviousContentSha256":"absent"}),
        )
    }
    fn save(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
        save_as(ctx, m, "saved.txt")
    }
    fn assert_saves(ctx: &ProjectsContext, m: &Value) {
        if let Err(error) = save(ctx, m) {
            panic!("the save was refused: {}", error.message);
        }
        assert_eq!(std::fs::read(ctx.root(m).unwrap().join("saved.txt")).unwrap(), b"saved\n");
        assert!(!record(ctx, m).exists());
    }
    /// Refused both while the record is current and after it expired, and the
    /// record stays as its owner wrote it.
    fn assert_never_taken_over(ctx: &mut ProjectsContext, m: &Value) {
        let before = std::fs::read(record(ctx, m)).unwrap();
        for (now, refusal) in [
            (ctx.now.clone(), "workspace_lease_held:"),
            (LATER.to_owned(), "run_lease_expired_requires_takeover:"),
        ] {
            ctx.now = now;
            let error = save(ctx, m).unwrap_err();
            assert!(error.message.starts_with(refusal), "{}", error.message);
            assert_eq!(std::fs::read(record(ctx, m)).unwrap(), before);
            assert!(!ctx.root(m).unwrap().join("saved.txt").exists());
        }
    }

    /// The other process: takes the fixture project's lease and keeps it until
    /// its input closes or it is killed. False in the test itself.
    fn is_owner_process() -> bool {
        let Ok(mode) = std::env::var(OWNER) else {
            return false;
        };
        let ctx = context_at(&std::env::current_dir().unwrap());
        let root = ctx.workspace_dir("fixture").unwrap();
        let manifest =
            codevalanche_projects::fs::read_json(&root.join(".creator/workspace.json")).unwrap();
        let mut lease = DirectoryLease::workspace(&ctx, &manifest).unwrap();
        if mode == "record" {
            // Only the record is left to speak for this owner.
            lease.prepare_relocation().unwrap();
        }
        println!("\nlease-ready");
        std::io::copy(&mut std::io::stdin(), &mut std::io::sink()).unwrap();
        true
    }
    struct Owner(Child);
    impl Owner {
        fn start(fixture: &tempfile::TempDir, test: &str, mode: &str) -> Self {
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", &format!("workspace_lease::{test}"), "--nocapture"])
                .current_dir(fixture.path())
                .env(OWNER, mode)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let output = child.stdout.take().unwrap();
            let owner = Self(child);
            assert!(
                BufReader::new(output).lines().any(|line| line.unwrap() == "lease-ready"),
                "the other process did not take the lease"
            );
            owner
        }
        fn kill(&mut self) {
            self.0.kill().unwrap();
            self.0.wait().unwrap();
        }
    }
    impl Drop for Owner {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// Exactly what a failed delete at release leaves: this process's own
    /// record, after the lease that wrote it has ended.
    fn leave_own_record(ctx: &ProjectsContext, m: &Value) {
        let lease = DirectoryLease::workspace(ctx, m).unwrap();
        let bytes = std::fs::read(record(ctx, m)).unwrap();
        lease.finish().unwrap();
        std::fs::write(record(ctx, m), bytes).unwrap();
    }

    #[test]
    fn an_expired_record_of_an_ended_lease_of_this_process_does_not_block_saving() {
        let (_fixture, mut ctx, m) = setup();
        leave_own_record(&ctx, &m);
        ctx.now = LATER.into();
        assert_saves(&ctx, &m);
    }

    #[test]
    fn a_current_record_of_an_ended_lease_of_this_process_does_not_block_saving() {
        let (_fixture, ctx, m) = setup();
        leave_own_record(&ctx, &m);
        assert_saves(&ctx, &m);
    }

    /// Every part of a record has to say that it is this process's ended lease.
    #[test]
    fn a_record_that_is_not_provably_our_own_stays_refused() {
        let (_fixture, ctx, m) = setup();
        leave_own_record(&ctx, &m);
        let own = codevalanche_projects::fs::read_json(&record(&ctx, &m)).unwrap();
        let owner = own["ownerId"].as_str().unwrap();
        for (field, value) in [
            ("ownerPid", json!(std::process::id() + 1)),
            ("ownerId", json!(owner.replace("codevalanche-workspace-mutation:", "another-owner:"))),
            ("ownerProcessStartFingerprint", json!("0".repeat(64))),
            ("ownerProcessStartFingerprint", Value::Null),
        ] {
            let mut other = own.clone();
            other[field] = value;
            codevalanche_projects::fs::write_json(&record(&ctx, &m), &other).unwrap();
            let error = save(&ctx, &m).unwrap_err();
            assert!(error.message.starts_with("workspace_lease_held:"), "{field}: {}", error.message);
        }
        codevalanche_projects::fs::write_json(&record(&ctx, &m), &own).unwrap();
        assert_saves(&ctx, &m);
    }

    /// Kept on purpose: a process id seen from another computer, on a shared
    /// folder, looks dead here while its owner is saving. Only the record's 30
    /// seconds protect that owner, so a dead owner is not judged before them.
    /// The owner is killed while it holds the lease, not in the middle of a
    /// write: once with only its record left, once with the lock folder too.
    #[test]
    fn a_killed_owner_is_taken_over_only_once_its_record_expired() {
        if is_owner_process() {
            return;
        }
        for mode in ["record", "folder"] {
            let (fixture, mut ctx, m) = setup();
            let mut owner = Owner::start(
                &fixture,
                "a_killed_owner_is_taken_over_only_once_its_record_expired",
                mode,
            );
            owner.kill();
            let error = save(&ctx, &m).unwrap_err();
            // On macOS a lock folder is judged by its age, before the record.
            let refusal = if mode == "folder" && !cfg!(any(windows, target_os = "linux")) {
                "workspace_lease_held_lock_held:"
            } else {
                "workspace_lease_held:"
            };
            assert!(error.message.starts_with(refusal), "{mode}: {}", error.message);
            assert!(record(&ctx, &m).exists());
            ctx.now = MUCH_LATER.into();
            assert_saves(&ctx, &m);
        }
    }

    #[cfg(windows)]
    fn hold_against_deletion(path: &std::path::Path) -> std::fs::File {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_SHARE_READ | FILE_SHARE_WRITE, without FILE_SHARE_DELETE.
        std::fs::OpenOptions::new().read(true).share_mode(3).open(path).unwrap()
    }

    /// The whole chain with a real hold: it starts in the middle of the save and
    /// outlasts it. The save is a success; the next one, at once, takes the
    /// leftover record back.
    #[cfg(windows)]
    #[test]
    fn a_save_whose_record_is_held_succeeds_and_the_next_one_takes_it_back() {
        use codevalanche_fs_journal::io_scope::{Observer, Scope};
        use std::{fs::File, io, path::Path, sync::{Arc, Mutex}};
        struct Holder {
            record: PathBuf,
            held: Mutex<Option<File>>,
        }
        impl Observer for Holder {
            fn transfer(
                &self,
                _: &str,
                _: &Path,
                _: u64,
                _: bool,
                requested: usize,
                transfer: &mut dyn FnMut(usize) -> io::Result<usize>,
            ) -> io::Result<usize> {
                let mut held = self.held.lock().unwrap();
                if held.is_none() && self.record.exists() {
                    *held = Some(hold_against_deletion(&self.record));
                }
                drop(held);
                transfer(requested)
            }
            fn replaced(&self, _: &Path) {}
            fn operation(&self, _: &str, _: &'static str) {}
        }
        let (_fixture, ctx, m) = setup();
        let holder = Arc::new(Holder { record: record(&ctx, &m), held: Mutex::new(None) });
        let first = Scope::run(Some(Scope::new(holder.clone(), "save")), || {
            save_as(&ctx, &m, "first.txt")
        });
        assert!(holder.held.lock().unwrap().is_some(), "the record was never held");
        if let Err(error) = first {
            panic!("the written save was refused: {}", error.message);
        }
        assert_eq!(std::fs::read(ctx.root(&m).unwrap().join("first.txt")).unwrap(), b"saved\n");
        assert!(record(&ctx, &m).exists(), "the hold did not deny the deletion");
        holder.held.lock().unwrap().take();
        assert_saves(&ctx, &m);
    }

    /// The new file is already visible when the transaction's journal stops
    /// taking records, so the transaction cannot be closed. That is an error,
    /// and the file is taken back.
    #[test]
    fn a_save_whose_transaction_cannot_be_closed_is_an_error() {
        use codevalanche_fs_journal::io_scope::{Observer, Scope};
        use std::{io, path::Path, sync::{Arc, Mutex}};
        const NAME: &str = "a_save_whose_transaction_cannot_be_closed_is_an_error";
        const ALONE: &str = "CODEVALANCHE_FILES_JOURNAL_LIMIT_FIXTURE";
        // Unix has no mandatory lock: there the process's own file size limit
        // stops the journal, so the test runs in a process of its own.
        if cfg!(unix) && std::env::var_os(ALONE).is_none() {
            let status = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", &format!("workspace_lease::{NAME}"), "--nocapture"])
                .env(ALONE, "1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        #[cfg(windows)]
        type Block = Vec<std::fs::File>;
        #[cfg(unix)]
        type Block = libc::rlimit;
        #[cfg(windows)]
        fn block(journal: &Path) -> Block {
            std::fs::read_dir(journal)
                .unwrap()
                .map(|entry| {
                    let file = std::fs::File::open(entry.unwrap().path()).unwrap();
                    file.lock().unwrap();
                    file
                })
                .collect()
        }
        #[cfg(unix)]
        fn block(_: &Path) -> Block {
            // SAFETY: plain calls with a live, initialized rlimit.
            unsafe {
                let mut before: libc::rlimit = std::mem::zeroed();
                libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
                assert_eq!(libc::getrlimit(libc::RLIMIT_FSIZE, &mut before), 0);
                let none = libc::rlimit { rlim_cur: 0, rlim_max: before.rlim_max };
                assert_eq!(libc::setrlimit(libc::RLIMIT_FSIZE, &none), 0);
                before
            }
        }
        #[cfg(windows)]
        fn lift(block: Block) {
            assert!(!block.is_empty());
        }
        #[cfg(unix)]
        fn lift(before: Block) {
            // SAFETY: restores the limit read above.
            assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_FSIZE, &before) }, 0);
        }
        struct Blocker {
            journal: PathBuf,
            block: Mutex<Option<Block>>,
        }
        impl Observer for Blocker {
            fn transfer(
                &self,
                _: &str,
                _: &Path,
                _: u64,
                _: bool,
                requested: usize,
                transfer: &mut dyn FnMut(usize) -> io::Result<usize>,
            ) -> io::Result<usize> {
                transfer(requested)
            }
            fn replaced(&self, path: &Path) {
                if path.file_name().is_some_and(|name| name == "unclosed.txt") {
                    *self.block.lock().unwrap() = Some(block(&self.journal));
                }
            }
            fn operation(&self, _: &str, _: &'static str) {}
        }
        let (_fixture, ctx, m) = setup();
        let root = ctx.root(&m).unwrap();
        let blocker = Arc::new(Blocker {
            journal: root.join(".creator/mutations/journal"),
            block: Mutex::new(None),
        });
        let refused = Scope::run(Some(Scope::new(blocker.clone(), "save")), || {
            save_as(&ctx, &m, "unclosed.txt")
        });
        let block = blocker.block.lock().unwrap().take();
        lift(block.expect("the file was never published"));
        let error = refused.unwrap_err();
        assert_eq!(error.code, "mutation_engine_failed", "{}", error.message);
        assert!(!root.join("unclosed.txt").exists());
        assert!(!record(&ctx, &m).exists());
        assert_saves(&ctx, &m);
    }

    #[test]
    fn a_live_owner_in_another_process_is_never_taken_over() {
        if is_owner_process() {
            return;
        }
        let (fixture, mut ctx, m) = setup();
        let _owner = Owner::start(
            &fixture,
            "a_live_owner_in_another_process_is_never_taken_over",
            "record",
        );
        assert_never_taken_over(&mut ctx, &m);
    }

    /// The project's deletion keeps the record while it moves the folder: the
    /// same process id alone never makes a record free.
    #[test]
    fn a_record_kept_for_a_relocation_is_never_taken_over_by_the_same_process() {
        let (_fixture, mut ctx, m) = setup();
        let mut lease = DirectoryLease::workspace(&ctx, &m).unwrap();
        lease.prepare_relocation().unwrap();
        assert_never_taken_over(&mut ctx, &m);
        lease.finish().unwrap();
        assert_saves(&ctx, &m);
    }

    #[test]
    fn a_running_save_refuses_a_second_one_even_past_the_record_expiry() {
        let (_fixture, mut ctx, m) = setup();
        let lease = DirectoryLease::workspace(&ctx, &m).unwrap();
        let error = save(&ctx, &m).unwrap_err();
        assert!(error.message.starts_with("workspace_lease_held_lock_held:"), "{}", error.message);
        ctx.now = MUCH_LATER.into();
        let error = save(&ctx, &m).unwrap_err();
        // On macOS the old lock folder is given up, and the record of the live
        // owner refuses; elsewhere a folder that is held is not judged by age.
        let refusal = if cfg!(any(windows, target_os = "linux")) {
            "workspace_lease_held_lock_held:"
        } else {
            "run_lease_expired_requires_takeover:"
        };
        assert!(error.message.starts_with(refusal), "{}", error.message);
        assert!(!ctx.root(&m).unwrap().join("saved.txt").exists());
        drop(lease);
    }

    #[test]
    fn two_holders_never_run_at_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::{Duration, Instant};
        let (_fixture, ctx, m) = setup();
        let (inside, refused, savers) = (AtomicUsize::new(0), AtomicUsize::new(0), AtomicUsize::new(4));
        let deadline = Instant::now() + Duration::from_secs(60);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    for _ in 0..5 {
                        let lease = loop {
                            match DirectoryLease::workspace(&ctx, &m) {
                                Ok(lease) => break lease,
                                Err(error) => assert!(Instant::now() < deadline, "{}", error.message),
                            }
                            refused.fetch_add(1, Ordering::SeqCst);
                            std::thread::yield_now();
                        };
                        assert_eq!(inside.fetch_add(1, Ordering::SeqCst), 0);
                        // Held until another saver, if one still has work, was refused once.
                        let before = refused.load(Ordering::SeqCst);
                        while savers.load(Ordering::SeqCst) > 1 && refused.load(Ordering::SeqCst) == before {
                            assert!(Instant::now() < deadline, "no other saver ever tried");
                            std::thread::yield_now();
                        }
                        inside.fetch_sub(1, Ordering::SeqCst);
                        // The proof is the counter. A release may still report
                        // an error: a scanner holds the record for too long, or
                        // the next holder's lease file appears while this one
                        // checks the folder it let go of.
                        let _ = lease.finish_classified();
                    }
                    savers.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
    }
}
