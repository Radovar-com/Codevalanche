use codevalanche_conversations::{
    conversations,
    messages::{self, AppendAuthority, Message},
    Context, ProjectsContext,
};
use codevalanche_projects::registry;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
fn owned() -> PathBuf {
    for key in ["CARGO_TARGET_DIR", "FN4_TEST_ROOT", "FN4_NODE_EXECUTABLE"] {
        assert!(
            std::env::var_os(key).is_some(),
            "{key} is required for FN4 tests"
        );
    }
    let base = PathBuf::from(std::env::var_os("FN4_TEST_ROOT").unwrap())
        .canonicalize()
        .expect("FN4_TEST_ROOT must already exist");
    let tools = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap()
        .join(".fn4-tools")
        .canonicalize()
        .unwrap();
    assert!(
        base.starts_with(tools),
        "FN4_TEST_ROOT must be inside this worktree's .fn4-tools"
    );
    base
}
fn context(root: &Path) -> Context {
    let ids = Arc::new(AtomicU64::new(1));
    Context::with_ids(
        ProjectsContext {
            storage_root: root.join("storage"),
            profile_dir: root.join("profile"),
            home_dir: root.join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T00:00:00.000Z".into(),
            authorization: None,
        },
        Arc::new(move || {
            format!(
                "00000000-0000-4000-8000-{:012}",
                ids.fetch_add(1, Ordering::Relaxed)
            )
        }),
    )
}
fn setup() -> (tempfile::TempDir, Context, String, String, PathBuf) {
    let tmp = tempfile::tempdir_in(owned()).unwrap();
    let ctx = context(tmp.path());
    let workspace = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"FN4 generated","templateId":"general_code_project"}),
    )
    .unwrap();
    let wid = workspace["workspace"]["id"].as_str().unwrap().to_string();
    let conv = conversations::create(&ctx, &wid, &json!({"title":"Generated test"})).unwrap();
    let cid = conv["id"].as_str().unwrap().to_string();
    let base = ctx
        .projects
        .metadata_root(&ctx.projects.manifest(&wid).unwrap())
        .unwrap();
    (tmp, ctx, wid, cid, base)
}
fn row(cid: &str, id: &str, body: &str) -> Message {
    serde_json::from_value(json!({"id":id,"conversationId":cid,"role":"user","title":"You","body":body,"createdAt":"2026-10-29T00:00:00.000Z"})).unwrap()
}
#[test]
fn send_projection_confirms_only_the_requested_persisted_answer() {
    let (_temp, ctx, wid, cid, root) = setup();
    let answer = |run: &str, body: &str| {
        let mut message = row(&cid, &format!("desktop-run-assistant:{run}"), body);
        message.role = "assistant".into();
        message.run_id = Some(run.into());
        message
    };
    let digest = |run: &str| messages::send_assistant_body_sha256(&ctx, &wid, &cid, run).unwrap();
    let first = "7764ba3b60bb704dbe8bf2b2b6d6793f45b9ad95869a756d4a8e7a082781edf2";
    let second = "957dd45f430e4b836d60642799ea4c68cf2c14f2fdc9364af51bf23ca80e6a57";
    assert_eq!(digest("a"), None);
    messages::append(
        &ctx,
        &wid,
        &cid,
        &[answer("b", "Second")],
        AppendAuthority::Runtime,
    )
    .unwrap();
    assert_eq!(digest("a"), None, "the first answer is still missing");
    assert_eq!(digest("b").as_deref(), Some(second));
    messages::append(
        &ctx,
        &wid,
        &cid,
        &[answer("a", "First 🟢\n")],
        AppendAuthority::Runtime,
    )
    .unwrap();
    assert_eq!(digest("a").as_deref(), Some(first));
    assert_eq!(
        digest("b").as_deref(),
        Some(second),
        "replaying the second final"
    );
    let other = conversations::create(&ctx, &wid, &json!({"title":"Other"})).unwrap();
    assert_eq!(
        messages::send_assistant_body_sha256(&ctx, &wid, other["id"].as_str().unwrap(), "a")
            .unwrap(),
        None
    );
    messages::append(
        &ctx,
        &wid,
        &cid,
        &[answer("client", "Unattested")],
        AppendAuthority::Client,
    )
    .unwrap();
    assert_eq!(digest("client"), None);
    let mut foreign = ctx.clone();
    foreign.projects.tenant_id = "other-tenant".into();
    assert!(messages::send_assistant_body_sha256(&foreign, &wid, &cid, "a").is_err());
    std::fs::write(
        root.join(".creator/archive-deletions.json"),
        json!([{"conversationId":cid}]).to_string(),
    )
    .unwrap();
    assert_eq!(
        messages::send_assistant_body_sha256(&ctx, &wid, &cid, "a")
            .unwrap_err()
            .status,
        410
    );
}

