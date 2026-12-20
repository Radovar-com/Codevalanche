//! A synthetic Vercel REST API for L8 tests. It checks the bearer, the file
//! digests and the paging the way the real API does, and records everything.
#![allow(dead_code)]
use crate::fake_http::{Req, Resp, Server};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
};

pub const TOKEN: &str = "vcp_private_test_value";

#[derive(Default)]
pub struct State {
    knobs: Mutex<BTreeMap<String, Value>>,
    pub uploaded: Mutex<BTreeSet<String>>,
    polls: AtomicUsize,
    target: Mutex<Value>,
}
impl State {
    fn knob(&self, key: &str) -> Value {
        self.knobs
            .lock()
            .unwrap()
            .get(key)
            .cloned()
            .unwrap_or(Value::Null)
    }
}
pub struct VercelFake {
    pub server: Server,
    pub state: Arc<State>,
}
impl VercelFake {
    pub fn start() -> Self {
        let state = Arc::new(State::default());
        let shared = state.clone();
        let server = Server::start(move |request| answer(&shared, request));
        Self { server, state }
    }
    pub fn base(&self) -> String {
        self.server.address.clone()
    }
    pub fn set(&self, key: &str, value: Value) {
        self.state.knobs.lock().unwrap().insert(key.into(), value);
    }
    pub fn polls(&self) -> usize {
        self.state.polls.load(Ordering::Acquire)
    }
    pub fn trace(&self) -> Vec<String> {
        self.server.trace()
    }
    pub fn requests_to(&self, method: &str, path: &str) -> Vec<Req> {
        self.server
            .requests()
            .into_iter()
            .filter(|r| r.method == method && r.path() == path)
            .collect()
    }
}

fn forbidden() -> Resp {
    Resp::json(
        403,
        json!({"error":{"code":"forbidden","message":"Not authorized"}}),
    )
}
fn answer(state: &State, r: &Req) -> Resp {
    let bearer = format!("Bearer {}", state.knob("expectedToken").as_str().unwrap_or(TOKEN));
    if r.headers.get("authorization") != Some(&bearer) || state.knob("signedOut") == true {
        return forbidden();
    }
    match (r.method.as_str(), r.path()) {
        ("GET", "/v2/user") => Resp::json(200, json!({"user":{"id":state.knob("userId").as_str().unwrap_or("usr_owner"),"username":"owner"}})),
        ("GET", "/v2/teams") => Resp::json(
            200,
            if r.query().contains("until=100") {
                json!({"teams":[{"slug":"later-team","id":"team_later"}],"pagination":{"next":null}})
            } else {
                json!({"teams":[{"slug":"first-team","id":"team_first"}],"pagination":{"next":100}})
            },
        ),
        ("GET", "/v9/projects") => Resp::json(
            200,
            json!({"projects":[{"name":"site"}],"pagination":{"next":if state.knob("cycle")==true{json!(100)}else{Value::Null}}}),
        ),
        ("GET", "/v9/projects/site") => {
            if state.knob("missingProject") == true {
                Resp::json(404, json!({"error":{"code":"not_found"}}))
            } else if state.knob("projectError") == true {
                Resp::json(500, json!({}))
            } else {
                Resp::json(
                    200,
                    json!({"id":state.knob("projectId").as_str().unwrap_or("prj_site"),"name":"site","accountId":state.knob("account").as_str().unwrap_or("team_owner")}),
                )
            }
        }
        ("POST", "/v11/projects") => {
            if state.knob("createDenied") == true {
                Resp::json(409, json!({"error":{"code":"conflict","message":"exists"}}))
            } else {
                Resp::json(200, json!({"id":"prj_site","name":r.json()["name"]}))
            }
        }
        ("POST", "/v2/files") => {
            let digest = r.headers.get("x-vercel-digest").cloned().unwrap_or_default();
            if format!("{:x}", Sha1::digest(&r.body)) != digest {
                return Resp::json(400, json!({"error":{"code":"bad_request","message":"digest mismatch"}}));
            }
            if let Some(status) = state.knob("uploadStatus").as_u64() {
                return Resp::json(
                    status as u16,
                    json!({"error":{"code":"limit","message":"upload refused"}}),
                );
            }
            state.uploaded.lock().unwrap().insert(digest);
            Resp::json(200, json!({}))
        }
        ("POST", "/v13/deployments") => {
            if let Some(status) = state.knob("createStatus").as_u64() {
                return Resp::json(
                    status as u16,
                    json!({"error":{"code":"invalid","message":format!("create refused token={TOKEN}")}}),
                );
            }
            if state.knob("createDelayMs").as_u64().is_some() {
                return Resp::json(200, json!({"id":"dpl_site","url":"site-test.vercel.app"}))
                    .delayed(std::time::Duration::from_millis(
                        state.knob("createDelayMs").as_u64().unwrap(),
                    ));
            }
            let body = r.json();
            if state.knob("forgetFiles") == true && !state.knob("forgotten").is_string() {
                let missing = body["files"][0]["sha"].clone();
                state.knobs.lock().unwrap().insert("forgotten".into(), json!("yes"));
                state.uploaded.lock().unwrap().clear();
                return Resp::json(
                    400,
                    json!({"error":{"code":"missing_files","message":"Missing files","missing":[missing]}}),
                );
            }
            *state.target.lock().unwrap() = body["target"].clone();
            Resp::json(
                200,
                json!({"id":"dpl_site","url":"site-test.vercel.app","readyState":"QUEUED","target":body["target"]}),
            )
        }
        ("GET", "/v13/deployments/dpl_site") => {
            let at = state.polls.fetch_add(1, Ordering::AcqRel);
            if let Some(status) = state.knob("pollStatus").as_u64() {
                return Resp::json(status as u16, json!({}));
            }
            let states: Vec<String> = state.knob("states").as_array().map_or_else(
                || vec!["QUEUED".into(), "BUILDING".into(), "READY".into()],
                |a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
            );
            let phase = states[at.min(states.len() - 1)].clone();
            Resp::json(
                200,
                json!({"id":"dpl_site","url":state.knob("readyUrl").as_str().unwrap_or("site-test.vercel.app"),"readyState":phase,"target":*state.target.lock().unwrap(),"errorMessage":if phase=="ERROR"{json!("Build failed")}else{Value::Null}}),
            )
        }
        ("GET", "/v3/deployments/dpl_site/events") => Resp::json(
            200,
            json!([
                {"type":"stdout","text":"Installing dependencies"},
                {"type":"stderr","text":format!("missing entrypoint token={TOKEN} {}", state.knob("eventPath").as_str().unwrap_or(""))}
            ]),
        ),
        _ => Resp::json(404, json!({"error":{"code":"not_found"}})),
    }
}
