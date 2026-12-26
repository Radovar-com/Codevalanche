//! `readAcceptedHistory` over hand-built durable records: rows as FN-4 lists
//! them and clean journals as the kernel replays them.
use super::*;
use crate::runtime::plan_stores::handoff_sources::RunLog;
use std::path::PathBuf;

const WS: &str = "ws_1";
const CONV: &str = "conv_1";
const ROOT: &str = "local:/work/app";
const USER: &str = "local-user";

struct Fake {
    reads: std::cell::Cell<usize>,
    conversation: bool,
    rows: Vec<Value>,
    runs: BTreeMap<String, Vec<Value>>,
    root: Option<PathBuf>,
}
impl HandoffSources for Fake {
    fn conversation(&self) -> AgentResult<Option<Value>> {
        Ok(self.conversation.then(|| json!({"id":CONV})))
    }
    fn messages(&self) -> AgentResult<Vec<Value>> {
        Ok(self.rows.clone())
    }
    fn run_log(&self, run_id: &str) -> AgentResult<RunLog> {
        self.reads.set(self.reads.get() + 1);
        Ok(self.runs.get(run_id).map_or(RunLog::Missing, |events| RunLog::Clean(events.clone())))
    }
    fn journal_root(&self) -> Option<PathBuf> {
        self.root.clone()
    }
}

fn event(run: &str, seq: u64, kind: &str, payload: Value) -> Value {
    json!({"v":1,"runId":run,"seq":seq,"ts":format!("2026-10-29T10:00:0{seq}.000Z"),"kind":kind,"payloadV":1,"payload":payload})
}
/// A finished Codex run whose external call resolved on `thread`.
fn codex_run(run: &str, actor: &str, prompt: &str, thread: &str) -> Vec<Value> {
    vec![
        event(run, 1, "run.started", json!({"correlationId":"c","parentRunId":null,"actor":{"id":actor,"kind":"local_user"},
            "workspace":{"id":WS,"rootRef":ROOT,"conversationId":CONV},"goal":prompt,
            "engine":{"modelChoice":{"harnessId":"codex","connectionId":"conn_codex","driverId":"codex","modelId":"gpt-5"}},
            "permissionMode":"ask","permissionSnapshot":[]})),
        event(run, 2, "tool.requested", json!({"toolCallId":"tool_1","capabilityId":"external_agent.run","providerId":"external-agent",
            "input":{"displayPrompt":prompt,"prompt":prompt},"cancelPolicy":"boundary_only"})),
        event(run, 3, "tool.resolved", json!({"toolCallId":"tool_1","capabilityId":"external_agent.run","providerId":"external-agent",
            "output":{"codex":{"threadId":thread},"diffArtifact":{"content":"diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n"}}})),
        event(run, 4, "run.finished", json!({"reason":"completed"})),
    ]
}
fn row(role: &str, run: &str, body: &str, canonical: bool) -> Value {
    let mut row = json!({"id":format!("desktop-run-{role}:{run}"),"conversationId":CONV,"role":role,"title":"","body":body,
        "createdAt":"2026-10-29T10:00:00.000Z","runId":run});
    if canonical {
        row["runtimeProvenance"] = json!({"v":1,"kind":"codevalanche_desktop_agent_run","runId":run,"role":role});
    }
    row
}
fn identity(current: Option<&str>) -> HistoryIdentity {
    HistoryIdentity {
        workspace_id: WS.into(),
        conversation_id: CONV.into(),
        workspace_root_ref: ROOT.into(),
        actor_id: USER.into(),
        current_run_id: current.map(str::to_owned),
        tenant_id: "local-dev".into(),
        user_id: USER.into(),
    }
}
fn read_with(fake: &Fake, current: Option<&str>) -> Option<Value> {
    let identity = identity(current);
    let destination = json!({"harnessId":"codex","connectionId":"conn_codex","driverId":"codex"});
    let window = handoff_window::WindowSources::default();
    read(
        &HistoryInputs {
            identity: &identity,
            destination: &destination,
            selected_model_id: "codex:gpt-5",
            verify_manifest: &|_| false,
            steer: None,
            window: &window,
        },
        fake,
    )
    .unwrap()
}
fn fake(rows: Vec<Value>, runs: Vec<(&str, Vec<Value>)>) -> Fake {
    Fake {
        reads: std::cell::Cell::new(0),
        conversation: true,
        rows,
        runs: runs.into_iter().map(|(id, events)| (id.to_owned(), events)).collect(),
        root: Some(PathBuf::from("/nonexistent-journal-root")),
    }
}