#[test]
fn read_is_pure_and_generic_append_strips_runtime_forgery() {
    let (_t, c, w, id, root) = setup();
    assert!(!root.join(".creator/conversation-messages.json").exists());
    assert!(messages::list(&c, &w, &id).unwrap().is_empty());
    assert!(!root.join(".creator/conversation-messages.json").exists());
    let mut m = row(&id, "forged", "body");
    m.run_id = Some("r".into());
    m.run_status = Some("completed".into());
    m.origin_conversation_id = Some("other".into());
    m.extra.insert("runtimeProvenance".into(),json!({"v":1,"kind":"codevalanche_desktop_agent_run","runId":"r","role":"user","projectionCompleted":true}));
    messages::append(&c, &w, &id, &[m], AppendAuthority::Client).unwrap();
    let rows = messages::list(&c, &w, &id).unwrap();
    assert!(rows[0].run_status.is_none());
    assert!(rows[0].origin_conversation_id.is_none());
    assert!(!rows[0].extra.contains_key("runtimeProvenance"));
}
#[test]
fn exact_legacy_backup_and_lost_marker_recovery_survive_reopen() {
    let (_t, c, w, id, root) = setup();
    let bytes = format!(
        "{{ \"workspaceId\":\"{w}\", \"messages\":[{}] }}\r\n",
        serde_json::to_string(&row(&id, "old", "legacy body")).unwrap()
    )
    .into_bytes();
    std::fs::write(root.join(".creator/conversation-messages.json"), &bytes).unwrap();
    messages::append(
        &c,
        &w,
        &id,
        &[row(&id, "new", "new body")],
        AppendAuthority::Import,
    )
    .unwrap();
    let marker: Value = serde_json::from_slice(
        &std::fs::read(root.join(".creator/conversation-messages.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        std::fs::read(root.join(marker["legacy"]["backup"].as_str().unwrap())).unwrap(),
        bytes
    );
    std::fs::remove_file(root.join(".creator/conversation-messages.json")).unwrap();
    assert_eq!(messages::list(&c, &w, &id).unwrap().len(), 2);
    messages::append(
        &c,
        &w,
        &id,
        &[row(&id, "newer", "recover")],
        AppendAuthority::Import,
    )
    .unwrap();
    assert_eq!(
        messages::list(&context(_t.path()), &w, &id).unwrap().len(),
        3
    );
}
#[test]
fn full_history_over_1000_and_corrupt_checkpoint_fallback() {
    let (_t, c, w, id, root) = setup();
    let rows = (0..1105)
        .map(|i| row(&id, &format!("m{i:04}"), &format!("body {i}")))
        .collect::<Vec<_>>();
    messages::append(&c, &w, &id, &rows, AppendAuthority::Import).unwrap();
    assert_eq!(messages::list(&c, &w, &id).unwrap().len(), 1105);
    let marker: Value = serde_json::from_slice(
        &std::fs::read(root.join(".creator/conversation-messages.json")).unwrap(),
    )
    .unwrap();
    let directory = root.join(format!(
        ".creator/conversation-messages-v2/{}/{}",
        marker["storeId"].as_str().unwrap(),
        messages::journal::key(&id)
    ));
    let head: Value =
        serde_json::from_slice(&std::fs::read(directory.join("HEAD.json")).unwrap()).unwrap();
    assert_eq!(head["checkpoint"]["revision"], 1);
    let checkpoint = directory.join(format!(
        "checkpoints/1-{}.json",
        head["batchId"].as_str().unwrap()
    ));
    std::fs::write(checkpoint, b"corrupt").unwrap();
    assert_eq!(messages::list(&c, &w, &id).unwrap().len(), 1105);
}
#[test]
fn typed_import_and_fork_preserve_lone_surrogates_on_disk() {
    let (_t, c, w, id, root) = setup();
    let mut m = row(&id, "utf16", "body");
    m.title = vec![0xd800].into();
    m.body = vec![65, 0xdfff, 66].into();
    m.origin_conversation_id = Some("source".into());
    messages::append(&c, &w, &id, &[m], AppendAuthority::Fork).unwrap();
    let reopened = messages::list(&context(_t.path()), &w, &id).unwrap();
    assert_eq!(reopened[0].body.units(), &[65, 0xdfff, 66]);
    assert_eq!(
        reopened[0].origin_conversation_id.as_deref(),
        Some("source")
    );
    let _ = root;
}
#[test]
fn concurrent_appends_and_turn_cas_are_durable() {
    let (_t, c, w, id, _root) = setup();
    let mut threads = Vec::new();
    for i in 0..8 {
        let c = c.clone();
        let w = w.clone();
        let id = id.clone();
        threads.push(std::thread::spawn(move || {
            messages::append(
                &c,
                &w,
                &id,
                &[row(&id, &format!("m{i}"), "parallel")],
                AppendAuthority::Import,
            )
            .unwrap()
        }));
    }
    for thread in threads {
        thread.join().unwrap();
    }
    assert_eq!(messages::list(&c, &w, &id).unwrap().len(), 8);
    let mut user = row(&id, "user-turn", "fence");
    user.run_id = Some("turn".into());
    assert_eq!(
        messages::begin_turn(&c, &w, &id, &user, true).unwrap()["state"],
        "started"
    );
    let mut assistant = row(&id, "assistant-turn", "terminal");
    assistant.role = "assistant".into();
    assistant.run_id = Some("turn".into());
    assistant.run_status = Some("completed".into());
    assert_eq!(
        messages::commit_turn(&c, &w, &id, &user, &assistant).unwrap()["state"],
        "committed"
    );
    assert_eq!(
        messages::commit_turn(&c, &w, &id, &user, &assistant).unwrap()["state"],
        "replayed"
    );
    assistant.body = "different".into();
    assert_eq!(
        messages::commit_turn(&c, &w, &id, &user, &assistant)
            .unwrap_err()
            .status,
        409
    );
}
#[test]
fn differential_actual_typescript_seed_matches_every_committed_json_byte() {
    let tmp = tempfile::tempdir_in(owned()).unwrap();
    let ctx = context(tmp.path());
    let root = tmp.path().join("native");
    std::fs::create_dir_all(&root).unwrap();
    let store_id = messages::journal::key("fn4-differential");
    let mut rows = (0..1105)
        .map(|i| row("c", &format!("m{i:04}"), &format!("body {}", i % 3)))
        .collect::<Vec<_>>();
    rows[5].title = vec![0xd800].into();
    rows[6].body = vec![98, 111, 100, 121, 0xdfff].into();
    let actions = (0..32)
        .map(|i| {
            let id = if i == 0 {
                "m0000".to_string()
            } else {
                format!("tail-{i:03}")
            };
            vec![row("c", &id, &format!("tail body {i}"))]
        })
        .collect::<Vec<_>>();
    let input = tmp.path().join("oracle-input.json");
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct OracleInput<'a> {
        root: PathBuf,
        store_id: &'a str,
        messages: &'a [Message],
        actions: &'a [Vec<Message>],
    }
    std::fs::write(
        &input,
        serde_json::to_vec(&OracleInput {
            root: tmp.path().join("oracle"),
            store_id: &store_id,
            messages: &rows,
            actions: &actions,
        })
        .unwrap(),
    )
    .unwrap();
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    let output = std::process::Command::new(std::env::var_os("FN4_NODE_EXECUTABLE").unwrap())
        .current_dir(&repo)
        .args([
            "--experimental-transform-types",
            "tests/chat/fn4-messages-oracle.mjs",
        ])
        .arg(&input)
        .env(
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR",
            tmp.path().join("oracle-profile"),
        )
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "TS oracle failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let oracle: Value = serde_json::from_slice(&output.stdout).unwrap();
    let expected = oracle["files"].as_object().unwrap();
    let batches = expected
        .iter()
        .filter(|(k, _)| k.contains("/commits/"))
        .map(|(_, v)| {
            let commit: Value = serde_json::from_str(v.as_str().unwrap()).unwrap();
            (
                commit["revision"].as_u64().unwrap(),
                commit["batchId"].as_str().unwrap().to_string(),
            )
        })
        .collect::<BTreeMap<_, _>>()
        .into_values()
        .collect::<Vec<_>>();
    let batch_cursor = Arc::new(AtomicU64::new(0));
    let ctx = Context::with_ids(
        ctx.projects,
        Arc::new(move || batches[batch_cursor.fetch_add(1, Ordering::Relaxed) as usize].clone()),
    );
    messages::journal::Store::new(&root, "w", "c", &store_id)
        .unwrap()
        .seed(&ctx, rows)
        .unwrap();
    for action in actions {
        messages::journal::Store::new(&root, "w", "c", &store_id)
            .unwrap()
            .append(&ctx, action)
            .unwrap();
    }
    let actual = tree(&root);
    assert_eq!(
        actual.len(),
        expected.len(),
        "committed JSON file count differs"
    );
    for (k, v) in actual {
        let wanted = expected
            .get(&k)
            .unwrap_or_else(|| panic!("missing expected file {k}"))
            .as_str()
            .unwrap();
        if v != wanted {
            let offset = v
                .bytes()
                .zip(wanted.bytes())
                .position(|(a, b)| a != b)
                .unwrap_or(v.len().min(wanted.len()));
            panic!(
                "disk byte mismatch: {k} at byte {offset}; native {:?}, TS {:?}",
                &v.as_bytes()[offset.saturating_sub(24)..v.len().min(offset + 80)],
                &wanted.as_bytes()[offset.saturating_sub(24)..wanted.len().min(offset + 80)]
            );
        }
    }
}
fn tree(root: &Path) -> BTreeMap<String, String> {
    fn walk(root: &Path, p: &Path, out: &mut BTreeMap<String, String>) {
        for e in std::fs::read_dir(p).unwrap() {
            let e = e.unwrap();
            let p = e.path();
            if p.is_dir() {
                walk(root, &p, out)
            } else if p.extension().and_then(|s| s.to_str()) == Some("json") {
                out.insert(
                    p.strip_prefix(root)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/"),
                    std::fs::read_to_string(p).unwrap(),
                );
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, root, &mut out);
    out
}

#[test]
fn owner_terminal_row_does_not_move_or_republish_for_a_stale_copy() {
    let tmp = tempfile::tempdir_in(owned()).unwrap();
    let ctx = context(tmp.path());
    let root = tmp.path().join("native");
    std::fs::create_dir_all(&root).unwrap();
    let store_id = messages::journal::key("owner");
    let store = messages::journal::Store::new(&root, "w", "c", &store_id).unwrap();
    let mut owner = row("c", "desktop-run-assistant:r", "final");
    owner.role = "assistant".into();
    owner.run_id = Some("r".into());
    owner.run_status = Some("completed".into());
    owner.extra.insert("runtimeProvenance".into(),json!({"v":1,"kind":"codevalanche_desktop_agent_run","runId":"r","role":"assistant","projectionCompleted":true}));
    store
        .seed(&ctx, vec![owner.clone(), row("c", "later", "later")])
        .unwrap();
    let before = std::fs::read(root.join(&store.directory).join("HEAD.json")).unwrap();
    let mut stale = owner.clone();
    stale.body = "interrupted stale".into();
    stale.extra.clear();
    store.append(&ctx, vec![stale]).unwrap();
    assert_eq!(
        std::fs::read(root.join(&store.directory).join("HEAD.json")).unwrap(),
        before
    );
    assert_eq!(store.read_all().unwrap()[0].message, owner);
}

#[test]
fn fresh_process_reopens_committed_head_only_after_tentative_publication() {
    if let Some(input) = std::env::var_os("FN4_REOPEN_INPUT") {
        let input = PathBuf::from(input);
        assert!(input.starts_with(owned()));
        let v: Value = serde_json::from_slice(&std::fs::read(input).unwrap()).unwrap();
        let root = PathBuf::from(v["root"].as_str().unwrap());
        assert!(root.starts_with(owned()));
        let store =
            messages::journal::Store::new(&root, "w", "c", v["storeId"].as_str().unwrap()).unwrap();
        let rows = store.read_all().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].message.body, v["expected"].as_str().unwrap());
        return;
    }
    let tmp = tempfile::tempdir_in(owned()).unwrap();
    let ctx = context(tmp.path());
    let root = tmp.path().join("native");
    std::fs::create_dir_all(&root).unwrap();
    let store_id = messages::journal::key("crash-reopen");
    let store = messages::journal::Store::new(&root, "w", "c", &store_id).unwrap();
    store.seed(&ctx, vec![row("c", "m", "committed")]).unwrap();
    let original = store.read_all().unwrap().remove(0);
    let directory = root.join(&store.directory);
    let orphan = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    let pointer = json!({"revision":2,"batchId":orphan,"page":0,"offset":0});
    let mut discarded = row("c", "m", "unpublished");
    discarded.run_id = None;
    std::fs::write(directory.join(format!("pages/2-{orphan}-0.json")),serde_json::to_vec_pretty(&json!({"format":"codevalanche.conversation-messages.page","v":2,"workspaceId":"w","conversationId":"c","revision":2,"batchId":orphan,"page":0,"operations":[{"kind":"put","message":discarded,"at":null,"previousPending":null}]})).unwrap()).unwrap();
    std::fs::write(directory.join("commits/2.json"),serde_json::to_vec_pretty(&json!({"format":"codevalanche.conversation-messages.commit","v":2,"workspaceId":"w","conversationId":"c","revision":2,"batchId":orphan,"previousBatchId":original.order.batch_id,"pageCount":1,"operationCount":1})).unwrap()).unwrap();
    let key_hash = messages::journal::hash("id\0m");
    let index = directory.join(format!("index/i-{}.json", &key_hash[..40]));
    std::fs::write(index,serde_json::to_vec_pretty(&json!({"format":"codevalanche.conversation-messages.index","v":2,"workspaceId":"w","conversationId":"c","domain":"id","key":"m","written":{"revision":2,"batchId":orphan},"current":pointer,"previous":original.order})).unwrap()).unwrap();
    let probe = tmp.path().join("reopen.json");
    let reopen = |expected: &str| {
        std::fs::write(
            &probe,
            serde_json::to_vec(&json!({"root":root,"storeId":store_id,"expected":expected}))
                .unwrap(),
        )
        .unwrap();
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "fresh_process_reopens_committed_head_only_after_tentative_publication",
                "--nocapture",
            ])
            .env("FN4_REOPEN_INPUT", &probe)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "fresh process failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    reopen("committed");
    store.append(&ctx, vec![row("c", "m", "resumed")]).unwrap();
    reopen("resumed");
    assert_ne!(
        store.head().unwrap().unwrap().batch_id.as_deref(),
        Some(orphan)
    );
}

