use super::super::handoff_sources::RunLog;
use super::*;
use crate::AgentError;
use serde_json::json;
use std::collections::HashMap;
use std::path::PathBuf;

const KEY_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KEY_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const E1: &str = "11111111-1111-4111-8111-111111111111";
const E2: &str = "22222222-2222-4222-9222-222222222222";
const E3: &str = "33333333-3333-4333-A333-333333333333";

#[derive(Default)]
struct Fake {
    conversation: Option<Value>,
    messages: Vec<Value>,
    runs: HashMap<String, Vec<Value>>,
    no_log: bool,
}
impl HandoffSources for Fake {
    fn conversation(&self) -> AgentResult<Option<Value>> {
        Ok(self.conversation.clone())
    }
    fn messages(&self) -> AgentResult<Vec<Value>> {
        Ok(self.messages.clone())
    }
    fn run_log(&self, run_id: &str) -> AgentResult<RunLog> {
        if self.no_log {
            return Err(no_log("codevalanche_native_fork_run_log_unavailable"));
        }
        Ok(self
            .runs
            .get(run_id)
            .cloned()
            .map_or(RunLog::Missing, RunLog::Clean))
    }
    fn journal_root(&self) -> Option<PathBuf> {
        None
    }
}

fn identity() -> ForkIdentity {
    ForkIdentity {
        workspace_id: "ws-1".into(),
        conversation_id: "fork-1".into(),
        workspace_root_ref: "root-1".into(),
        actor_id: "actor-1".into(),
    }
}

fn ev(run_id: &str, seq: u64, kind: &str, payload: Value) -> Value {
    json!({"runId": run_id, "seq": seq, "ts": "2026-10-01T10:00:00.000Z", "kind": kind, "payloadV": 1, "payload": payload})
}

/// A clean run: run.started for `conversation` on `harness`, then `tail` (kind, payload).
fn run(
    run_id: &str,
    conversation: &str,
    harness: &str,
    workspace: &str,
    tail: Vec<(&str, Value)>,
) -> Vec<Value> {
    let mut events = vec![ev(
        run_id,
        1,
        "run.started",
        json!({
            "workspace": {"id": workspace, "conversationId": conversation, "rootRef": "root-1"},
            "actor": {"id": "actor-1"},
            "engine": {"modelChoice": {"harnessId": harness, "connectionId": "conn-1", "driverId": "drv-1"}},
            "permissionSnapshot": [],
        }),
    )];
    for (i, (kind, payload)) in tail.into_iter().enumerate() {
        events.push(ev(run_id, i as u64 + 2, kind, payload));
    }
    events
}

fn stream(frame: Value) -> (&'static str, Value) {
    (
        "evidence.added",
        json!({"kind": "stream_json", "content": frame.to_string()}),
    )
}
fn artifact(content: Value) -> (&'static str, Value) {
    (
        "evidence.added",
        json!({"kind": "artifact", "content": content.to_string()}),
    )
}
fn init(key: &str) -> (&'static str, Value) {
    stream(
        json!({"type": "system", "subtype": "init", "parent_tool_use_id": null, SESSION_FINGERPRINT_FIELD: key}),
    )
}
fn answer(uuid: &str) -> (&'static str, Value) {
    stream(json!({"type": "assistant", "uuid": uuid, "message": {"model": "claude-x"}}))
}
fn tool(kind: &str, id: &str, extra: Value) -> (&'static str, Value) {
    let mut payload =
        json!({"toolCallId": id, "capabilityId": "external_agent.run", "providerId": "p"});
    for (k, v) in extra.as_object().unwrap() {
        payload[k] = v.clone();
    }
    (
        if kind == "resolved" {
            "tool.resolved"
        } else if kind == "failed" {
            "tool.failed"
        } else {
            "tool.requested"
        },
        payload,
    )
}
fn copied(role: &str, run_id: Option<&str>, origin: &str) -> Value {
    json!({"role": role, "runId": run_id, "originConversationId": origin})
}
fn own(role: &str, run_id: Option<&str>) -> Value {
    json!({"role": role, "runId": run_id, "originConversationId": null})
}
fn forked() -> Option<Value> {
    Some(json!({"id": "fork-1", "forkedFromConversationId": "src-1"}))
}
fn origin(sources: &Fake) -> LineageOrigin {
    match resolve_lineage(&identity(), sources).unwrap() {
        Lineage::Origin(origin) => origin,
        other => panic!("expected origin, got {other:?}"),
    }
}

