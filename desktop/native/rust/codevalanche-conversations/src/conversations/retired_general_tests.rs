//! The project-wide "General" chat (id "default") is retired (owner, 24 Nov
//! 2026): no path lists, opens or writes it, and a blank id names no chat.
use super::*;
use crate::{conversation_http, http::Request};
use std::collections::BTreeMap;

fn call(ctx: &Context, method: &str, path: &str, query: &[(&str, &str)], body: &str) -> u16 {
    let query: BTreeMap<String, String> = query.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect();
    conversation_http::handle(
        ctx,
        &Request { method, path, query: &query, headers: &BTreeMap::new(), body: body.as_bytes() },
        &coordinator_tests::Services,
    )
    .unwrap_or_else(crate::http::Response::from_error)
    .status
}

#[test]
fn a_blank_chat_id_stays_blank_and_default_is_the_retired_general() {
    assert_eq!(messages::normalize_id("   "), "");
    assert_eq!(messages::normalize_id(" cwc_a "), "cwc_a");
    assert!(messages::is_retired_general("default"));
    assert!(messages::is_retired_general(" default "));
    assert!(!messages::is_retired_general("cwc_default"));
    assert!(!messages::is_retired_general(""));
}

#[test]
fn an_old_general_row_on_disk_is_never_listed() {
    let (_dir, ctx, wid) = test_fixture();
    let made = create(&ctx, &wid, &json!({"title":"Kept chat"})).unwrap();
    let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
    let file = root.join(".creator/conversations.json");
    let mut ledger: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let mut general = ledger["conversations"][0].clone();
    general["id"] = json!("default");
    general["title"] = json!("General");
    ledger["conversations"].as_array_mut().unwrap().push(general);
    std::fs::write(&file, serde_json::to_vec(&ledger).unwrap()).unwrap();
    let fresh = Context::new(ctx.projects.clone());
    assert_eq!(list(&fresh, &wid, "include").unwrap(), vec![made.clone()]);
    let raw: Value = serde_json::from_str(&raw_list(&fresh, &wid, "include").unwrap()).unwrap();
    assert_eq!(raw.as_array().unwrap().len(), 1);
    assert_eq!(raw[0]["id"], made["id"]);
}

#[test]
fn the_general_chat_and_a_missing_chat_are_not_found_on_every_route() {
    let (_dir, ctx, wid) = test_fixture();
    let base = format!("/api/codevalanche/workspaces/{wid}");
    assert_eq!(call(&ctx, "PATCH", &format!("{base}/conversations/default"), &[], r#"{"title":"x"}"#), 404);
    assert_eq!(call(&ctx, "DELETE", &format!("{base}/conversations/default"), &[], ""), 404);
    assert_eq!(call(&ctx, "POST", &format!("{base}/conversations/default/messages"), &[], "{}"), 404);
    assert_eq!(call(&ctx, "GET", &format!("{base}/conversation"), &[("conversationId", "default")], ""), 404);
    // A blank or missing id is refused (by the request check or as not found), never read as General.
    for query in [&[("conversationId", "  ")][..], &[][..]] {
        let status = call(&ctx, "GET", &format!("{base}/conversation"), query, "");
        assert!(matches!(status, 400 | 404), "{status}");
    }
}