#[test]
fn terminal_receipt_requires_an_owner_and_survives_repeated_terminal_writes() {
    struct Owner;
    impl messages::RuntimeMessageEvidence for Owner {
        fn run_status(
            &self,
            _: &str,
            _: &str,
        ) -> codevalanche_conversations::Result<Option<String>> {
            Ok(Some("completed".into()))
        }
        fn terminal_settlement(
            &self,
            _: &str,
            _: &str,
            _: &str,
        ) -> codevalanche_conversations::Result<Option<messages::NativeSettlement>> {
            Ok(None)
        }
    }
    let (_t, c, w, id, _root) = setup();
    let e = messages::TerminalEvidence::verify(&c, &w, &id, "r", &Owner).unwrap();
    let mut answer = row(&id, "desktop-run-assistant:r", "final owner words");
    answer.role = "assistant".into();
    answer.run_id = Some("r".into());
    messages::commit_runtime_terminal(&c, &[answer.clone()], &e).unwrap();
    let before = messages::version(&c, &w, &id).unwrap();
    answer.body = "stale interrupted words".into();
    assert!(messages::commit_runtime_terminal(&c, &[answer], &e)
        .unwrap()
        .is_empty());
    assert_eq!(messages::version(&c, &w, &id).unwrap(), before);
    let rows = messages::list(&c, &w, &id).unwrap();
    assert_eq!(rows[0].body, "final owner words");
    assert_eq!(
        rows[0].extra["runtimeProvenance"]["projectionCompleted"],
        true
    );
    assert!(messages::projection_evidence(&c, &e).is_err());
    let mut client = row(&id, "client-display", "client answer");
    client.role = "assistant".into();
    client.run_id = Some("display-run".into());
    client.run_status = Some("failed".into());
    messages::append_client(&c, &w, &id, &[client], &Owner).unwrap();
    let display = messages::list(&c, &w, &id)
        .unwrap()
        .into_iter()
        .find(|m| m.id == "client-display")
        .unwrap();
    assert_eq!(display.run_status.as_deref(), Some("completed"));
    assert!(!display.extra.contains_key("runtimeProvenance"));
}

