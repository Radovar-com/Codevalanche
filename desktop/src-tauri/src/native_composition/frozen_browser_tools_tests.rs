//! Replays tests/fixtures/fn3-agent-runtime/browser-tools-node.json: which browser calls an agent
//! may make, which sites Settings let it open, and what the model reads back.
use super::*;
#[path = "../../../../tests/support/frozen.rs"]
mod frozen;
use frozen::Frozen;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../tests/fixtures/fn3-agent-runtime/browser-tools-node.json")).unwrap()
}
fn rows(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap()
}

#[test]
fn every_frozen_browser_call_is_accepted_or_refused_the_same() {
    let mut out = Frozen::default();
    for case in rows(&fixture()["validation"]) {
        let (tool, arguments) = (case["tool"].as_str().unwrap(), case["arguments"].as_str().unwrap());
        let parsed = serde_json::from_str(arguments).unwrap();
        let native = match prepare(&call(case["runId"].as_str().unwrap(), "ws", tool, parsed)) {
            Ok(request) => json!({ "request": request }),
            Err(error) => json!({ "error": error }),
        };
        let name: String = format!("{tool} {arguments}").chars().take(120).collect();
        out.text(&name, &case["answer"].to_string(), &native.to_string());
    }
    out.same();
}

#[test]
fn every_frozen_site_is_opened_or_kept_closed_by_the_same_settings() {
    let mut out = Frozen::default();
    for (index, case) in rows(&fixture()["consent"]).iter().enumerate() {
        let url = case["url"].as_str().unwrap();
        // `grantedBy` was a note for the removed grant record; the origin is what is allowed.
        let frozen = match case["answer"].get("allowed") {
            Some(allowed) => json!({ "allowed": allowed["origin"] }),
            None => case["answer"].clone(),
        };
        let native = match may_open_by_settings(&browser_settings(case["settings"].as_str().unwrap()), url) {
            Ok(()) => json!({ "allowed": site_origin(url) }),
            Err(error) => json!({ "error": error }),
        };
        out.row(&format!("{index} {url}"), &frozen, &native);
    }
    out.same();
}

#[test]
fn every_frozen_browser_answer_reads_the_same_to_the_model() {
    let fixture = fixture();
    let mut out = Frozen::default();
    out.row("source", &fixture["source"], &json!(UNTRUSTED_SOURCE));
    for case in rows(&fixture["projections"]) {
        let input = case["input"].as_str().unwrap();
        let result = serde_json::from_str(input).unwrap();
        let id = "0123456789abcdef";
        // The recording wrote one id over every id, the forged one inside the page included.
        let recorded = |answer: Value| json_stringify(&answer, false).replace("id=ffffffffffffffff", "id=0123456789abcdef");
        out.text(&format!("mcp {input}"), case["mcp"].as_str().unwrap(), &recorded(mcp_with_id(&result, id)));
        out.text(&format!("codex {input}"), case["codex"].as_str().unwrap(), &recorded(codex_with_id(&result, id)));
    }
    out.same();
}
