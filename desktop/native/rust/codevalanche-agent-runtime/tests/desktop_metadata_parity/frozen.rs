//! Replays the recorded answers of the removed TypeScript metadata routes: a file put in a message and
//! read back, the permission levels of a project, the phone's message order.
use super::*;
use codevalanche_agent_runtime::{
    http::AgentRequest,
    workspace::BodyState,
};
#[path = "../../../../../../tests/support/frozen.rs"]
mod frozen;
use frozen::Frozen;

macro_rules! recorded {
    ($name:literal) => {
        serde_json::from_str::<Value>(include_str!(concat!("../../../../../../tests/fixtures/fn3-agent-runtime/", $name))).unwrap()
    };
}
fn list(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap()
}
fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}
/// The names of the recording and what each stands for here.
struct Names(Vec<(&'static str, String)>);
impl Names {
    fn new(fx: &Fixture) -> Self {
        let workspace = &codevalanche_projects::registry::list(&fx.ctx.projects).unwrap()[0];
        let beside = fx._temp.path().join("beside");
        std::fs::create_dir_all(&beside).unwrap();
        let path = |path: std::path::PathBuf| path.to_str().unwrap().to_owned();
        Self(vec![
            ("<workspace>", text(&workspace["id"]).to_owned()),
            ("<root>", text(&workspace["rootDir"]).to_owned()),
            ("<unregistered>", path(beside)),
            ("<missing>", path(fx._temp.path().join("nope"))),
        ])
    }
    fn fill(&self, text: &str) -> String {
        self.0.iter().fold(text.to_owned(), |text, (name, here)| text.replace(name, here))
    }
    /// The same inside a JSON text, where the signs of a Windows path are escaped.
    fn fill_json(&self, text: &str) -> String {
        self.0.iter().fold(text.to_owned(), |text, (name, here)| text.replace(name, json!(here).to_string().trim_matches('"')))
    }
}
/// One request through the desktop's metadata routes, told as the recording tells it.
fn ask(fx: &Fixture, method: &str, path: &str, pairs: Vec<(String, String)>, raw: Option<&str>) -> Value {
    let request = AgentRequest {
        method: method.into(),
        path: format!("/api/codevalanche-desktop/{path}"),
        query: pairs.iter().rev().cloned().collect(),
        query_pairs: pairs,
        headers: Default::default(),
        body: match raw.filter(|raw| !raw.is_empty()).map(serde_json::from_str) {
            None => BodyState::Absent,
            Some(Ok(value)) => BodyState::Json(value),
            Some(Err(_)) => BodyState::Malformed,
        },
        cancelled: Default::default(),
    };
    let reply = metadata_service().dispatch(&fx.ctx, &request, Arc::new(live()), raw.map(str::as_bytes)).unwrap();
    let whole = serde_json::from_slice::<Value>(&reply.body).ok();
    let plain = whole.is_none().then(|| String::from_utf8(reply.body.clone()).unwrap());
    json!({"status": reply.status, "cacheControl": header(&reply, "cache-control"), "contentType": header(&reply, "content-type"), "body": whole, "text": plain})
}

#[test]
fn every_frozen_message_file_is_kept_and_read_the_same() {
    let fx = fixture();
    let mut names = Names::new(&fx);
    let mut out = Frozen::default();
    for case in list(&recorded!("chat-attachments-route-node.json")) {
        let query = names.fill(text(&case["query"]));
        let url = url::Url::parse(&format!("http://desktop/{query}")).unwrap();
        let raw = case["body"].as_str().map(|body| {
            // The recording machine's own missing folder.
            let body = match case["name"] == "missing-root" {
                true => {
                    let mut body: Value = serde_json::from_str(body).unwrap();
                    body["workspaceRoot"] = json!("<missing>");
                    body.to_string()
                }
                false => body.to_owned(),
            };
            names.fill_json(&body)
        });
        let mut native = ask(&fx, text(&case["method"]), "agent/chat-attachments", url.query_pairs().into_owned().collect(), raw.as_deref());
        if case["name"] == "upload" {
            let id = std::mem::replace(&mut native["body"]["attachment"]["id"], json!("<attachment>"));
            names.0.push(("<attachment>", text(&id).to_owned()));
        }
        out.fields(text(&case["name"]), Some(&case["result"]), Some(&native));
    }
    out.same();
}

#[test]
fn every_frozen_permission_question_is_answered_the_same() {
    let fx = fixture();
    let names = Names::new(&fx);
    let mut out = Frozen::default();
    for case in list(&recorded!("permissions-route-node.json")) {
        let query = case["query"].as_object().unwrap().iter().map(|(key, value)| (key.clone(), names.fill(text(value)))).collect();
        let mut native = ask(&fx, "GET", "permissions", query, None);
        native.as_object_mut().unwrap().remove("text");
        out.fields(text(&case["name"]), Some(&case["result"]), Some(&native));
    }
    out.same();
}

#[test]
fn the_phone_sees_messages_in_the_frozen_order() {
    let fixture_order = recorded!("companion-order-node.json");
    let mut out = Frozen::default();
    let ids = |messages: &Value| list(messages).iter().map(|message| message["id"].clone()).collect::<Vec<_>>();
    let kept = bound_history(fixture_order["budgetInput"].clone(), &json!({}), 1 << 20, 1 << 20).unwrap();
    out.row("budget", &fixture_order["budgetMessageIds"], &json!(ids(&kept["conversations"][0]["messages"])));
    let messages: Vec<Value> = list(&fixture_order["routeInput"])
        .iter()
        .map(|message| json!({"id": message["id"], "conversationId": "c", "role": "user", "body": "x", "createdAt": message["createdAt"]}))
        .collect();
    let service = CompanionService::new(Arc::new(Companion { enabled: Mutex::new(Some(true)), messages }));
    let catalog = body(&service.handle(&fixture().ctx, &live()));
    out.row("route", &fixture_order["routeIds"], &json!(ids(&catalog["conversations"][0]["messages"])));
    out.same();
}
