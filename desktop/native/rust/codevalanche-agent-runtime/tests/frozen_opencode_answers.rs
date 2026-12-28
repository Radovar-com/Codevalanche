//! OpenCode as the removed TypeScript client spoke with it: the recorded calls and server answers go through
//! today's client, and every request, everything shown and every call's end are compared.
#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;
#[macro_use]
#[path = "support/recorded_calls.rs"]
mod recorded_calls;

use codevalanche_agent_runtime::opencode::client as opencode;
use frozen::Frozen;
use recorded_calls::{by_call, list, ms, text, Seen};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    time::Duration,
};

struct OpenCode<'a> {
    client: opencode::Client,
    case: &'a Value,
    defaults: &'a Value,
    seen: Seen,
    calls: HashMap<u64, (String, usize)>,
    now: Duration,
    timers: HashMap<u64, Duration>,
    /// Requests the server never answers, and when each gives up.
    hanging: HashMap<u64, Duration>,
    asked: HashMap<String, usize>,
    feed: Option<u64>,
    permissions: VecDeque<Value>,
    questions: VecDeque<Value>,
}
impl OpenCode<'_> {
    fn answer(&mut self, route: &str) -> Option<opencode::Reply> {
        let count = self.asked.entry(route.to_owned()).or_default();
        let mut said = self.case["routes"].get(route).or_else(|| self.defaults.get(route)).unwrap_or_else(|| panic!("no answer for {route}"));
        if let Some(rows) = said.as_array() {
            said = &rows[(*count).min(rows.len() - 1)];
        }
        *count += 1;
        if said["hang"] == true {
            return None;
        }
        if said["fail"] == true {
            return Some(opencode::Reply::Failed);
        }
        let status = said["status"].as_u64().unwrap_or(200) as u16;
        let body = if said["big"].is_u64() {
            opencode::Body::TooLarge
        } else if said["empty"] == true || status == 204 {
            opencode::Body::None
        } else {
            opencode::Body::Bytes(said["text"].as_str().map_or_else(|| said["json"].to_string(), str::to_owned).into_bytes())
        };
        Some(opencode::Reply::Response { status, body })
    }
    fn settle(&mut self, outs: Vec<opencode::Out>) {
        let mut outs = VecDeque::from(outs);
        while let Some(out) = outs.pop_front() {
            match out {
                opencode::Out::Http { req, method, path, body, stream, timeout_ms } => {
                    let headers = self.client.headers();
                    let mut request = json!({"method": method.as_str(), "path": path, "directory": headers[1].1, "auth": headers[0].1.starts_with("Basic ")});
                    if stream {
                        request["accept"] = json!("text/event-stream");
                    }
                    if let Some(body) = body {
                        request["body"] = body;
                        request["contentType"] = json!("application/json");
                    }
                    self.seen.sync.push(json!({"request": request}));
                    let reply = if stream {
                        let feed = &self.case["events"];
                        self.feed = Some(req);
                        Some(if feed["fail"] == true { opencode::Reply::Failed } else {
                            opencode::Reply::Stream { status: feed["status"].as_u64().unwrap_or(200) as u16, has_body: true, event_stream: feed["contentType"].is_null() }
                        })
                    } else {
                        self.answer(&format!("{} {path}", method.as_str()))
                    };
                    match reply {
                        Some(reply) => outs.extend(self.client.http_reply(req, reply)),
                        None => {
                            self.hanging.insert(req, self.now + Duration::from_millis(timeout_ms));
                        }
                    }
                }
                opencode::Out::AbortHttp(req) => {
                    self.hanging.remove(&req);
                }
                opencode::Out::SetTimer { id, ms } => {
                    self.timers.insert(id, self.now + Duration::from_millis(ms));
                }
                opencode::Out::ClearTimer(id) => {
                    self.timers.remove(&id);
                }
                opencode::Out::Text(text) => self.seen.sync.push(json!({"text": text})),
                opencode::Out::Tool(part) => self.seen.sync.push(json!({"tool": part})),
                opencode::Out::Accepted(session) => self.seen.sync.push(json!({"accepted": session})),
                opencode::Out::Permission { ticket, .. } => {
                    let answer = self.permissions.pop_front().unwrap_or_default();
                    if answer != "never" {
                        outs.extend(self.client.permission_answer(ticket, answer.as_str().filter(|a| *a != "throw").map(str::to_owned)));
                    }
                }
                opencode::Out::Question { ticket, .. } => {
                    let answer = self.questions.pop_front().unwrap_or_default();
                    if answer != "never" {
                        outs.extend(self.client.question_answer(ticket, serde_json::from_value(answer).ok()));
                    }
                }
                opencode::Out::Settled { op, result } => {
                    let (name, n) = self.calls[&op].clone();
                    self.seen.ended(&name, n, result.map_err(|e| (e.code, e.may_have_executed, None)));
                }
            }
        }
    }
    fn call(&mut self, step: &Value) {
        let word = |key: &str| step[key].as_str().map(str::to_owned);
        let method = step["method"].as_i64().unwrap_or_default();
        let name = text(&step["call"]);
        let call = match name {
            "health" => opencode::Call::Health,
            "providers" => opencode::Call::Providers,
            "auth_methods" => opencode::Call::ListAuthMethods,
            "authorize" => opencode::Call::Authorize { method, inputs: step["inputs"].as_object().cloned() },
            "callback" => opencode::Call::Callback { method, code: word("code") },
            "api_key" => opencode::Call::SetApiKey(word("key").unwrap()),
            "create" => opencode::Call::Create { title: word("title") },
            "read" => opencode::Call::Read(word("id").unwrap()),
            "messages" => opencode::Call::Messages(word("id").unwrap()),
            "prompt" => opencode::Call::Prompt(opencode::PromptRequest {
                session_id: word("sessionId").unwrap_or_else(|| "ses_1".into()), text: word("text").unwrap(),
                model_id: word("modelId"), agent: word("agent"), variant: word("variant"),
            }),
            "cancel" => opencode::Call::Cancel,
            "close" => opencode::Call::Close,
            other => panic!("{other}"),
        };
        let n = self.seen.call();
        let (op, outs) = self.client.call(call);
        self.calls.insert(op, (name.to_owned(), n));
        self.settle(outs);
    }
    fn wait(&mut self, wait: Duration) {
        self.now += wait;
        let now = self.now;
        let due = |waiting: &HashMap<u64, Duration>| waiting.iter().filter(|(_, at)| **at <= now).map(|(id, _)| *id).collect::<Vec<_>>();
        for req in due(&self.hanging) {
            self.hanging.remove(&req);
            let outs = self.client.http_reply(req, opencode::Reply::Failed);
            self.settle(outs);
        }
        for id in due(&self.timers) {
            self.timers.remove(&id);
            let outs = self.client.timer(id);
            self.settle(outs);
        }
    }
}

