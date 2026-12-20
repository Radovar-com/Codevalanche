use codevalanche_browser_consent::RequestInput;
use codevalanche_browser_runtime::{BrowserAuthority, BrowserRequest, BrowserSubject};
use serde_json::{json, Value};

fn request(method: &str, body: Value) -> BrowserRequest {
    BrowserRequest {
        method: method.into(), path: "/api/codevalanche-desktop/browser/consent".into(), query: vec![], headers: vec![],
        body: serde_json::to_vec(&body).unwrap(),
        subject: BrowserSubject { tenant_id: "fixture".into(), user_id: "fixture".into(), roles: vec!["owner".into()], disabled_actions: vec![] },
        app_origin: "http://127.0.0.1:12345".into(),
    }
}

#[test]
fn trusted_native_consumers_and_http_use_the_same_consent_registry() {
    let authority = BrowserAuthority::from_values(&Default::default()).unwrap();
    let store = authority.consent_store();
    let ticket = store.request(RequestInput::new("open_website", "shared-registry", "https://fixture.example", "https://fixture.example/"));
    let listed: Value = serde_json::from_slice(&authority.answer(request("GET", Value::Null)).body).unwrap();
    assert_eq!(listed["requests"][0]["id"], ticket.request.id);
    let answer = authority.answer(request("POST", json!({"requestId":ticket.request.id,"decision":"allow_once"})));
    assert_eq!(answer.status, 200);
    let answer = ticket.wait();
    assert_eq!(answer.decision, "allow_once");
    assert_eq!(answer.answered_by, "user");
    let listed: Value = serde_json::from_slice(&authority.answer(request("GET", Value::Null)).body).unwrap();
    assert_eq!(listed["requests"], json!([]));
}