#[test]
fn not_forked_without_fork_source() {
    let sources = Fake {
        conversation: Some(json!({"forkedFromConversationId": null})),
        ..Fake::default()
    };
    assert_eq!(resolve(&identity(), &sources), ForkResolution::NotForked);
    let none = Fake::default();
    assert_eq!(
        resolve_lineage(&identity(), &none).unwrap(),
        Lineage::NotForked
    );
}

#[test]
fn never_answered_when_no_copied_answer_reached_its_harness() {
    let mut sources = Fake {
        conversation: forked(),
        ..Fake::default()
    };
    sources.messages = vec![
        copied("user", None, "src-1"),
        copied("assistant", None, "src-1"),
        copied("assistant", Some("r-missing"), "src-1"),
    ];
    // A Claude run with no init/answer never reached its harness.
    sources.runs.insert(
        "r-dead".into(),
        run("r-dead", "src-1", "claude-code", "ws-1", vec![]),
    );
    sources
        .messages
        .push(copied("assistant", Some("r-dead"), "src-1"));
    assert_eq!(
        resolve_lineage(&identity(), &sources).unwrap(),
        Lineage::Fresh(FreshReason::NeverAnswered)
    );
    assert_eq!(resolve(&identity(), &sources), ForkResolution::Fresh);
}

#[test]
fn claude_anchor_skips_runs_of_other_scope_or_conversation() {
    let mut sources = Fake {
        conversation: forked(),
        ..Fake::default()
    };
    let good = vec![init(KEY_A), answer(E1), answer(E2)];
    sources.runs.insert(
        "r1".into(),
        run("r1", "src-1", "claude-code", "ws-1", good.clone()),
    );
    sources.runs.insert(
        "r-other-ws".into(),
        run("r-other-ws", "src-1", "claude-code", "ws-2", good.clone()),
    );
    sources.runs.insert(
        "r-other-conv".into(),
        run("r-other-conv", "elsewhere", "claude-code", "ws-1", good),
    );
    sources.messages = vec![
        copied("user", None, "src-1"),
        copied("assistant", Some("r1"), "src-1"),
        copied("user", None, "src-1"),
        copied("assistant", Some("r-other-conv"), "src-1"),
        copied("assistant", Some("r-other-ws"), "src-1"),
        // The fork's own conversation id never counts as copied.
        copied("assistant", Some("r1"), "fork-1"),
        own("user", None),
    ];
    let origin = origin(&sources);
    assert_eq!(origin.source_run_id, "r1");
    assert_eq!(origin.source_conversation_id, "src-1");
    assert_eq!(origin.not_in_memory, 3);
    assert_eq!(origin.claude, Some((KEY_A.to_string(), E2.to_string())));
    assert_eq!(origin.codex, None);
    assert_eq!(origin.destination.harness_id, "claude-code");
    assert_eq!(origin.destination.connection_id, json!("conn-1"));
    assert_eq!(
        resolve(&identity(), &sources),
        ForkResolution::Origin(ForkOrigin {
            source_conversation_id: "src-1".into(),
            harness_id: "claude-code".into(),
            claude_attempt_failed: false,
            claude: Some((KEY_A.into(), E2.into())),
        })
    );
}

