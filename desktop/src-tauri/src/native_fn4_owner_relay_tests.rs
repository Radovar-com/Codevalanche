use super::*;
use crate::proxy::http_ingress::{
    extensions::ExtensionRequest,
    session::{AdmittedSession, SessionSource},
};
use std::collections::{BTreeMap, HashMap};

fn query(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect()
}

/// Each case relays while its owner is missing and is answered natively,
/// unchanged, once that owner is present.
#[test]
fn every_foreign_owner_case_relays_when_missing_and_stays_native_when_present() {
    let assistant = br#"{"messages":[{"id":"m1","role":"assistant","body":"x","runId":"run-1"}]}"#;
    let refresh = br#"{"action":"refresh_evidence","runId":"run-1"}"#;
    let cases: &[(RouteId, &str, BTreeMap<String, String>, &[u8], &str)] = &[
        (RouteId::ChatAttachments, "POST", query(&[]), b"", "fn4_upload_admission_owner_missing"),
        (RouteId::Conversations, "GET", query(&[("limit", "20")]), b"", "fn4_history_paging_owner_missing"),
        (RouteId::Conversations, "GET", query(&[("cursor", "c")]), b"", "fn4_history_paging_owner_missing"),
        (RouteId::ConversationById, "DELETE", query(&[]), b"", "fn4_conversation_mutation_owner_missing"),
        (RouteId::ConversationById, "PATCH", query(&[]), br#"{"archived":true}"#, "fn4_conversation_mutation_owner_missing"),
        (RouteId::Messages, "POST", query(&[]), assistant, "fn4_run_evidence_owner_missing"),
        (RouteId::Goals, "POST", query(&[]), refresh, "fn4_goal_evidence_owner_missing"),
        (RouteId::ArchiveDelete, "DELETE", query(&[]), b"{}", "fn4_archive_evidence_owner_missing"),
        (RouteId::ArchiveSweep, "GET", query(&[]), b"", "fn4_archive_sweep_owner_missing"),
        (RouteId::ArchiveWorkspaces, "DELETE", query(&[]), b"{}", "fn4_project_lifecycle_owner_missing"),
        (RouteId::VoiceDialogue, "POST", query(&[]), b"{}", "fn4_voice_dialogue_owner_missing"),
    ];
    for (route, method, query, body, reason) in cases {
        assert_eq!(before_dispatch(&Missing::ALL, *route, method, query, body), Some(*reason), "{route:?} {method}");
        assert_eq!(before_dispatch(&Missing::default(), *route, method, query, body), None, "{route:?} {method} with its owner");
    }
}

#[test]
fn requests_that_need_no_foreign_owner_stay_native_even_when_owners_are_missing() {
    let user = br#"{"messages":[{"id":"m1","role":"user","body":"x"}]}"#;
    let cases: &[(RouteId, &str, BTreeMap<String, String>, &[u8])] = &[
        (RouteId::ChatAttachments, "GET", query(&[]), b""),
        (RouteId::Conversations, "GET", query(&[("archived", "1")]), b""),
        (RouteId::Conversations, "POST", query(&[]), b"{}"),
        (RouteId::ConversationById, "PATCH", query(&[]), br#"{"title":"t"}"#),
        (RouteId::Messages, "POST", query(&[]), user),
        (RouteId::Messages, "DELETE", query(&[]), br#"{"runId":"r"}"#),
        (RouteId::Goals, "POST", query(&[]), br#"{"action":"set_goal"}"#),
        (RouteId::Goals, "POST", query(&[]), br#"{"action":"refresh_evidence","runId":""}"#),
        (RouteId::ArchiveWorkspaces, "GET", query(&[]), b""),
        (RouteId::VoiceEngine, "GET", query(&[]), b""),
    ];
    for (route, method, query, body) in cases {
        assert_eq!(before_dispatch(&Missing::ALL, *route, method, query, body), None, "{route:?} {method}");
    }
}

#[test]
fn only_reads_relay_after_an_owner_refusal() {
    assert!(after_dispatch("GET", "fn3_handoff_owner_required"));
    assert!(after_dispatch("HEAD", "projection_readiness_owner_required"));
    assert!(!after_dispatch("POST", "native_owner_unavailable"), "a write may already have acted");
    assert!(!after_dispatch("GET", "workspace_not_found"));
}

fn send(handler: &dyn crate::proxy::http_ingress::extensions::ExtensionHandler, method: &str, target: &str, body: &[u8]) -> Result<u16, &'static str> {
    let method = http::Method::from_bytes(method.as_bytes()).unwrap();
    let uri: http::Uri = target.parse().unwrap();
    let session = AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "codevalanche-desktop".into(),
        source: SessionSource::LocalDev,
        jti: "fn4-owner-relay".into(),
        issued_at_ms: 1,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    };
    let mut headers = http::HeaderMap::new();
    headers.insert("content-type", http::HeaderValue::from_static("application/json"));
    handler
        .serve(&ExtensionRequest { method: &method, uri: &uri, headers: &headers, action: "workspace.edit", session: &session, body })
        .map(|answer| answer.status)
}

/// Through the production row: the standalone factory has no upload, paging
/// or mutation owner, so those requests relay before the domain acts, while
/// a request that needs none is still answered in Rust.
#[test]
fn the_fn4_row_relays_missing_owner_operations_before_acting() {
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    for dir in ["workspaces", "profile", "home"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let text = |p: &str| root.join(p).to_string_lossy().into_owned();
    let (profile, storage, home) = (text("profile"), text("workspaces"), text("home"));
    let values: HashMap<&str, &str> = HashMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", profile.as_str()),
        ("CODEVALANCHE_WORKSPACE_ROOT", storage.as_str()),
        ("CODEVALANCHE_NATIVE_FN4_HOME_DIR", home.as_str()),
        ("CODEVALANCHE_NATIVE_ROUTES_FN4", "1"),
    ]);
    let row = crate::native_route_extensions::REGISTERED.iter().find(|row| row.name == "fn4").unwrap();
    let handler = (row.build)(&values).expect("fn4 row builds");
    let base = "/api/codevalanche/workspaces/ws-relay";
    // Bound process-wide once the startup composition ran in this process.
    if super::super::standalone::foreign().upload_admission.is_none() {
        assert_eq!(send(&*handler, "POST", &format!("{base}/chat-attachments"), b"{}").err(), Some("fn4_upload_admission_owner_missing"));
    }
    if super::super::standalone::foreign().history_paging.is_none() {
        assert_eq!(send(&*handler, "GET", &format!("{base}/conversations?limit=20"), b"").err(), Some("fn4_history_paging_owner_missing"));
    }
    assert_eq!(send(&*handler, "DELETE", &format!("{base}/conversations/c1"), b"").err(), Some("fn4_conversation_mutation_owner_missing"));
    assert!(send(&*handler, "GET", &format!("{base}/conversations"), b"").is_ok(), "an unpaged list needs no foreign owner");
    assert!(!root.join("workspaces").read_dir().unwrap().any(|_| true), "nothing was written before relaying");
}