#[test]
fn opencode_is_spoken_with_as_recorded() {
    const MESSAGE: &str = "msg_00000000000040008000000000000000";
    let fixture = recorded!("opencode-client-node.json");
    let mut out = Frozen::default();
    let config = |options: &Value| {
        let or = |key: &str, usual: &Value| options[key].as_str().unwrap_or_else(|| text(usual)).to_owned();
        opencode::Config { base_url: or("baseUrl", &fixture["base"]), server_password: or("serverPassword", &fixture["password"]),
            workspace_root: or("workspaceRoot", &fixture["root"]), provider_id: or("providerId", &fixture["provider"]) }
    };
    for case in list(&fixture["constructors"]) {
        let native = match opencode::Client::new(config(&case["options"])) {
            Ok(_) => json!([true, null, null]),
            Err(error) => json!([false, error.code, error.may_have_executed]),
        };
        out.row(&format!("opening {}", text(&case["name"])), &json!([case["ok"], case["error"], case["mayHaveExecuted"]]), &native);
    }
    for case in list(&fixture["runs"]) {
        let mut client = opencode::Client::new(config(&Value::Null)).unwrap();
        client.message_ids = VecDeque::from([MESSAGE.to_owned(), MESSAGE.to_owned()]);
        let queue = |key: &str| list(&case[key]).iter().cloned().collect::<VecDeque<_>>();
        let mut run = OpenCode { client, case, defaults: &fixture["defaults"], seen: Seen::default(), calls: HashMap::new(), now: Duration::ZERO,
            timers: HashMap::new(), hanging: HashMap::new(), asked: HashMap::new(), feed: None, permissions: queue("permissions"), questions: queue("questions") };
        for step in list(&case["steps"]) {
            if step["call"].is_string() {
                run.call(step);
            } else if let Some(wait) = ms(&step["wait"]) {
                run.wait(wait);
            } else {
                let outs = if step["abort"] == true {
                    run.client.abort()
                } else if step["end"] == true {
                    run.client.stream_end(run.feed.unwrap())
                } else {
                    let said = step["raw"].as_str().map_or_else(|| format!("data: {}\n\n", step["event"]), str::to_owned);
                    run.client.stream_chunk(run.feed.unwrap(), said.replace("$MSG", MESSAGE).as_bytes())
                };
                run.settle(outs);
            }
        }
        let native = json!([run.seen.sync, by_call(&run.seen.settled)]).to_string().replace(MESSAGE, "$MSG");
        out.row(text(&case["name"]), &json!([case["sync"], by_call(list(&case["settled"]))]), &serde_json::from_str(&native).unwrap());
    }
    out.same();
}