#[test]
fn claude_anchor_main_chain_only() {
    let tail = vec![
        init(KEY_A),
        answer(E1),
        // A subagent frame and a synthetic notice are never the anchor.
        stream(
            json!({"type": "assistant", "uuid": E2, "parent_tool_use_id": "toolu_1", "message": {"model": "claude-x"}}),
        ),
        stream(json!({"type": "assistant", "uuid": E2, "message": {"model": "<synthetic>"}})),
        stream(json!({"type": "assistant", "uuid": "not-a-uuid"})),
        // A subagent's init cannot change the session key.
        stream(
            json!({"type": "system", "subtype": "init", "parent_tool_use_id": "toolu_1", SESSION_FINGERPRINT_FIELD: KEY_B}),
        ),
        (
            "evidence.added",
            json!({"kind": "stream_json", "content": "{not json"}),
        ),
    ];
    let record = project_run(&run("r", "src-1", "claude-code", "ws-1", tail))
        .unwrap()
        .unwrap();
    assert_eq!(read_claude_anchor(&record), Some((KEY_A.into(), E1.into())));

    // Uppercase hex is a chain entry; a message-less assistant frame counts.
    let record = project_run(&run(
        "r",
        "src-1",
        "claude-code",
        "ws-1",
        vec![
            init(KEY_A),
            stream(json!({"type": "assistant", "uuid": E3})),
        ],
    ))
    .unwrap()
    .unwrap();
    assert_eq!(read_claude_anchor(&record), Some((KEY_A.into(), E3.into())));

    // No session key: no anchor.
    let record = project_run(&run("r", "src-1", "claude-code", "ws-1", vec![answer(E1)]))
        .unwrap()
        .unwrap();
    assert_eq!(read_claude_anchor(&record), None);
}

#[test]
fn claude_session_key_from_delivery_receipts() {
    let delivery = |key: &str| json!({"format": "codevalanche.conversation_handoff_delivery.v1", "nativeSessionId": key, "through": null});
    // An artifact receipt sets the key first; a later init overwrites it.
    let record = project_run(&run(
        "r",
        "src-1",
        "claude-code",
        "ws-1",
        vec![artifact(delivery(KEY_B)), answer(E1)],
    ))
    .unwrap()
    .unwrap();
    assert_eq!(read_claude_anchor(&record), Some((KEY_B.into(), E1.into())));
    let record = project_run(&run(
        "r",
        "src-1",
        "claude-code",
        "ws-1",
        vec![artifact(delivery(KEY_B)), init(KEY_A), answer(E1)],
    ))
    .unwrap()
    .unwrap();
    assert_eq!(read_claude_anchor(&record), Some((KEY_A.into(), E1.into())));
    // A tool output's receipt only fills a missing key.
    let out = json!({"output": {"conversationHandoffDelivery": delivery(KEY_B)}});
    let record = project_run(&run(
        "r",
        "src-1",
        "claude-code",
        "ws-1",
        vec![tool("resolved", "t1", out), answer(E1)],
    ))
    .unwrap()
    .unwrap();
    assert_eq!(read_claude_anchor(&record), Some((KEY_B.into(), E1.into())));
}

#[test]
fn codex_anchor_thread_and_last_turn() {
    let turn = |thread: Option<&str>, id: &str| {
        stream(
            json!({"eventType": "turn/completed", "raw": {"threadId": thread, "turn": {"id": id}}}),
        )
    };
    let tail = vec![
        tool(
            "resolved",
            "t1",
            json!({"output": {"codex": {"threadId": " th-1 "}}}),
        ),
        turn(Some("th-1"), "turn-1"),
        turn(Some("th-other"), "turn-x"),
        turn(None, " turn-2 "),
        turn(Some("th-1"), "  "),
        stream(
            json!({"eventType": "turn/started", "raw": {"threadId": "th-1", "turn": {"id": "turn-3"}}}),
        ),
        tool(
            "resolved",
            "t2",
            json!({"capabilityId": "other", "output": {"codex": {"threadId": "th-9"}}}),
        ),
    ];
    let mut sources = Fake {
        conversation: forked(),
        ..Fake::default()
    };
    sources
        .runs
        .insert("r1".into(), run("r1", "src-1", "codex", "ws-1", tail));
    sources.messages = vec![
        copied("user", None, "src-1"),
        copied("assistant", Some("r1"), "src-1"),
        own("user", None),
    ];
    let origin = origin(&sources);
    assert_eq!(
        origin.codex,
        Some(CodexAnchor {
            thread_id: "th-1".into(),
            last_turn_id: "turn-2".into()
        })
    );
    assert_eq!(origin.claude, None);
    assert_eq!(origin.not_in_memory, 0);
    match resolve(&identity(), &sources) {
        ForkResolution::Origin(o) => assert_eq!(
            (o.harness_id.as_str(), o.claude, o.claude_attempt_failed),
            ("codex", None, false)
        ),
        other => panic!("{other:?}"),
    }
    // A Codex run with a thread but no completed turn never reached its harness.
    let record = project_run(&run(
        "r",
        "src-1",
        "codex",
        "ws-1",
        vec![tool(
            "resolved",
            "t1",
            json!({"output": {"codex": {"threadId": "th-1"}}}),
        )],
    ))
    .unwrap()
    .unwrap();
    assert_eq!(read_codex_anchor(&record), None);
}