#[test]
fn only_a_verified_local_size_refusal_marks_the_next_handoff() {
    let identity = identity(Some("next"));
    let destination = json!({"harnessId":"codex","connectionId":"conn_codex","driverId":"creator-local"});
    let window = handoff_window::WindowSources::default();
    let inputs = HistoryInputs { identity:&identity, destination:&destination,
        selected_model_id:"creator-local:gpt-5", verify_manifest:&|_| false, steer:None, window:&window };
    for (actor, code, followed, expected) in [
        (USER, "local_engine_request_too_large", false, true),
        (USER, "context_window_exceeded", false, false),
        ("other", "local_engine_request_too_large", false, false),
        (USER, "local_engine_request_too_large", true, false),
    ] {
        let mut events = codex_run("past", actor, "Compare the piers", "thread");
        events[0]["payload"]["engine"]["modelChoice"]["driverId"] = json!("creator-local");
        events.truncate(2);
        events.push(event("past", 3, "tool.failed", json!({"toolCallId":"tool_1",
            "capabilityId":"external_agent.run","providerId":"external-agent",
            "error":{"code":code,"message":"size refusal"}})));
        events.push(event("past", 4, "run.failed", json!({"reason":code})));
        let mut rows = vec![row("user", "past", "local_engine_request_too_large", false)];
        let mut runs = vec![("past", events)];
        if followed {
            let mut ok = codex_run("later", USER, "Next question", "new-thread");
            ok[0]["payload"]["engine"]["modelChoice"]["driverId"] = json!("creator-local");
            ok[0]["ts"] = json!("2026-10-29T10:00:01.100Z");
            rows.push(row("user", "later", "Next question", false));
            runs.push(("later", ok));
        }
        let history = read(&inputs, &fake(rows, runs)).unwrap().unwrap();
        if expected { assert_eq!(history["localBodyLimit"]["modelId"], "gpt-5"); }
        assert_eq!(history["localBodyLimit"]["runId"] == "past", expected);
    }
}

