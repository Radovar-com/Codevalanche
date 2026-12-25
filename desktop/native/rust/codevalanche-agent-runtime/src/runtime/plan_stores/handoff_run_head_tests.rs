//! Whether (event count, history epoch) is a complete name for what
//! `RuntimeStore::read_run` answers about a finished run. Facts worked out
//! from an ended run could only ever be kept between two Sends under a name
//! that changes whenever the events do, and only if no other store object can
//! write to the same journal.
use crate::{
    journal_compaction::CompactionOptions,
    kernel,
    runtime::plan_stores::handoff_paths,
    workspace::{undo, undo_record},
    AgentError, JournalConfig, RuntimeStore,
};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const NOW: &str = "2026-12-20T10:00:00.000Z";
const OWNER: &str = "run-head-fixture";

fn owned_folder() -> tempfile::TempDir {
    let base = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned temporary directory");
    tempfile::tempdir_in(base).unwrap()
}
fn config(root: &Path, owner: &str) -> JournalConfig {
    JournalConfig { root_dir: root.to_owned(), owner_id: owner.into(), external_key: None, created_at: NOW.into() }
}
fn open(root: &Path) -> Arc<RuntimeStore> {
    RuntimeStore::open(config(root, OWNER)).unwrap()
}
fn start(store: &RuntimeStore, run: &str, workspace: &str, at: &str) {
    let payload = json!({"actor":{"id":"local-user","kind":"local_user"},"workspace":{"id":workspace,"rootRef":"local:C:/repo"},"permissionSnapshot":[]});
    store.append(run, "run.started", &payload, at).unwrap();
}
/// The name under test.
fn head(store: &RuntimeStore, run: &str) -> (u64, u64) {
    (store.head_sequence(run).unwrap(), store.history_epoch())
}

/// Every writer of the journal goes through `append` or `append_many`. Once a
/// run ended, both refuse every kind of event, so its count never moves again.
#[test]
fn an_ended_run_takes_no_event_of_any_kind() {
    let folder = owned_folder();
    let store = open(&folder.path().join("journal"));
    for (run, end) in [("run_finished", "run.finished"), ("run_failed", "run.failed"), ("run_cancelled", "run.cancelled")] {
        start(&store, run, "w", NOW);
        if end == "run.cancelled" {
            store.append(run, "run.cancel.requested", &json!({"reason":"user"}), NOW).unwrap();
        }
        store.append(run, end, &json!({"reason":"fixture"}), NOW).unwrap();
        let (name, events) = (head(&store, run), store.read_run(run).unwrap());
        for kind in kernel::KINDS {
            let late = store.append(run, kind, &json!({"toolCallId":"late","reason":"late"}), NOW).unwrap_err();
            assert!(late.message.contains("event_after_terminal"), "{end} then {kind}: {}", late.message);
        }
        for kind in ["tool.stdout", "tool.stderr", "evidence.added"] {
            let group = vec![(kind.to_owned(), json!({"toolCallId":"late","chunk":"a"})), (kind.to_owned(), json!({"toolCallId":"late","chunk":"b"}))];
            let (committed, refusal) = store.append_many(run, &group, NOW);
            assert!(committed.is_empty() && refusal.is_some(), "{end} then two {kind}");
        }
        assert_eq!(head(&store, run), name);
        assert_eq!(store.read_run(run).unwrap(), events);
    }
}