#[test]
fn other_harness_is_an_anchor_without_native_memory() {
    let mut sources = Fake {
        conversation: forked(),
        ..Fake::default()
    };
    sources.runs.insert(
        "r1".into(),
        run("r1", "src-1", "gemini-cli", "ws-1", vec![]),
    );
    sources.messages = vec![copied("assistant", Some("r1"), "src-1")];
    let origin = origin(&sources);
    assert_eq!(
        (
            origin.destination.harness_id.as_str(),
            origin.claude.clone(),
            origin.codex.clone()
        ),
        ("gemini-cli", None, None)
    );
}

#[test]
fn failed_attempts_from_own_runs() {
    let receipt = |harness: &str, outcome: &str, reason: Option<&str>| {
        artifact(
            json!({"format": NATIVE_FORK_FORMAT, "harnessId": harness, "outcome": outcome, "reason": reason, "sourceRunId": "r1"}),
        )
    };
    let mut sources = Fake {
        conversation: forked(),
        ..Fake::default()
    };
    sources.runs.insert(
        "r1".into(),
        run(
            "r1",
            "src-1",
            "claude-code",
            "ws-1",
            vec![init(KEY_A), answer(E1)],
        ),
    );
    // Forked, then the source session was gone.
    sources.runs.insert(
        "own-1".into(),
        run(
            "own-1",
            "fork-1",
            "claude-code",
            "ws-1",
            vec![
                receipt("claude-code", "forked", None),
                tool(
                    "failed",
                    "t1",
                    json!({"error": {"code": "claude_cli_session_not_found"}}),
                ),
            ],
        ),
    );
    // Forked, then the child never named a session; and Codex's lost thread.
    sources.runs.insert(
        "own-2".into(),
        run(
            "own-2",
            "fork-1",
            "codex",
            "ws-1",
            vec![
                receipt("codex", "forked", None),
                receipt("claude-code", "forked", None),
                tool(
                    "failed",
                    "t1",
                    json!({"error": {"code": "codex_cli_thread_not_found"}}),
                ),
            ],
        ),
    );
    sources.runs.insert(
        "own-3".into(),
        run(
            "own-3",
            "fork-1",
            "claude-code",
            "ws-1",
            vec![
                receipt("claude-code", "forked", None),
                tool(
                    "failed",
                    "t1",
                    json!({"error": {"code": "claude_cli_stream_identity_required"}}),
                ),
            ],
        ),
    );
    // Ignored: another scope, another conversation, an unlisted fresh reason, a clean fork.
    sources.runs.insert(
        "own-x".into(),
        run(
            "own-x",
            "fork-1",
            "claude-code",
            "ws-2",
            vec![receipt("gemini-cli", "fresh", Some("fork_refused"))],
        ),
    );
    sources.runs.insert(
        "own-y".into(),
        run(
            "own-y",
            "other",
            "claude-code",
            "ws-1",
            vec![receipt("gemini-cli", "fresh", Some("fork_refused"))],
        ),
    );
    sources.runs.insert(
        "own-z".into(),
        run(
            "own-z",
            "fork-1",
            "claude-code",
            "ws-1",
            vec![
                receipt("acme", "fresh", Some("never_answered")),
                receipt("acme", "forked", None),
                receipt("deepseek", "fresh", Some("source_session_missing")),
            ],
        ),
    );
    sources.messages = vec![
        copied("assistant", Some("r1"), "src-1"),
        own("user", None),
        own("assistant", Some("own-1")),
        own("assistant", Some("own-2")),
        own("assistant", Some("own-1")),
        own("assistant", Some("own-3")),
        own("assistant", Some("own-x")),
        own("assistant", Some("own-y")),
        own("assistant", Some("own-z")),
        own("assistant", Some("own-missing")),
    ];
    let origin = origin(&sources);
    assert_eq!(
        origin.failed_attempts,
        vec![
            ("claude-code".to_string(), FreshReason::ForkRefused),
            ("codex".to_string(), FreshReason::SourceSessionMissing),
            ("deepseek".to_string(), FreshReason::SourceSessionMissing),
        ]
    );
    match resolve(&identity(), &sources) {
        ForkResolution::Origin(o) => assert!(o.claude_attempt_failed),
        other => panic!("{other:?}"),
    }
}