// Ș6 (28 Nov 2026), data row of the engineering board: a crash may stop a publication after any
// of its write groups (pages, commit, indexes, checkpoint) and before HEAD. Every one of those
// states, over enough revisions to cross a checkpoint, must reopen as the last committed
// conversation, word for word, and take the next message as if nothing had happened.
type Snapshot = BTreeMap<PathBuf, Vec<u8>>;
fn snapshot(dir: &Path) -> Snapshot {
    fn walk(base: &Path, dir: &Path, out: &mut Snapshot) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(base, &path, out);
            } else {
                out.insert(path.strip_prefix(base).unwrap().into(), std::fs::read(&path).unwrap());
            }
        }
    }
    let mut out = Snapshot::new();
    walk(dir, dir, &mut out);
    out
}
fn install(dir: &Path, state: &Snapshot) {
    for old in snapshot(dir).keys() {
        if !state.contains_key(old) {
            std::fs::remove_file(dir.join(old)).unwrap();
        }
    }
    for (path, bytes) in state {
        std::fs::create_dir_all(dir.join(path).parent().unwrap()).unwrap();
        std::fs::write(dir.join(path), bytes).unwrap();
    }
}
fn write_group(path: &Path) -> usize {
    let top = path.components().next().unwrap().as_os_str().to_string_lossy().into_owned();
    match top.as_str() {
        "pages" => 0,
        "commits" => 1,
        "index" => 2,
        "HEAD.json" => 4,
        _ => 3,
    }
}
#[test]
fn s6_a_crash_before_head_reopens_the_last_committed_conversation_at_every_write_step() {
    let tmp = tempfile::tempdir_in(owned()).unwrap();
    let ctx = context(tmp.path());
    let root = tmp.path().join("native");
    std::fs::create_dir_all(&root).unwrap();
    let store_id = messages::journal::key("s6-crash-steps");
    let store = messages::journal::Store::new(&root, "w", "c", &store_id).unwrap();
    let directory = root.join(&store.directory);
    let words = |s: &messages::journal::Store| -> Vec<Message> {
        s.read_all().unwrap().into_iter().map(|r| r.message).collect()
    };
    // Crash steps on the first revisions and around the first checkpoint (due at 32); plain
    // appends in between keep the run short on a slow disk.
    let crashed_at = [0, 1, 2, 30, 31, 32, 33];
    let mut crashes = 0;
    let mut crossed_checkpoint = false;
    for i in 0..34 {
        let committed = if i == 0 { Vec::new() } else { words(&store) };
        let before = if i == 0 { Snapshot::new() } else { snapshot(&directory) };
        store.append(&ctx, vec![row("c", &format!("m{i}"), &format!("word {i}"))]).unwrap();
        let after = snapshot(&directory);
        let changed = after
            .iter()
            .filter(|(p, b)| before.get(*p) != Some(*b))
            .map(|(p, _)| write_group(p))
            .collect::<std::collections::BTreeSet<_>>();
        assert!(changed.contains(&4), "revision {i} must move HEAD");
        if !crashed_at.contains(&i) {
            continue;
        }
        crossed_checkpoint |= changed.contains(&3);
        for kept in 0..4 {
            let mut crashed = before.clone();
            for (path, bytes) in &after {
                if write_group(path) <= kept && before.get(path) != Some(bytes) {
                    crashed.insert(path.clone(), bytes.clone());
                }
            }
            install(&directory, &crashed);
            let reopened = messages::journal::Store::new(&root, "w", "c", &store_id).unwrap();
            assert_eq!(words(&reopened), committed, "revision {i}, crash after write group {kept}");
            let mut next = committed.clone();
            // The person sends the lost message again: it lands once, and nothing else moves.
            next.push(row("c", &format!("m{i}"), &format!("word {i}")));
            reopened.append(&ctx, vec![next.last().unwrap().clone()]).unwrap();
            assert_eq!(words(&reopened), next, "revision {i}, the same message again after crash group {kept}");
            assert_eq!(words(&messages::journal::Store::new(&root, "w", "c", &store_id).unwrap()), next);
            crashes += 1;
            install(&directory, &after);
        }
    }
    assert_eq!(crashes, 28);
    assert!(crossed_checkpoint, "one crashed revision also wrote a checkpoint");
}

