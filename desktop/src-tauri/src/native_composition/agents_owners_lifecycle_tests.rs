//! The lifecycle, checkpoint and run-preparation owners: compose_runtime
//! builds with them (and doubles for the other slots) and refuses without
//! each; the owners answer from the composed runtime and refuse, never
//! succeed, while their live owner is unbound.
use super::*;
use crate::native_composition::agents::{compose_runtime, tests::complete_owners, RunRuntimeOwners};
use codevalanche_projects::registry;
use std::{collections::BTreeMap, path::PathBuf, process::Command};

fn temp() -> tempfile::TempDir {
    let base = std::env::var_os("FN3_TEST_ROOT").map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.fn3-tools/test-profiles")
    });
    std::fs::create_dir_all(&base).unwrap();
    tempfile::tempdir_in(base.canonicalize().unwrap()).unwrap()
}
fn context(temp: &tempfile::TempDir) -> ProjectsContext {
    let ctx = ProjectsContext {
        storage_root: temp.path().join("workspaces"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T10:00:00.000Z".into(),
        authorization: None,
    };
    for dir in [&ctx.storage_root, &ctx.profile_dir, &ctx.home_dir] {
        std::fs::create_dir_all(dir).unwrap();
    }
    ctx
}
fn production(root: &std::path::Path, journal: &std::path::Path) -> RunRuntimeOwners {
    let mut owners = complete_owners(root, journal);
    owners.lifecycle = Some(lifecycle_owner());
    owners.checkpoint = Some(Arc::new(RuntimeCheckpointSources));
    owners.run_preparation = Some(Arc::new(RuntimeRunPreparation));
    owners
}

#[test]
fn the_runtime_composes_with_the_production_lifecycle_checkpoint_and_preparation_owners() {
    let temp = temp();
    let root = temp.path().join("home");
    std::fs::create_dir_all(&root).unwrap();
    for slot in ["lifecycle", "checkpoint", "run_preparation"] {
        let journal = temp.path().join(format!("journal-{slot}"));
        let mut owners = production(&root, &journal);
        match slot {
            "lifecycle" => owners.lifecycle = None,
            "checkpoint" => owners.checkpoint = None,
            _ => owners.run_preparation = None,
        }
        assert_eq!(owners.missing(), vec![slot]);
        assert!(compose_runtime(owners).is_none());
        assert!(!journal.exists(), "{slot}: no journal is opened while an owner is missing");
    }
    let composed = compose_runtime(production(&root, &temp.path().join("journal"))).expect("every owner is live");
    // Projects receives the production checkpoint and preparation owners.
    let projects = composed.projects;
    assert!(projects.checkpoint.is_some() && projects.run_preparation.is_some());
    assert!(prepared(Some(&composed.runtime)).is_ok());
}

#[test]
fn checkpoint_sources_come_from_the_composed_journal() {
    let temp = temp();
    let root = temp.path().join("home");
    std::fs::create_dir_all(&root).unwrap();
    let composed = compose_runtime(production(&root, &temp.path().join("journal"))).expect("composed");
    let ctx = context(&temp);
    let manifest = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Checkpoint fixture"})).unwrap()["workspace"].clone();
    let sources = sources_for(&composed.runtime, &ctx, &manifest).expect("sources");
    // A fresh signed journal is durable and clean, and holds no run of this workspace.
    assert_eq!(
        sources.tool_approval,
        json!({"state":"not-collected","note":"No validated Agent tool/approval receipts were observed for this workspace.","artifacts":[]})
    );
    assert_eq!(sources.usage_budget["state"], "not-collected");
    assert_eq!(sources.runtime_generation["state"], "not-collected");
    assert_eq!(sources.mcp_operations["state"], "not-collected");
    // FN-1 accepts them as trusted sources and records them in the bundle.
    let bundle = codevalanche_projects::snapshots::capture_checkpoint_with_sources(&ctx, &manifest, &sources).expect("bundle");
    assert!(bundle.to_string().contains("No Agent tool/approval receipts were observed for this workspace."));
}

#[test]
fn preparation_refuses_while_no_runtime_holds_the_journal() {
    let error = prepared(None).unwrap_err();
    assert_eq!((error.status, error.code.as_str()), (503, "native_owner_unavailable"));
}

#[test]
fn lifecycle_refuses_until_the_run_host_is_bound() {
    let temp = temp();
    let ctx = context(&temp);
    let host = LateLifecycleHost;
    let scope = ProjectLifecycleScope {
        workspace_id: "ws_absent".into(),
        metadata_root: temp.path().join("meta"),
        code_roots: vec![],
        conversation_ids: vec![],
    };
    let refused = host.reserve_project(&ctx, &scope).err().expect("refused");
    assert_eq!(refused.code, "native_owner_unavailable");
    assert_eq!(host.liveness(&ctx, Some("run_1")).unwrap_err().code, "native_owner_unavailable");
    assert_eq!(host.stop_and_prove_closure(&ctx, "run_1").unwrap_err().code, "native_owner_unavailable");
    let inventory = host.stop_inventory(&ctx, Some("run_1"));
    assert!(inventory.scope.is_none());
    assert_eq!(inventory.unavailable_reason.as_deref(), Some("native_owner_unavailable"));
    // Changed files need no run host.
    assert_eq!(
        host.changed_files(&ctx, None).unwrap(),
        json!({"state":"unavailable","reason":"workspace_root_unknown"})
    );
}

#[test]
fn porcelain_records_describe_changes_as_node_does() {
    let raw = [
        "# branch.oid 0123456789abcdef0123456789abcdef01234567",
        "# branch.head main",
        "1 .M N... 100644 100644 100644 aaa bbb src/a file.ts",
        "1 D. N... 100644 000000 000000 aaa 000 gone.txt",
        "1 A. N... 000000 100644 100644 000 bbb new.txt",
        "1 .T N... 100644 120000 120000 aaa bbb link",
        "2 R. N... 100644 100644 100644 aaa bbb R100 to.txt",
        "from.txt",
        "u UU N... 100644 100644 100644 100644 a b c both.txt",
        "? untracked/x.txt",
        "! ignored.log",
        "",
    ]
    .join("\0");
    assert_eq!(
        changed_files_from_porcelain(&raw).unwrap(),
        vec![
            json!({"path":"src/a file.ts","change":"modified"}),
            json!({"path":"gone.txt","change":"deleted"}),
            json!({"path":"new.txt","change":"added"}),
            json!({"path":"link","change":"modified"}),
            json!({"path":"to.txt","change":"renamed"}),
            json!({"path":"both.txt","change":"modified"}),
            json!({"path":"untracked/x.txt","change":"added"}),
        ]
    );
    assert_eq!(changed_files_from_porcelain("1 .M N... x\0").unwrap_err(), "status_entry_invalid");
    assert_eq!(changed_files_from_porcelain("z what\0").unwrap_err(), "status_entry_unrecognized");
    assert_eq!(changed_files_from_porcelain("? a\0# branch.head x\0").unwrap_err(), "status_header_after_entries");
}

#[test]
fn changed_files_read_a_real_repository_and_never_guess() {
    let git = |dir: &std::path::Path, args: &[&str]| {
        let status = Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false"])
            .args(args)
            .status();
        status.map(|s| s.success()).unwrap_or(false)
    };
    let temp = temp();
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    if !git(&repo, &["init", "-q"]) {
        eprintln!("git unavailable; skipped");
        return;
    }
    for name in ["keep.txt", "edit.txt", "drop.txt"] {
        std::fs::write(repo.join(name), name).unwrap();
    }
    assert!(git(&repo, &["add", "."]) && git(&repo, &["commit", "-q", "-m", "base"]));
    std::fs::write(repo.join("edit.txt"), "changed").unwrap();
    std::fs::remove_file(repo.join("drop.txt")).unwrap();
    std::fs::write(repo.join("fresh.txt"), "new").unwrap();
    let answer = recovery_changed_files(Some(&repo.to_string_lossy()));
    assert_eq!(answer["state"], "available", "{answer}");
    let mut files = answer["files"].as_array().unwrap().clone();
    files.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    assert_eq!(
        files,
        vec![
            json!({"path":"drop.txt","change":"deleted"}),
            json!({"path":"edit.txt","change":"modified"}),
            json!({"path":"fresh.txt","change":"added"}),
        ]
    );
    // Not a repository: unreadable, never "nothing changed". Outside the
    // checkout, which `temp()` sits inside and git would find upward.
    let outside = tempfile::tempdir().unwrap();
    let plain = outside.path().join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    let unread = recovery_changed_files(Some(&plain.to_string_lossy()));
    assert_eq!(unread["state"], "unavailable");
    assert!(unread["reason"].as_str().unwrap().starts_with("codevalanche_git_read_model_"));
}