#[test]
fn fresh_receipts_record_failed_attempts() {
    let run_events = run(
        "own",
        "fork-1",
        "codex",
        "ws-1",
        vec![
            artifact(
                json!({"format": NATIVE_FORK_FORMAT, "harnessId": "codex", "outcome": "fresh", "reason": "source_session_missing", "sourceRunId": null}),
            ),
            artifact(
                json!({"format": NATIVE_FORK_FORMAT, "harnessId": "codex", "outcome": "fresh", "reason": "fork_refused", "sourceRunId": null}),
            ),
            artifact(
                json!({"format": "other", "harnessId": "claude-code", "outcome": "fresh", "reason": "fork_refused"}),
            ),
        ],
    );
    let record = project_run(&run_events).unwrap().unwrap();
    assert_eq!(
        read_failed_fork_attempts(&record),
        vec![("codex".to_string(), FreshReason::ForkRefused)]
    );
}

#[test]
fn lineage_error_is_fresh() {
    let mut sources = Fake {
        conversation: forked(),
        no_log: true,
        ..Fake::default()
    };
    sources.messages = vec![copied("assistant", Some("r1"), "src-1")];
    assert!(resolve_lineage(&identity(), &sources).is_err());
    assert_eq!(resolve(&identity(), &sources), ForkResolution::Fresh);
    // A run.started without a workspace throws in Node, too.
    let mut sources = Fake {
        conversation: forked(),
        ..Fake::default()
    };
    sources.runs.insert(
        "r1".into(),
        vec![ev(
            "r1",
            1,
            "run.started",
            json!({"actor": {"id": "actor-1"}, "permissionSnapshot": []}),
        )],
    );
    sources.messages = vec![copied("assistant", Some("r1"), "src-1")];
    assert_eq!(resolve(&identity(), &sources), ForkResolution::Fresh);
    // A start with no conversation, or no start at all, is just no run.
    sources.runs.insert(
        "r1".into(),
        vec![ev(
            "r1",
            1,
            "run.started",
            json!({"workspace": {"id": "ws-1"}, "permissionSnapshot": []}),
        )],
    );
    assert_eq!(
        resolve_lineage(&identity(), &sources).unwrap(),
        Lineage::Fresh(FreshReason::NeverAnswered)
    );
    sources.runs.insert("r1".into(), vec![]);
    assert_eq!(
        resolve_lineage(&identity(), &sources).unwrap(),
        Lineage::Fresh(FreshReason::NeverAnswered)
    );
}

#[test]
fn chain_entry_ids() {
    assert!(is_chain_entry_id(E1) && is_chain_entry_id(E3));
    assert!(!is_chain_entry_id("11111111-1111-4111-8111-11111111111"));
    assert!(!is_chain_entry_id("1111111101111-4111-8111-111111111111"));
    assert!(!is_chain_entry_id("g1111111-1111-4111-8111-111111111111"));
}

fn no_log(code: &str) -> AgentError {
    AgentError::new(500, code, code)
}