#[test]
fn s6_a_damaged_head_is_refused_and_never_overwritten_by_the_next_message() {
    let tmp = tempfile::tempdir_in(owned()).unwrap();
    let ctx = context(tmp.path());
    let root = tmp.path().join("native");
    std::fs::create_dir_all(&root).unwrap();
    let store_id = messages::journal::key("s6-damaged-head");
    let store = messages::journal::Store::new(&root, "w", "c", &store_id).unwrap();
    store.append(&ctx, vec![row("c", "m", "kept words")]).unwrap();
    let directory = root.join(&store.directory);
    let good = std::fs::read(directory.join("HEAD.json")).unwrap();
    for damaged in [Vec::new(), b"   \n".to_vec(), good[..good.len() / 2].to_vec()] {
        std::fs::write(directory.join("HEAD.json"), &damaged).unwrap();
        let files = snapshot(&directory);
        assert!(store.read_all().is_err(), "a damaged HEAD must not read as an empty conversation");
        assert!(store.append(&ctx, vec![row("c", "n", "new")]).is_err());
        assert_eq!(snapshot(&directory), files, "nothing is written over the damaged journal");
        std::fs::write(directory.join("HEAD.json"), &good).unwrap();
        assert_eq!(store.read_all().unwrap()[0].message.body, "kept words");
    }
}

