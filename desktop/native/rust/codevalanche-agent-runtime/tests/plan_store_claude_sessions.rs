//! Replays the retired claude-sessions oracle (the real Node store and
//! fork planner) against `runtime::plan_stores::claude_sessions`.
#![cfg(unix)]
use codevalanche_agent_runtime::runtime::native_plans::Continuity;
use codevalanche_agent_runtime::runtime::plan_stores::claude_sessions::{
    self as store, AccountScope, ForkOrigin, ForkResolution, Platform, ReadQuery, ThreadRecord,
    UpsertInput,
};
use codevalanche_agent_runtime::AgentError;
use serde_json::{json, Value};
use std::fs;

fn s(v: &Value, k: &str) -> String {
    v[k].as_str().unwrap_or("").to_owned()
}
fn scope(v: &Value) -> Option<AccountScope> {
    v.get("accountScope").filter(|s| !s.is_null()).map(|s| AccountScope {
        account_ref: s["accountRef"].as_str().unwrap().into(),
        config_dir: s["configDir"].as_str().unwrap().into(),
    })
}
fn outcome(result: Result<Option<ThreadRecord>, AgentError>) -> Value {
    match result {
        Ok(record) => json!({"ok": record.map(|r| r.to_json())}),
        Err(error) => json!({"error": error.message}),
    }
}

fn record(v: &Value) -> ThreadRecord {
    ThreadRecord {
        workspace_id: s(v, "workspaceId"),
        conversation_id: s(v, "conversationId"),
        model_id: s(v, "modelId"),
        credential_fingerprint: s(v, "credentialFingerprint"),
        session_id: s(v, "sessionId"),
        updated_at: s(v, "updatedAt"),
        account_scope: scope(v),
    }
}

#[test]
fn concurrent_upserts_keep_every_identity() {
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("p").join("claude-threads.json");
    let threads: Vec<_> = (0..8)
        .map(|i| {
            let file = file.clone();
            std::thread::spawn(move || {
                store::upsert(
                    &file,
                    &UpsertInput {
                        workspace_id: "ws".into(),
                        conversation_id: format!("c{i}"),
                        model_id: "m".into(),
                        credential_fingerprint: "f".into(),
                        session_id: store::new_session_id(),
                        account_scope: None,
                    },
                    None,
                )
                .unwrap()
            })
        })
        .collect();
    for t in threads {
        let r = t.join().unwrap();
        assert!(store::is_canonical_iso_timestamp(&r.updated_at));
        let q = ReadQuery { workspace_id: "ws".into(), conversation_id: r.conversation_id.clone(), model_id: "m".into(), credential_fingerprint: "f".into(), ..Default::default() };
        assert_eq!(store::read(&file, &q).unwrap(), Some(r));
    }
}

#[test]
fn unreadable_store_is_an_error_not_an_empty_document() {
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("claude-threads.json");
    fs::create_dir(&file).unwrap();
    let q = ReadQuery { workspace_id: "w".into(), conversation_id: "c".into(), model_id: "m".into(), credential_fingerprint: "f".into(), ..Default::default() };
    assert!(store::read(&file, &q).is_err());
    let u = UpsertInput { workspace_id: "w".into(), conversation_id: "c".into(), model_id: "m".into(), credential_fingerprint: "f".into(), session_id: store::new_session_id(), account_scope: None };
    assert!(store::upsert(&file, &u, None).is_err());
}

/// Every difference at once, so that a change of behaviour is read whole.
fn compare(out: &mut Vec<String>, name: &Value, frozen: &Value, native: &Value) {
    if frozen != native {
        out.push(format!("{name}\n  frozen {frozen}\n  native {native}"));
    }
}
fn same(out: Vec<String>) {
    assert!(out.is_empty(), "{} differences\n{}", out.len(), out.join("\n"));
}

