//! Replays `scripts/fn3/claude-sessions-oracle.mts` (the real Node store and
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