#[test]
fn an_accepted_run_hands_off_its_prompt_and_canonical_answer() {
    let history = read_with(
        &fake(
            vec![row("user", "run_1", "typed", false), row("assistant", "run_1", "Done.", true)],
            vec![("run_1", codex_run("run_1", USER, "  Fix the bug  ", "thr_1"))],
        ),
        None,
    )
    .unwrap();
    let key = super::super::claude_sessions::session_key("thr_1");
    let messages = history["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["id"], "desktop-run-user:run_1");
    // The signed accepted prompt, never the row's own body.
    assert_eq!(messages[0]["body"], "Fix the bug");
    assert_eq!(messages[0]["createdAt"], "2026-10-29T10:00:01.000Z");
    assert_eq!(messages[0]["nativeAccepted"], true);
    assert_eq!(messages[0]["nativeSessionKey"], key);
    assert_eq!(messages[0]["nativeSessionId"], Value::Null);
    assert_eq!(messages[0]["changedPaths"], json!([]));
    assert_eq!(messages[1]["body"], "Done.");
    assert_eq!(messages[1]["createdAt"], "2026-10-29T10:00:04.000Z");
    assert_eq!(messages[1]["destination"], json!({"harnessId":"codex","connectionId":"conn_codex","driverId":"codex"}));
    assert_eq!(history["completeHistory"], true);
    assert!(history.get("acceptedMaterials").is_none());
}

/// 26 Dec 2026: the clock went back between two turns; the saved messages say which came last.
#[test]
fn the_next_agent_is_told_the_turns_in_the_order_they_were_saved() {
    let saved = |role: &str, run: &str, at: &str| {
        let mut row = row(role, run, "Done.", role == "assistant");
        row["createdAt"] = json!(at);
        row
    };
    let history = read_with(&fake(
        vec![saved("user", "run_2", "2026-10-29T13:00:05.002Z"), saved("assistant", "run_2", "2026-10-29T13:00:05.003Z")],
        vec![("run_2", codex_run("run_2", USER, "Second", "thr_2"))],
    ), None).unwrap();
    let times = history["messages"].as_array().unwrap().iter().map(|m| m["createdAt"].as_str().unwrap()).collect::<Vec<_>>();
    assert_eq!(times, ["2026-10-29T13:00:05.002Z", "2026-10-29T13:00:05.003Z"]);
}

#[test]
fn another_actors_run_never_enters_and_never_breaks_coverage() {
    let history = read_with(
        &fake(
            vec![row("user", "run_1", "x", false), row("assistant", "run_1", "Theirs.", true)],
            vec![("run_1", codex_run("run_1", "someone-else", "theirs", "thr_9"))],
        ),
        None,
    )
    .unwrap();
    assert_eq!(history["messages"], json!([]));
    assert_eq!(history["completeHistory"], true);
}

#[test]
fn a_missing_journal_or_a_non_canonical_answer_makes_the_history_incomplete() {
    let missing = read_with(&fake(vec![row("user", "run_1", "x", false)], vec![]), None).unwrap();
    assert_eq!(missing["messages"], json!([]));
    assert_eq!(missing["completeHistory"], false);
    let adopted = read_with(
        &fake(
            vec![row("user", "run_1", "x", false), row("assistant", "run_1", "forged", false)],
            vec![("run_1", codex_run("run_1", USER, "ask", "thr_1"))],
        ),
        None,
    )
    .unwrap();
    assert_eq!(adopted["messages"].as_array().unwrap().len(), 1);
    assert_eq!(adopted["completeHistory"], false);
}

#[test]
fn the_current_runs_rows_do_not_count_against_coverage() {
    let history = read_with(&fake(vec![row("user", "run_now", "now", false)], vec![]), Some("run_now")).unwrap();
    assert_eq!(history["completeHistory"], true);
}

#[test]
fn a_command_is_never_accepted_history() {
    let history = read_with(
        &fake(vec![row("user", "run_1", "x", false)], vec![("run_1", codex_run("run_1", USER, "/compact", "thr_1"))]),
        None,
    )
    .unwrap();
    assert_eq!(history["messages"][0]["nativeAccepted"], false);
}

#[test]
fn an_unreadable_conversation_is_nodes_null_and_no_journal_is_empty() {
    let mut gone = fake(vec![], vec![]);
    gone.conversation = false;
    assert!(read_with(&gone, None).is_none());
    let mut bare = fake(vec![row("user", "run_1", "x", false)], vec![]);
    bare.root = None;
    let history = read_with(&bare, None).unwrap();
    assert_eq!(history["messages"], json!([]));
    assert!(history.get("completeHistory").is_none());
}

#[test]
fn the_session_identity_reads_keys_and_reports_redactions() {
    let fingerprint = "a".repeat(64);
    let init = json!({"kind":"stream_json","content":json!({"type":"system","subtype":"init","session_id":"[codevalanche-control-plane-redacted]",FINGERPRINT_FIELD:fingerprint}).to_string()});
    assert_eq!(read_session_identity(&[], &[init]), Some(SessionIdentity::Key(fingerprint)));
    let redacted = json!({"output":{"sessionId":"[REDACTED]"}});
    assert_eq!(read_session_identity(&[redacted], &[]), Some(SessionIdentity::Redacted("[REDACTED]".into())));
    let codex = json!({"kind":"stream_json","content":json!({"eventType":"thread/started","raw":{"thread":{"id":"thr_2"}}}).to_string()});
    assert_eq!(read_session_identity(&[], &[codex]), Some(SessionIdentity::Key(super::super::claude_sessions::session_key("thr_2"))));
    assert!(is_redacted("x[Redacted by policy]"));
    assert!(!is_redacted("redacted"));
    assert!(is_command(" /compact now"));
    assert!(!is_command("/ x"));
    assert!(is_command("/plugin:name src/a.rs"));
    assert!(!is_command("/etc/hosts is wrong"));
    assert!(!is_command("// TODO explain"));
}

/// Owner, 12 Nov 2026: a hands-free turn sent straight to the agent kept the hidden
/// instruction in its shown copy, and every later turn's "[Earlier conversation
/// history]" carried it again. Records kept that way hand off the words alone.
#[test]
fn a_hands_free_turn_hands_off_the_words_without_the_hidden_instruction() {
    let said = crate::workspace::queue_coalesce::build_voice("Eu vreau sa vorbesc cu tine");
    let history = read_with(
        &fake(
            vec![row("user", "run_1", "typed", false), row("assistant", "run_1", "Te aud.", true)],
            vec![("run_1", codex_run("run_1", USER, &said, "thr_1"))],
        ),
        None,
    )
    .unwrap();
    assert_eq!(history["messages"][0]["body"], "Eu vreau sa vorbesc cu tine");
    assert_eq!(visible_prompt(Some(&said), None).as_deref(), Some("Eu vreau sa vorbesc cu tine"));
    // Nothing but the instruction: no words to hand off.
    assert_eq!(visible_prompt(Some(&crate::workspace::queue_coalesce::build_voice("")), None), None);
}

/// 12 Nov 2026 ("Fonctionnaient"): a resumed Codex turn's resolved output
/// names no thread, so its messages had no session and every later turn
/// re-sent them. The run now records the delivery receipt as an artifact,
/// exactly as the runtime commits it, and its messages belong to that thread.
#[test]
fn a_run_whose_output_names_no_thread_is_owned_through_its_recorded_receipt() {
    let key = super::super::claude_sessions::session_key("thr_resumed");
    let mut events = codex_run("run_1", USER, "Fix the bug", "unused");
    events[2]["payload"]["output"] = json!({"exitCode":0,"assistantMessage":"Done."});
    let without = read_with(
        &fake(vec![row("user", "run_1", "typed", false), row("assistant", "run_1", "Done.", true)], vec![("run_1", events.clone())]),
        None,
    )
    .unwrap();
    assert_eq!(without["messages"][0]["nativeSessionKey"], Value::Null, "the incident: no thread, no owner");
    let receipt = json!({"format":"codevalanche.conversation_handoff_delivery.v1","nativeSessionId":key,
        "through":{"id":"desktop-run-assistant:run_0","createdAt":"2026-10-29T09:59:00.000Z"}});
    let finished = events.pop().unwrap();
    let mut recorded = event("run_1", 4, "evidence.added", json!({"toolCallId":"tool_1","capabilityId":"external_agent.run",
        "providerId":"external-agent","kind":"artifact","content":codevalanche_projects::fs::json_stringify(&receipt, false)}));
    recorded["ts"] = json!("2026-10-29T10:00:04.000Z");
    let mut finished = finished;
    finished["seq"] = json!(5);
    finished["ts"] = json!("2026-10-29T10:00:05.000Z");
    events.push(recorded);
    events.push(finished);
    let history = read_with(
        &fake(vec![row("user", "run_1", "typed", false), row("assistant", "run_1", "Done.", true)], vec![("run_1", events)]),
        None,
    )
    .unwrap();
    let messages = history["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 2);
    assert!(messages.iter().all(|message| message["nativeSessionKey"] == key), "{messages:?}");
}

#[test]
fn switch_reads_one_verified_snapshot_per_prior_run() {
    let source = fake(
        vec![row("user", "prior", "", false), row("assistant", "prior", "Done", true),
             row("user", "now", "current", false)],
        vec![("prior", codex_run("prior", USER, "prior words", "t1")),
             ("now", codex_run("now", USER, "current", "t2"))],
    );
    let history = read_with(&source, Some("now")).unwrap();
    assert_eq!(source.reads.get(), 1);
    assert_eq!(history["messages"].as_array().unwrap().len(), 2);
}

#[test]
fn switch_rejects_foreign_rows_internal_roles_and_wrong_run_bindings() {
    let mut foreign = row("assistant", "ok", "foreign", true);
    foreign["conversationId"] = json!("elsewhere");
    let mut other_workspace = row("assistant", "ok", "other project", true);
    other_workspace["workspaceId"] = json!("elsewhere");
    let mut root = codex_run("root", USER, "wrong root", "t1");
    root[0]["payload"]["workspace"]["rootRef"] = json!("local:/different");
    let source = fake(
        vec![foreign, other_workspace, row("system", "ok", "internal", true),
             row("tool", "ok", "tool output", false), row("user", "alias", "", true),
             row("user", "root", "", true), row("user", "ok", "forged text", false)],
        vec![("ok", codex_run("ok", USER, "public", "t1")),
             ("alias", codex_run("other-run", USER, "wrong run", "t1")), ("root", root)],
    );
    let history = read_with(&source, None).unwrap();
    let bodies: Vec<_> = array(&history["messages"]).iter().map(|m| text(&m["body"])).collect();
    assert_eq!(bodies, ["public"]);
    assert_eq!(history["completeHistory"], false);
}

#[test]
fn switch_keeps_large_bodies_in_place_when_joining_verified_attachments() {
    let mut messages = Vec::new();
    let mut records = Vec::new();
    for i in 0..1_000 {
        let run = format!("run_{i}");
        messages.push(json!({"role":"user","runId":run,"nativeSessionKey":format!("k{i}"),"body":"x".repeat(4096)}));
        if i % 4 == 0 {
            messages.push(json!({"runId":run,"role":"user","source":"material","materialIssue":"accepted_material_manifest_missing"}));
            records.push(json!({
                "toolCallId":"files", "canonicalPrompt":"do not repeat",
                "snapshot":{"scope":{"runId":run},"attachments":[{"fileName":format!("{i}.txt")}]}
            }));
        }
    }
    records.push(records[0].clone());
    let mut history = json!({"acceptedMaterials":{"records":records}});
    history["messages"] = Value::Array(messages);
    let original = text(&history["messages"][0]["body"]).as_ptr();
    let start = std::time::Instant::now();
    with_material_messages(&mut history);
    let rows = array(&history["messages"]);
    eprintln!("1000 turns, 250 attachments, join_ms={}", start.elapsed().as_millis());
    assert_eq!(rows.len(), 1250);
    for (i, m) in rows[1000..].iter().enumerate() {
        assert_eq!(m["nativeSessionKey"], format!("k{}", i * 4));
        assert_eq!(m["body"], "");
        assert_eq!(m["acceptedMaterial"]["attachments"][0]["fileName"], format!("{}.txt", i * 4));
    }
    assert!(std::ptr::eq(original, text(&rows[0]["body"]).as_ptr()), "copied the entire history");
}

#[test]
fn handoff_refreshes_late_results_and_rechecks_scope_on_each_read() {
    let mut events = codex_run("run_1", USER, "original prompt", "thr_1");
    events[1]["payload"]["input"]["attachmentIds"] = json!(["a1"]);
    events[1]["payload"]["input"]["attachmentBatchId"] = json!("b1");
    let rows = vec![row("user", "run_1", "typed", false), row("assistant", "run_1", "Done", true)];
    let mut source = fake(rows, vec![("run_1", events[..2].to_vec())]);
    let first = read_with(&source, None).unwrap();
    assert_eq!(first["materialIssues"][0]["reason"], "attachment_request_pending");
    assert_eq!(first["messages"][0]["nativeAccepted"], false);
    source.runs.insert("run_1".into(), events.clone());
    let resolved = read_with(&source, None).unwrap();
    assert_eq!(resolved["materialIssues"][0]["reason"], "attachment_manifest_unavailable");
    assert_eq!(resolved["messages"][0]["nativeAccepted"], true);
    assert_eq!(resolved["messages"][1]["body"], "original prompt");
    events[0]["payload"]["actor"]["id"] = json!("other");
    source.runs.insert("run_1".into(), events);
    let foreign = read_with(&source, None).unwrap();
    assert_eq!(foreign["messages"], json!([]));
    assert!(foreign.get("materialIssues").is_none());
    assert_eq!(source.reads.get(), 3);
    source.conversation = false;
    assert!(read_with(&source, None).is_none());
    assert_eq!(source.reads.get(), 3);
}