#[test]
fn every_frozen_step_of_the_store_answers_and_leaves_the_same() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/claude_sessions/store-node.json")).unwrap();
    let mut out = vec![];
    for case in fixture["cases"].as_array().unwrap() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("claude-threads.json");
        if let Some(initial) = case["initial"].as_str() {
            fs::write(&path, initial).unwrap();
        }
        let staging = home.path().join(".tmp-private");
        if !case["staging"].is_null() {
            fs::create_dir(&staging).unwrap();
        }
        let results: Vec<Value> = case["ops"]
            .as_array()
            .unwrap()
            .iter()
            .map(|op| match op.get("read") {
                Some(q) => outcome(store::read(
                    &path,
                    &ReadQuery {
                        workspace_id: s(q, "workspaceId"),
                        conversation_id: s(q, "conversationId"),
                        model_id: s(q, "modelId"),
                        credential_fingerprint: s(q, "credentialFingerprint"),
                        account_scope: scope(q),
                        allow_model_change: q["allowModelChange"] == true,
                    },
                )),
                None => {
                    let u = &op["upsert"];
                    let input = UpsertInput {
                        workspace_id: s(u, "workspaceId"),
                        conversation_id: s(u, "conversationId"),
                        model_id: s(u, "modelId"),
                        credential_fingerprint: s(u, "credentialFingerprint"),
                        session_id: s(u, "sessionId"),
                        account_scope: scope(u),
                    };
                    outcome(store::upsert(&path, &input, u["now"].as_str()).map(Some))
                }
            })
            .collect();
        // A file set aside carries the moment and a fresh id in its name.
        let shown = |name: &String| name.split_once(".corrupt-").map_or(name.clone(), |(file, _)| format!("{file}.corrupt-<ms>-<uuid>"));
        let mut listing: Vec<String> = fs::read_dir(home.path()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        listing.sort();
        let quarantined: Vec<String> =
            listing.iter().filter(|n| n.contains("corrupt")).map(|n| fs::read_to_string(home.path().join(n)).unwrap()).collect();
        let native = json!({"results": results, "final": fs::read_to_string(&path).ok(), "listing": listing.iter().map(shown).collect::<Vec<_>>(), "quarantined": quarantined});
        let frozen = json!({"results": case["results"], "final": case["final"], "listing": case["listing"], "quarantined": case["quarantined"]});
        compare(&mut out, &case["name"], &frozen, &native);
    }
    for case in fixture["paths"].as_array().unwrap() {
        let platform = match case["platform"].as_str().unwrap() {
            "darwin" => Platform::MacOs,
            "win32" => Platform::Windows,
            _ => Platform::Other,
        };
        let native = store::resolve_store_path(&|name| case["env"][name].as_str().map(str::to_owned), platform, &|| "/home/fallback".into());
        compare(&mut out, &case["env"], &case["path"], &json!(native));
    }
    same(out);
}

#[test]
fn every_frozen_conversation_resumes_forks_or_starts_the_same() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/claude_sessions/continuity-node.json")).unwrap();
    let mut out = vec![];
    for case in fixture["cases"].as_array().unwrap() {
        let stored = case["stored"].is_object().then(|| record(&case["stored"]));
        let origin = &case["resolution"]["origin"];
        let resolution = match case["resolution"]["kind"].as_str().unwrap_or("unreadable") {
            "not_forked" => ForkResolution::NotForked,
            "origin" => ForkResolution::Origin(ForkOrigin {
                source_conversation_id: s(origin, "sourceConversationId"),
                harness_id: s(&origin["destination"], "harnessId"),
                claude_attempt_failed: !origin["failedAttempts"]["claude-code"].is_null(),
                claude: origin["claude"].is_object().then(|| (s(&origin["claude"], "sessionKey"), s(&origin["claude"], "resumeAtEntryId"))),
            }),
            _ => ForkResolution::Fresh,
        };
        let mut asked: Vec<String> = vec![];
        let plan = store::continuity(
            stored.as_ref(),
            || resolution,
            |conversation| {
                asked.push(conversation.to_owned());
                match case["source"].get("ok") {
                    Some(source) => Ok(source.is_object().then(|| record(source))),
                    None => Err(AgentError::new(500, "unreadable", "unreadable")),
                }
            },
            || "<new>".into(),
        );
        let (session, resume, launch) = match plan {
            Continuity::ClaudeResume { session_id } => (session_id, true, Value::Null),
            Continuity::ClaudeStart { session_id } => (session_id, false, Value::Null),
            Continuity::ClaudeFork { session_id, source_session_id, resume_at_entry_id } => {
                (session_id, false, json!({"sessionId": source_session_id, "resumeAtEntryId": resume_at_entry_id}))
            }
            _ => panic!("not a Claude continuity"),
        };
        let native = json!([session, resume, launch, asked]);
        compare(&mut out, &case["name"], &json!([case["expectedSessionId"], case["resume"], case["launch"], case["readConversations"]]), &native);
    }
    for case in fixture["sessionKeys"].as_array().unwrap() {
        compare(&mut out, &case["id"], &case["key"], &json!(store::session_key(case["id"].as_str().unwrap())));
    }
    same(out);
}
