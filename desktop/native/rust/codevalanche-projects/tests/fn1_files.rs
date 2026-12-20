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
#[test]
fn conformance_and_non_utf8_refuse_without_mutation() {
    let (_t, ctx, m) = setup();
    let q = BTreeMap::new();
    let root = ctx.root(&m).unwrap();
    std::fs::write(root.join("legacy.txt"), [0xe9]).unwrap();
    for op in ["duplicate", "rename"] {
        let e = files::handle(
            &ctx,
            &m,
            "POST",
            "files/operation",
            &q,
            &json!({"operation":op,"path":"legacy.txt","targetPath":"copy.txt"}),
        )
        .unwrap_err();
        assert_eq!(e.code, "workspace_file_not_utf8");
        assert!(!root.join("copy.txt").exists());
    }
    let e=files::handle(&ctx,&m,"PUT","files",&q,&json!({"path":"src/a.ts","content":"import x from './missing'","expectedPreviousContentSha256":"absent"})).unwrap_err();
    assert!(e
        .message
        .contains("Local import cannot be resolved: ./missing."));
    assert!(!root.join("src/a.ts").exists());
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
    assert_eq!(ids, vec!["cwm-2026-10-28T00-00-02.000Z"]);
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