/// Undo changes neither half of the name, and does not have to: it writes the
/// project's file, its snapshots and its operation history, never the journal.
#[test]
fn an_undo_writes_nothing_the_journal_or_its_reader_sees() {
    let folder = owned_folder();
    let projects = ProjectsContext {
        storage_root: folder.path().join("projects"),
        profile_dir: folder.path().join("profile"),
        home_dir: folder.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: NOW.into(),
        authorization: None,
    };
    std::fs::create_dir_all(&projects.home_dir).unwrap();
    let manifest = registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"Run head fixture"})).unwrap()["workspace"].clone();
    let workspace = manifest["id"].as_str().unwrap();
    let file = projects.root(&manifest).unwrap().join("main.rs");
    std::fs::write(&file, "after").unwrap();

    let root = folder.path().join("journal");
    let store = open(&root);
    let run = "run_undone";
    let tool = |extra: Value| {
        let mut payload = json!({"capabilityId":"external_agent.run","providerId":"claude-cli","toolCallId":"edit"});
        payload.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        payload
    };
    start(&store, run, workspace, NOW);
    store.append(run, "tool.requested", &tool(json!({"input":{"prompt":"Edit"},"cancelPolicy":"reversible"})), NOW).unwrap();
    store.append(run, "tool.started", &tool(json!({})), NOW).unwrap();
    let output = json!({
        "assistantMessage":"Edited",
        "diffArtifact":{"content":"diff --git a/main.rs b/main.rs\n--- a/main.rs\n+++ b/main.rs\n@@ -1 +1 @@\n-before\n+after\n"},
        "undoPreimage":{"files":[{"path":"main.rs","previousContent":"before","contentSha256":format!("{:x}", Sha256::digest(b"after"))}],"unrecoverablePaths":[]}
    });
    store.append(run, "tool.resolved", &tool(json!({"output":output})), NOW).unwrap();
    store.append(run, "run.finished", &json!({"summary":"Edited"}), NOW).unwrap();

    let files = || ["events.jsonl", "events.audit.jsonl", "events.head.json"].map(|name| std::fs::read(root.join(name)).unwrap());
    let seen = |store: &RuntimeStore| {
        let events = store.read_run(run).unwrap();
        let paths = handoff_paths::changed_paths(&kernel::replay(&events).unwrap(), "C:/repo");
        (head(store, run), events, paths)
    };
    let (journal, before) = (files(), seen(&store));
    assert_eq!(before.2, ["main.rs"]);

    let settled = kernel::replay(&before.1).unwrap();
    undo_record::record_native_turn(&projects, workspace, &settled, NOW).unwrap();
    let undone = undo::handle(&projects, &manifest, &json!({})).unwrap();
    assert_eq!(undone.status, 200, "{}", undone.body);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "before");
    assert!(undo::history(&projects, &manifest).unwrap()["entries"][0]["undoConsumedAt"].is_string());

    assert!(files() == journal, "an Undo wrote to the journal");
    assert_eq!(seen(&store), before);
}

/// The one write that changes an ended run's events: the archive pass empties
/// its raw output in place. The count stays the same, so the count alone is
/// not enough; the epoch moves.
#[test]
fn an_archive_pass_changes_the_events_and_only_the_epoch_tells() {
    let folder = owned_folder();
    let root = folder.path().join("journal");
    let store = open(&root);
    let chunk = "compile target: finished module\n".repeat(8192);
    for (run, at) in [("run_old", "2026-12-01T10:00:00.000Z"), ("run_recent", "2026-12-19T10:00:00.000Z")] {
        let tool = json!({"capabilityId":"external_agent.run","providerId":"claude-cli","toolCallId":"build"});
        let with = |key: &str, value: Value| {
            let mut payload = tool.clone();
            payload[key] = value;
            payload
        };
        start(&store, run, "w", at);
        let mut request = with("input", json!({"prompt":"Build"}));
        request["cancelPolicy"] = json!("reversible");
        store.append(run, "tool.requested", &request, at).unwrap();
        store.append(run, "tool.started", &tool, at).unwrap();
        for _ in 0..4 {
            store.append(run, "tool.stderr", &with("chunk", json!(chunk)), at).unwrap();
        }
        store.append(run, "tool.resolved", &with("output", json!({"assistantMessage":"Built"})), at).unwrap();
        store.append(run, "run.finished", &json!({"summary":"Built"}), at).unwrap();
    }
    store.drain_for_shutdown().unwrap();
    drop(store);

    let store = open(&root);
    let old = (head(&store, "run_old"), store.read_run("run_old").unwrap());
    let recent = store.read_run("run_recent").unwrap();
    let passed = store
        .compact_journal(CompactionOptions {
            now_ms: Some(chrono::DateTime::parse_from_rfc3339(NOW).unwrap().timestamp_millis()),
            force: true,
            free_bytes: Some(Arc::new(|_: &Path| Some(1u64 << 40))),
            ..CompactionOptions::default()
        })
        .unwrap();
    assert_eq!(passed.outcome, "committed", "{}", passed.reason);

    let after = store.read_run("run_old").unwrap();
    assert_ne!(after, old.1, "the archive pass left the old run's raw output in place");
    assert_eq!(after.len(), old.1.len());
    let name = head(&store, "run_old");
    assert_eq!(name.0, old.0 .0, "the count does not tell");
    assert_ne!(name.1, old.0 .1, "the epoch must tell");
    assert_eq!(store.read_run("run_recent").unwrap(), recent);

    // The expiry of archived details names itself the same way.
    let epoch = store.history_epoch();
    store.refresh_state_snapshot();
    assert_ne!(store.history_epoch(), epoch);
}

