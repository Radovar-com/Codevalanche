use super::*;
use codevalanche_fs_journal::turn::TurnStore;
use std::{
    fs,
    path::{Path, PathBuf},
    time::Instant,
};

fn seed(c: &ProjectsContext, m: &Value, files: usize) -> PathBuf {
    let root = c.root(m).unwrap();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    store.begin("selected", 1).unwrap();
    for index in 0..files {
        fs::write(root.join(format!("project-file-{index:05}.txt")), b"test").unwrap();
    }
    store.finish("selected", 2).unwrap();
    fs::read_dir(c.profile_dir.join("agent-turns"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path()
        .join("turns")
}

fn observe(
    runtime: &workspace::WorkspaceRuntime,
    c: &ProjectsContext,
    m: &Value,
    id: &str,
    summary: bool,
) -> (u16, Value) {
    let mut req = request(m, "GET", "agent-turns", Value::Null);
    req.query.insert("runId".into(), id.into());
    if summary {
        req.query.insert("view".into(), "summary".into());
    }
    let response = runtime.dispatch(c, req);
    (response.status, response.body)
}

#[test]
fn overlap_is_reported_for_both_writers_but_not_for_a_quiet_or_unknown_turn() {
    let (_t, c, m) = fixture();
    let app = runtime(Arc::new(Owners::default()));
    let root = c.root(&m).unwrap();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    store.begin("holder", 1).unwrap();
    assert!(store.share_active(2).unwrap());
    fs::write(root.join("shared.txt"), b"both").unwrap();
    for state in ["active", "complete"] {
        if state == "complete" {
            store.finish("holder", 3).unwrap();
        }
        let (status, owner) = observe(&app, &c, &m, "holder", true);
        assert_eq!(status, 200);
        assert_eq!(owner["summary"]["status"], state);
        assert_eq!(owner["undoBlockedByOverlap"], true);
        let (status, second) = observe(&app, &c, &m, "late-overlap", true);
        assert_eq!(status, 200);
        assert!(second["summary"].is_null());
        assert_eq!(second["undoBlockedByOverlap"], true);
    }
    store.begin("quiet", 4).unwrap();
    store.finish("quiet", 5).unwrap();
    for id in ["quiet", "absent"] {
        let (status, body) = observe(&app, &c, &m, id, true);
        assert_eq!(status, 200);
        assert!(body.get("undoBlockedByOverlap").is_none());
    }
    assert!(observe(&app, &c, &m, "holder", false).1.get("undoBlockedByOverlap").is_none());
    assert_eq!(fs::read(root.join("shared.txt")).unwrap(), b"both");
    // A recovered zone snapshot wins even when there is a stale skip hint.
    store.begin_scoped("late-overlap", 6, std::process::id(), &["shared.txt".into()]).unwrap();
    assert!(!store.share_active(7).unwrap());
    fs::write(root.join("shared.txt"), b"new").unwrap();
    store.finish("late-overlap", 8).unwrap();
    let (status, zone) = observe(&app, &c, &m, "late-overlap", true);
    assert_eq!(status, 200);
    assert_eq!(zone["summary"]["counts"]["modified"], 1);
    assert!(zone.get("undoBlockedByOverlap").is_none());
}

#[test]
fn restart_keeps_both_overlap_notices_without_giving_the_second_writer_a_turn() {
    use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
    use codevalanche_conversations::{conversations, Context};
    let (t, c, m) = fixture();
    let chats = Context::new(c.clone());
    let wid = m["id"].as_str().unwrap();
    let cid = conversations::create(&chats, wid, &json!({})).unwrap()["id"].as_str().unwrap().to_owned();
    let config = JournalConfig {
        root_dir: t.path().join("journal"), owner_id: "fixture".into(),
        external_key: None, created_at: c.now.clone(),
    };
    let root = c.root(&m).unwrap();
    {
        let store = TurnStore::open(&root, &c.profile_dir).unwrap();
        store.begin("holder", 1).unwrap();
        assert!(store.share_active(2).unwrap());
        fs::write(root.join("shared.txt"), b"A+B").unwrap();
        store.finish("holder", 3).unwrap();
        store.begin("third", 4).unwrap();
        fs::write(root.join("third.txt"), b"C").unwrap();
        store.finish("third", 5).unwrap();
        let journal = RuntimeStore::open(config.clone()).unwrap();
        for id in ["second", "old", "untrusted", "command", "late", "none", "pending", "waiting"] {
            let payload = json!({
                "actor":{"id":c.owner_id,"kind":"local_user"},
                "workspace":{"id":wid,"conversationId":cid}, "permissionSnapshot":[],
                "nativeRunBinding":{"tenantId":c.tenant_id,"userId":c.owner_id,
                    "workspaceId":wid,"conversationId":cid,"runId":id},
                "undoBlockedByOverlap":true
            });
            journal.append(id, "run.started", &payload, &c.now).unwrap();
            let end = match id {
                "second" => json!({"undoBlockedByOverlap":true}),
                "untrusted" => json!({"undoBlockedByOverlap":"true","commandsWithoutUndo":"true","undoCopyLate":"true"}),
                "command" => json!({"commandsWithoutUndo":true}),
                "late" => json!({"undoCopyLate":true}),
                "none" => json!({"undoCopyNone":true}),
                "pending" => json!({"undoCopyPending":true}),
                "waiting" => json!({"undoCopyWaiting":true}),
                _ => json!({}),
            };
            journal.append(id, "run.finished", &end, &c.now).unwrap();
        }
        journal.drain_for_shutdown().unwrap();
    }
    let journal = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    let app = runtime(Arc::new(Owners { reopened: Some(journal.clone()), ..Default::default() }));
    assert_eq!(journal.runtime_truth().unwrap()["verification"]["state"], "pending");
    let provisional_status = observe(&app, &c, &m, "second", true).0;
    assert_eq!(observe(&app, &c, &m, "old", true).0, 200);
    let (sent, verified) = std::sync::mpsc::channel();
    journal.on_background_verification_settled(move |ok| sent.send(ok).unwrap());
    journal.start_background_verification().unwrap();
    assert!(verified.recv_timeout(std::time::Duration::from_secs(10)).unwrap());
    for id in ["holder", "second", "third", "old", "untrusted", "command", "late", "none", "pending", "waiting"] {
        let (status, body) = observe(&app, &c, &m, id, true);
        assert_eq!(status, 200);
        assert_eq!(body.get("undoBlockedByOverlap"), matches!(id, "holder" | "second").then_some(&Value::Bool(true)), "{id}");
        assert_eq!(body.get("commandsWithoutUndo"), (id == "command").then_some(&Value::Bool(true)), "{id}");
        let reason = match id { "late" => json!("copy_late"), "none" => json!("copy_none"),
            "pending" => json!("copy_pending"), "waiting" => json!("copy_waiting"), _ => Value::Null };
        assert_eq!(body["undoUnavailable"], reason, "{id}");
        assert_eq!(body["summary"].is_null(), !matches!(id, "holder" | "third"));
        if id == "third" { assert_eq!(body["summary"]["counts"]["created"], 1); }
    }
    assert_eq!(provisional_status, 503);
    let change = |id: &str, action: &str| {
        app.dispatch(&c, request(&m, "POST", "agent-turns", json!({"runId":id,"action":action}))).status
    };
    assert_eq!(change("holder", "undo"), 503);
    assert_eq!(change("second", "undo"), 503);
    assert_eq!(change("third", "undo"), 200);
    assert!(!root.join("third.txt").exists());
    assert_eq!(fs::read(root.join("shared.txt")).unwrap(), b"A+B");
    assert_eq!(change("third", "redo"), 200);

    drop(app);
    drop(journal);
    let journal = RuntimeStore::open(config).unwrap();
    assert!(workspace::turns::overlap_conversation(&journal, &c, &json!({"id":"other"}), "second", false).unwrap().is_none());
    let mut other = c.clone();
    other.tenant_id = "other".into();
    assert!(workspace::turns::overlap_conversation(&journal, &other, &m, "second", false).unwrap().is_none());
    let app = runtime(Arc::new(Owners { reopened: Some(journal), ..Default::default() }));
    assert_eq!(observe(&app, &c, &m, "second", true).1["undoBlockedByOverlap"], true);
    conversations::delete(&chats, wid, &cid).unwrap();
    assert!(observe(&app, &c, &m, "second", true).1.get("undoBlockedByOverlap").is_none());
    assert_eq!(fs::read(root.join("shared.txt")).unwrap(), b"A+B");
    assert_eq!(fs::read(root.join("third.txt")).unwrap(), b"C");
}

#[test]
fn an_overlap_reason_only_belongs_to_the_admitted_project_and_user() {
    use codevalanche_agent_runtime::{workspace::turns::overlap_conversation, JournalConfig, RuntimeStore};
    let (t, mut c, m) = fixture();
    let journal = RuntimeStore::open(JournalConfig {
        root_dir: t.path().join("journal"),
        owner_id: "fixture".into(),
        external_key: None,
        created_at: c.now.clone(),
    }).unwrap();
    let id = "run-second";
    let payload = json!({
        "actor":{"id":c.owner_id,"kind":"local_user"},
        "workspace":{"id":m["id"], "conversationId":"chat"},
        "permissionSnapshot":[],
        "nativeRunBinding":{
            "tenantId":c.tenant_id, "userId":c.owner_id, "workspaceId":m["id"], "runId":id, "conversationId":"chat"
        }
    });
    journal.append(id, "run.started", &payload, &c.now).unwrap();
    let reason = |ctx: &ProjectsContext, manifest: &Value, run: &str| {
        overlap_conversation(&journal, ctx, manifest, run, true).unwrap()
    };
    // The note waits for work: a turn that is only speaking changed nothing.
    assert!(reason(&c, &m, id).is_none());
    let call = json!({"toolCallId":"external_1","capabilityId":"external_agent.run","providerId":"external-agent"});
    let mut requested = call.clone();
    requested["input"] = json!({"prompt":"Hello"});
    requested["cancelPolicy"] = json!("boundary_only");
    journal.append(id, "tool.requested", &requested, &c.now).unwrap();
    journal.append(id, "tool.started", &call, &c.now).unwrap();
    let frame = |block: Value| json!({"toolCallId":"external_1","capabilityId":"external_agent.run","providerId":"external-agent","kind":"stream_json","content":json!({"type":"assistant","message":{"content":[block]}}).to_string()});
    journal.append(id, "evidence.added", &frame(json!({"type":"text","text":"Hello"})), &c.now).unwrap();
    assert!(reason(&c, &m, id).is_none());
    journal.append(id, "evidence.added", &frame(json!({"type":"tool_use","name":"Write"})), &c.now).unwrap();
    assert_eq!(reason(&c, &m, id).as_deref(), Some("chat"));
    assert!(reason(&c, &m, "unknown").is_none());
    assert!(reason(&c, &json!({"id":"other"}), id).is_none());
    let owner = std::mem::replace(&mut c.owner_id, "other".into());
    assert!(reason(&c, &m, id).is_none());
    // Its end decides, even while the live owner still remembers the overlap.
    c.owner_id = owner;
    let mut failed = call.clone();
    failed["error"] = json!({"code":"fixture","message":"fixture"});
    journal.append(id, "tool.failed", &failed, &c.now).unwrap();
    journal.append(id, "run.failed", &json!({"reason":"fixture"}), &c.now).unwrap();
    assert!(reason(&c, &m, id).is_none());
}

#[test]
fn an_unrelated_damaged_turn_cannot_hide_a_good_turn() {
    let (_t, c, m) = fixture();
    let folder = seed(&c, &m, 1);
    fs::write(folder.join("unrelated.json"), b"broken").unwrap();
    let app = runtime(Arc::new(Owners::default()));
    let (status, response) = observe(&app, &c, &m, "selected", false);
    assert_eq!(status, 200);
    assert_eq!(response["turn"]["changes"][0]["kind"], "created");
    assert_eq!(observe(&app, &c, &m, "unrelated", true).0, 503);
    assert_eq!(observe(&app, &c, &m, "absent", true).1["turn"], Value::Null);
    let unchanged = fs::read(folder.join("unrelated.json")).unwrap();
    assert_eq!(unchanged, b"broken");
}

fn fill_history(folder: &Path, count: usize) {
    let mut record: Value =
        serde_json::from_slice(&fs::read(folder.join("selected.json")).unwrap()).unwrap();
    for i in 1..count {
        let id = format!("other-{i}");
        record["record"]["id"] = json!(id);
        fs::write(
            folder.join(format!("{id}.json")),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
    }
}

#[test]
fn large_history_costs_one_summary_without_file_names() {
    let (_t, c, m) = fixture();
    let files = if std::env::var_os("CV_LARGE_TURNS").is_some() {
        500
    } else {
        24
    };
    let folder = seed(&c, &m, files);
    let app = runtime(Arc::new(Owners::default()));
    let mut last = Value::Null;
    for count in [1, 40] {
        if count > 1 {
            fill_history(&folder, count);
        }
        let mut times = Vec::new();
        for _ in 0..7 {
            let at = Instant::now();
            let (status, body) = observe(&app, &c, &m, "selected", true);
            times.push(at.elapsed().as_micros());
            assert_eq!(status, 200);
            last = body;
        }
        times.sort();
        eprintln!("turn-probe history={count} files={files} median_us={} samples={times:?} response_bytes={}", times[3], last.to_string().len());
    }
    assert_eq!(
        last["summary"]["counts"],
        json!({"created":files,"deleted":0,"modified":0,"renamed":0})
    );
    assert_eq!(last["summary"]["status"], "complete");
    assert_eq!(last["needsRestore"], false);
    assert!(last.to_string().len() <= 384);
    assert!(!last.to_string().contains("project-file"));
    let (_, full) = observe(&app, &c, &m, "selected", false);
    assert_eq!(full["turn"]["changes"].as_array().unwrap().len(), files);
}

#[test]
fn turn_identity_keeps_legacy_names_and_rejects_missing_or_oversized_run_ids() {
    let old = regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$").unwrap();
    let mut cases = vec![
        String::new(), "a".repeat(64), "a".repeat(65), "turn_1.2-a".into(),
        "../run".into(), "încercare".into(), "a\\b".into(), "a\n".into(),
    ];
    for ch in 0u8..=127 {
        cases.push(format!("{}a", char::from(ch)));
        cases.push(format!("a{}", char::from(ch)));
    }
    for case in cases {
        use sha2::{Digest, Sha256};
        let expected = if old.is_match(&case) {
            case.clone()
        } else {
            format!("{:x}", Sha256::digest(case.as_bytes()))
        };
        assert_eq!(workspace::turns::turn_id(&case), expected);
    }
    let (_t, c, m) = fixture();
    let app = runtime(Arc::new(Owners::default()));
    // The pinned schema measures Unicode code points, not UTF-16 code units.
    for count in [101, 200] {
        assert_eq!(observe(&app, &c, &m, &"🙂".repeat(count), true).0, 200);
    }
    for id in ["".to_owned(), "x".repeat(201), "🙂".repeat(201)] {
        assert_eq!(observe(&app, &c, &m, &id, true).0, 400);
    }
    let missing = request(&m, "POST", "agent-turns", json!({"action":"undo"}));
    assert_eq!(app.dispatch(&c, missing).status, 400);
}

#[test]
fn journal_time_uses_the_same_instant_and_error_as_the_project_clock() {
    let (_t, mut c, _m) = fixture();
    for stamp in ["2026-12-12T19:41:58.999999+02:00", "1969-12-31T23:59:59.899999Z"] {
        c.now = stamp.into();
        let old = chrono::DateTime::parse_from_rfc3339(&c.timestamp().unwrap()).unwrap();
        assert_eq!(c.timestamp_millis().unwrap(), old.timestamp_millis());
    }
    c.now = "not-a-timestamp".into();
    let failure = c.timestamp_millis().unwrap_err();
    assert_eq!(failure.status, 500);
    assert_eq!(failure.code, "timestamp_invalid");
}

#[test]
fn the_turn_that_holds_the_folder_has_no_overlap_note_when_it_only_spoke() {
    use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
    let (t, c, m) = fixture();
    let journal = RuntimeStore::open(JournalConfig {
        root_dir: t.path().join("journal"),
        owner_id: "fixture".into(),
        external_key: None,
        created_at: c.now.clone(),
    }).unwrap();
    let app = runtime(Arc::new(Owners { reopened: Some(journal.clone()), ..Default::default() }));
    let store = TurnStore::open(&c.root(&m).unwrap(), &c.profile_dir).unwrap();
    let note = |id: &str| {
        let (status, body) = observe(&app, &c, &m, id, true);
        assert_eq!(status, 200);
        body.get("undoBlockedByOverlap") == Some(&Value::Bool(true))
    };
    for (now, (id, workspace, frame, worked)) in [
        ("spoke", m["id"].clone(), json!({"type":"text","text":"Hello"}), false),
        ("worked", m["id"].clone(), json!({"type":"tool_use","name":"Bash"}), true),
        ("elsewhere", json!("other"), json!({"type":"text","text":"Hello"}), true),
    ].into_iter().enumerate() {
        let start = json!({"actor":{"id":c.owner_id,"kind":"local_user"},
            "workspace":{"id":workspace,"conversationId":"chat"}, "permissionSnapshot":[]});
        journal.append(id, "run.started", &start, &c.now).unwrap();
        let request = json!({"toolCallId":format!("call-{id}"),"capabilityId":"external_agent.run",
            "providerId":"external-agent","input":{"prompt":"Hi"},"cancelPolicy":"boundary_only"});
        journal.append(id, "tool.requested", &request, &c.now).unwrap();
        let answer = json!({"type":"assistant","parent_tool_use_id":null,"message":{"content":[frame]}});
        journal.append(id, "evidence.added", &json!({"toolCallId":format!("call-{id}"),"capabilityId":"external_agent.run","providerId":"external-agent","kind":"stream_json","content":answer.to_string()}), &c.now).unwrap();
        let now = now as i64 * 10;
        store.begin(id, now + 1).unwrap();
        assert!(store.share_active(now + 2).unwrap());
        assert_eq!(note(id), worked, "{id} while it runs");
        store.finish(id, now + 3).unwrap();
        let tool = json!({"toolCallId":format!("call-{id}"),"capabilityId":"external_agent.run","providerId":"external-agent"});
        journal.append(id, "tool.failed", &tool, &c.now).unwrap();
        journal.append(id, "run.finished", &json!({}), &c.now).unwrap();
        assert_eq!(note(id), worked, "{id} once it ended");
    }
}

#[cfg(unix)]
#[test]
fn unix_names_outside_the_undo_alphabet_do_not_hide_the_other_changes() {
    let (_t, c, m) = fixture();
    let app = runtime(Arc::new(Owners::default()));
    let root = c.root(&m).unwrap();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    for (id, name) in [("question", "note?.txt"), ("colon", "draft:today.txt")] {
        store.begin(id, 1).unwrap();
        fs::write(root.join(name), b"odd").unwrap();
        fs::write(root.join(id), b"normal").unwrap();
        let record = store.finish(id, 2).unwrap();
        assert_eq!(record.changes.len(), 2);
        let (status, body) = observe(&app, &c, &m, id, true);
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["summary"]["counts"]["created"], 2);
        assert_eq!(body["summary"]["status"], "unavailable");
        assert_eq!(body["summary"]["canSelect"], false);
        assert!(!body.to_string().contains(name));
        assert!(store.undo(id, 3).is_err());
        assert_eq!(fs::read(root.join(id)).unwrap(), b"normal");
        assert_eq!(fs::read(root.join(name)).unwrap(), b"odd");
    }
}

#[test]
fn summary_rejects_malformed_paths_even_when_their_names_include_punctuation() {
    let (_t, c, m) = fixture();
    let app = runtime(Arc::new(Owners::default()));
    let file = seed(&c, &m, 1).join("selected.json");
    let mut snapshot: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let mut read_rename = |from: &str| {
        snapshot["record"]["changes"] = json!([{"path":"new.txt","kind":"renamed","fromPath":from}]);
        fs::write(&file, serde_json::to_vec(&snapshot).unwrap()).unwrap();
        observe(&app, &c, &m, "selected", true)
    };
    for from in ["../bad?", "/bad?", "bad:/../x", "C:/bad?", "bad\\..?\\x", "bad?/../x"] {
        assert_eq!(read_rename(from).0, 503, "{from}");
    }
    for from in ["folder/old?.txt", "folder/old:draft.txt", "a:b"] {
        let (status, body) = read_rename(from);
        if cfg!(unix) {
            assert_eq!(status, 200);
            assert_eq!(body["summary"]["counts"]["renamed"], 1);
            assert_eq!(body["summary"]["status"], "unavailable");
            assert!(!body.to_string().contains(from));
        } else {
            assert_eq!(status, 503);
        }
    }
}