#[test]
fn import_refuses_a_mirror_claimed_after_the_read_without_writing() {
    use codevalanche_conversation_import::sink::{ImportAppend, ImportMessage};

    fn files(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        fn visit(root: &Path, directory: &Path, files: &mut BTreeMap<PathBuf, Vec<u8>>) {
            for entry in std::fs::read_dir(directory).unwrap() {
                let entry = entry.unwrap();
                let path = entry.path();
                if entry.file_type().unwrap().is_dir() {
                    visit(root, &path, files);
                } else {
                    files.insert(path.strip_prefix(root).unwrap().to_owned(), std::fs::read(path).unwrap());
                }
            }
        }
        let mut result = BTreeMap::new();
        visit(root, root, &mut result);
        result
    }

    fn import(cid: &str, id: &str) -> ImportMessage {
        ImportMessage {
            id: id.into(),
            conversation_id: cid.into(),
            role: "user".into(),
            title: "Imported message".into(),
            body: "Synthetic import".into(),
            created_at: "2026-10-29T00:00:00.000Z".into(),
            model_id: Default::default(),
        }
    }

    let (_temp, ctx, wid, cid, root) = setup();
    assert!(matches!(
        messages::append_import(&ctx, &wid, &cid, &[import(&cid, "imported-first")]).unwrap(),
        ImportAppend::Appended
    ));
    let before_interleaving = messages::list(&ctx, &wid, &cid).unwrap();
    assert_eq!(before_interleaving[0].id, "imported-first");
    let mut local = row(&cid, "local-message", "Entered locally between read and append.");
    local.run_id = Some("native-turn".into());
    messages::append(&ctx, &wid, &cid, &[local], AppendAuthority::Client).unwrap();
    let metadata = root.join(".creator");
    let claimed = files(&metadata);
    let late = import(&cid, "imported-late");
    assert!(matches!(
        messages::append_import(&ctx, &wid, &cid, std::slice::from_ref(&late)).unwrap(),
        ImportAppend::MirrorClaimed
    ));
    assert_eq!(files(&metadata), claimed, "HEAD, transcript, search and touch must stay unchanged");
    let removed = messages::remove_runs(&ctx, &wid, &cid, &["native-turn".into()]).unwrap();
    assert_eq!(removed[0].id, "local-message");
    assert!(matches!(
        messages::append_import(&ctx, &wid, &cid, &[late]).unwrap(),
        ImportAppend::Appended
    ), "a committed removal does not claim the mirror");

    let (_temp, ctx, wid, cid, root) = setup();
    let metadata = root.join(".creator");
    let ledger = metadata.join("conversation-messages.json");
    std::fs::write(&ledger, json!({
        "workspaceId": &wid, "messages": [row(&cid, "legacy-local", "Existing local history.")],
    }).to_string()).unwrap();
    let legacy = files(&metadata);
    assert!(matches!(
        messages::append_import(&ctx, &wid, &cid, &[import(&cid, "imported-legacy-late")]).unwrap(),
        ImportAppend::MirrorClaimed
    ));
    assert_eq!(files(&metadata), legacy, "the legacy file must not be migrated or indexed on refusal");
}