/// One process: a second opening of the same journal is the same object, or a
/// refusal; the writer under it cannot be taken either.
#[test]
fn one_process_has_one_store_object_per_journal() {
    let folder = owned_folder();
    let root = folder.path().join("journal");
    let store = open(&root);
    start(&store, "run_held", "w", NOW);
    assert!(Arc::ptr_eq(&store, &open(&root)));
    assert!(Arc::ptr_eq(&store, &RuntimeStore::open_for_desktop(config(&root, OWNER)).unwrap()));
    let refused = RuntimeStore::open(config(&root, "someone-else")).err().expect("a second owner was let in");
    assert_eq!(refused.code, "journal_owner_mismatch");
    let root = root.canonicalize().unwrap();
    let writer = codevalanche_agent_durable_writer::Journal::open(&root, NOW, "someone-else").err();
    assert_eq!(writer.as_deref(), Some("journal_lock_held"));
}

/// Another process (a second copy of the app, a tool) gets no store at all
/// while this one lives, and gets one as soon as it is gone.
#[test]
fn a_second_process_cannot_open_the_journal_while_this_one_holds_it() {
    const CHILD: &str = "CV_TEST_SECOND_STORE_ROOT";
    if let Some(root) = std::env::var_os(CHILD) {
        match RuntimeStore::open(config(&PathBuf::from(root), OWNER)) {
            Ok(store) => {
                start(&store, "run_of_the_second_process", "w", NOW);
                store.drain_for_shutdown().unwrap();
                eprintln!("second store: opened");
            }
            Err(AgentError { code, .. }) => eprintln!("second store: refused {code}"),
        }
        return;
    }
    let folder = owned_folder();
    let root = folder.path().join("journal");
    let second = || {
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "runtime::plan_stores::handoff_history::run_head_tests::a_second_process_cannot_open_the_journal_while_this_one_holds_it", "--nocapture"])
            .env(CHILD, &root)
            .output()
            .unwrap();
        let report = String::from_utf8_lossy(&result.stderr).into_owned();
        assert!(result.status.success(), "{report}");
        report
    };
    let store = open(&root);
    start(&store, "run_held", "w", NOW);
    let report = second();
    assert!(report.contains("second store: refused journal_lock_held"), "{report}");
    // The refusal cost the holder nothing.
    store.append("run_held", "run.checkpointed", &json!({}), NOW).unwrap();
    assert_eq!(store.head_sequence("run_held").unwrap(), 2);
    store.drain_for_shutdown().unwrap();
    drop(store);
    let report = second();
    assert!(report.contains("second store: opened"), "{report}");
    let store = open(&root);
    assert_eq!(store.read_run("run_of_the_second_process").unwrap().len(), 1);
    assert_eq!(store.read_run("run_held").unwrap().len(), 2);
}
