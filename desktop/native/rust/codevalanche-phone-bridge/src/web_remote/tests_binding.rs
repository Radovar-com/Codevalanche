//! Ports of tests/web-remote-run-binding.test.mjs and the Web remote half of
//! desktop/bridge/__tests__/web-remote-phone-executor.test.mjs.
use super::authority::{DispatchInput, Dispatched};
use super::codec::{BoxFuture, Signal};
use super::phone_dispatch::{AuditSink, BrowserScope, PhoneDispatcher, PhoneUpstream, UpstreamError, UpstreamResult, WebDispatch};
use super::route;
use super::run_binding::{self, BindingError};
use super::test_support::FakePolicy;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const PATHS: [&str; 2] = ["/api/codevalanche-desktop/agent/companion", "/api/codevalanche-desktop/models"];

struct Fixture {
    body: Value,
    catalog: Value,
    models: Value,
    choice: Value,
}

fn fixture(harness: &str, mode: Value) -> Fixture {
    let driver = match harness {
        "claude-code" => "anthropic-cli",
        "gemini-cli" => "gemini",
        _ => "codex",
    };
    let model = match harness {
        "claude-code" => "claude-sonnet-5",
        "gemini-cli" => "gemini-3-pro",
        _ => "gpt-6.1",
    };
    let choice = json!({"connectionId": format!("{driver}:fixture"), "driverId": driver, "modelId": model, "harnessId": harness});
    let body = json!({"workspaceRoot":"C:/registered","conversationId":"conversation_a","modelId": format!("{driver}:{model}"),"prompt":"Continue the saved task."});
    let catalog = json!({"ok":true,"workspaces":[{"id":"workspace_a","rootDir":"C:/registered"}],
        "conversations":[{"id":"conversation_a","workspaceId":"workspace_a","modelId":body["modelId"],"reasoningEffort":"medium","permissionMode":mode}]});
    let models = json!({"models":[{"id":body["modelId"],"source":"live-discovery","isStaticPlaceholder":false,"modelChoice":choice,
        "harnessAvailability":[{"harnessId":harness,"executable":true}]}],"providerCatalogs":[{"providerId":driver,"state":"fresh"}],
        "connections":[{"connectionId":choice["connectionId"],"driverId":driver,"status":{"kind":"runnable","capabilities":{"externalAgent":true}}}]});
    Fixture { body, catalog, models, choice }
}

/// The PC's upstream: two catalog reads, every write recorded.
#[derive(Default)]
struct Upstream {
    catalog: Value,
    models: Value,
    reads: Mutex<Vec<String>>,
    writes: Mutex<Vec<(String, Value)>>,
    answer: Option<UpstreamResult>,
    abort: bool,
}

impl PhoneUpstream for Upstream {
    fn read<'a>(&'a self, path: &'a str, scope: &'a BrowserScope) -> BoxFuture<'a, Result<UpstreamResult, UpstreamError>> {
        Box::pin(async move {
            scope.check()?;
            if self.abort {
                return Err(UpstreamError::Aborted);
            }
            if let Some(answer) = &self.answer {
                return Ok(answer.clone());
            }
            if let Ok(mut reads) = self.reads.lock() {
                reads.push(path.into());
            }
            let value = if path == PATHS[0] { &self.catalog } else if path == PATHS[1] { &self.models } else { &json!({"ok":true,"runs":[]}) };
            Ok(UpstreamResult { status: 200, text: value.to_string(), detached: false, run_id: None })
        })
    }
    fn write<'a>(&'a self, path: &'a str, body: &'a Value, scope: &'a BrowserScope) -> BoxFuture<'a, Result<UpstreamResult, UpstreamError>> {
        Box::pin(async move {
            scope.check()?;
            if let Ok(mut writes) = self.writes.lock() {
                writes.push((path.into(), body.clone()));
            }
            Ok(UpstreamResult { status: 200, text: r#"{"ok":true}"#.into(), detached: false, run_id: None })
        })
    }
    fn run_start<'a>(&'a self, body: &'a Value, path: &'a str, scope: &'a BrowserScope) -> BoxFuture<'a, Result<UpstreamResult, UpstreamError>> {
        Box::pin(async move {
            scope.check()?;
            if let Ok(mut writes) = self.writes.lock() {
                writes.push((path.into(), body.clone()));
            }
            // The detached input and run requests continue after the reply.
            let signal = scope.signal.clone();
            scope.continue_with(Box::pin(async move {
                let _ = signal;
            }));
            Ok(UpstreamResult { status: 202, text: String::new(), detached: true, run_id: Some("run_bound".into()) })
        })
    }
}

fn upstream(f: &Fixture) -> Upstream {
    Upstream { catalog: f.catalog.clone(), models: f.models.clone(), ..Upstream::default() }
}

async fn bind(f: &Fixture, body: &Value) -> (Result<Value, BindingError>, Upstream) {
    let upstream = upstream(f);
    let scope = BrowserScope::new(Signal::new());
    let result = run_binding::resolve(&FakePolicy, body, &upstream, &scope).await;
    (result, upstream)
}

async fn refused(f: &Fixture, body: &Value) {
    let (result, upstream) = bind(f, body).await;
    assert_eq!(result, Err(BindingError::Refused), "{body}");
    assert!(upstream.writes.lock().map(|w| w.is_empty()).unwrap_or(false));
    assert!(upstream.reads.lock().map(|r| r.iter().all(|p| PATHS.contains(&p.as_str()))).unwrap_or(false));
}

fn patch(body: &Value, extra: Value) -> Value {
    let mut out = body.clone();
    for (k, v) in extra.as_object().cloned().unwrap_or_default() {
        out[k] = v;
    }
    out
}

#[tokio::test]
async fn pc_saved_safe_modes_produce_an_exact_envelope() {
    for (harness, mode) in [("codex", ":read-only"), ("claude-code", "default"), ("gemini-cli", "default")] {
        let f = fixture(harness, json!(mode));
        let (result, upstream) = bind(&f, &f.body).await;
        let expected = patch(&f.body, json!({"reasoningEffort":"medium","modelChoice":f.choice,"nativePermission":{"contractId":harness,"value":mode}}));
        assert_eq!(result.ok(), Some(expected), "{harness}");
        assert_eq!(upstream.reads.lock().map(|r| r.clone()).unwrap_or_default(), PATHS);
    }
}

#[tokio::test]
async fn browser_provided_model_account_reasoning_or_native_permission_cannot_change_pc_selections() {
    let base = fixture("codex", json!(":read-only"));
    let mut forged = base.choice.clone();
    forged["connectionId"] = json!("codex:forged");
    for extra in [
        json!({"nativePermission":null}),
        json!({"nativePermission":{"contractId":"codex","value":":read-only"}}),
        json!({"reasoningEffort":"high"}),
        json!({"reasoningEffort":null}),
        json!({"modelChoice":forged}),
        json!({"modelChoice":null}),
    ] {
        let f = fixture("codex", json!(":read-only"));
        refused(&f, &patch(&f.body, extra)).await;
    }
    let f = fixture("codex", json!(":read-only"));
    let (result, _) = bind(&f, &patch(&f.body, json!({"modelChoice":f.choice,"reasoningEffort":"medium","arbitrary":"ignored"}))).await;
    let result = result.unwrap_or_default();
    assert!(result.get("arbitrary").is_none());
    assert_eq!(result["modelChoice"], f.choice);
}

#[tokio::test]
async fn unsafe_custom_inherited_and_unproven_saved_profiles_always_refuse_before_writes() {
    for harness in ["codex", "claude-code", "gemini-cli"] {
        for mode in [
            Value::Null,
            json!(""),
            json!(":workspace"),
            json!(":danger-full-access"),
            json!("codevalanche:harness-default"),
            json!("plan"),
            json!("acceptEdits"),
            json!("bypassPermissions"),
            json!("dontAsk"),
            json!("auto"),
            json!("auto_review"),
            json!("yolo"),
            json!("custom-profile"),
        ] {
            let f = fixture(harness, mode);
            refused(&f, &f.body).await;
        }
    }
    for harness in ["zcode", "deepseek-harness", "unknown"] {
        let f = fixture(harness, json!(":read-only"));
        refused(&f, &f.body).await;
    }
}

#[tokio::test]
async fn no_conversation_duplicate_conversation_missing_workspace_and_cross_workspace_roots_refuse() {
    let changes: Vec<fn(&mut Fixture)> = vec![
        |f| {
            f.body.as_object_mut().map(|o| o.remove("conversationId"));
        },
        |f| f.catalog["conversations"] = json!([]),
        |f| {
            let copy = f.catalog["conversations"][0].clone();
            if let Some(a) = f.catalog["conversations"].as_array_mut() {
                a.push(copy);
            }
        },
        |f| f.catalog["workspaces"] = json!([]),
        |f| f.catalog["workspaces"][0]["rootDir"] = json!("C:/different"),
        |f| f.catalog["conversations"][0]["workspaceId"] = json!("workspace_b"),
        |f| {
            if let Some(a) = f.catalog["workspaces"].as_array_mut() {
                a.push(json!({"id":"workspace_b","rootDir":"C:/registered"}));
            }
        },
        |f| f.catalog["conversations"][0]["modelId"] = json!("codex:another"),
    ];
    for change in changes {
        let mut f = fixture("codex", json!(":read-only"));
        change(&mut f);
        refused(&f, &f.body).await;
    }
}

#[tokio::test]
async fn a_registered_workspace_identity_cannot_be_omitted_or_fabricated_in_catalog_metadata() {
    for id in [None, Some(Value::Null), Some(json!("")), Some(json!("../workspace"))] {
        let mut f = fixture("codex", json!(":read-only"));
        for (list, key) in [("workspaces", "id"), ("conversations", "workspaceId")] {
            match &id {
                Some(value) => f.catalog[list][0][key] = value.clone(),
                None => {
                    f.catalog[list][0].as_object_mut().map(|o| o.remove(key));
                }
            }
        }
        refused(&f, &f.body).await;
    }
}

#[tokio::test]
async fn ambiguous_stale_non_executable_or_incomplete_model_account_catalogs_refuse() {
    let changes: Vec<fn(&mut Fixture)> = vec![
        |f| f.models["models"] = json!([]),
        |f| {
            let copy = f.models["models"][0].clone();
            if let Some(a) = f.models["models"].as_array_mut() {
                a.push(copy);
            }
        },
        |f| {
            f.models["models"][0]["modelChoice"].as_object_mut().map(|o| o.remove("harnessId"));
        },
        |f| f.models["models"][0]["modelChoice"]["modelId"] = json!("wrong"),
        |f| f.models["models"][0]["modelChoice"]["options"] = json!({}),
        |f| f.models["models"][0]["isStaticPlaceholder"] = json!(true),
        |f| f.models["models"][0]["providerStatus"] = json!("disabled"),
        |f| f.models["providerCatalogs"][0]["state"] = json!("stale"),
        |f| f.models["connections"][0]["status"]["kind"] = json!("stale"),
        |f| f.models["connections"][0]["status"]["capabilities"]["externalAgent"] = json!(false),
        |f| f.models["connections"][0]["connectionId"] = json!("codex:another"),
        |f| {
            let mut copy = f.models["connections"][0].clone();
            copy["connectionId"] = json!("codex:other-account");
            if let Some(a) = f.models["connections"].as_array_mut() {
                a.push(copy);
            }
        },
        |f| {
            if let Some(a) = f.models["models"][0]["harnessAvailability"].as_array_mut() {
                a.push(json!({"harnessId":"claude-code","executable":true}));
            }
        },
        |f| f.models["models"][0]["harnessAvailability"][0]["executable"] = json!(false),
    ];
    for (index, change) in changes.into_iter().enumerate() {
        let mut f = fixture("codex", json!(":read-only"));
        change(&mut f);
        let (result, _) = bind(&f, &f.body).await;
        assert_eq!(result, Err(BindingError::Refused), "change {index}");
    }
}

#[tokio::test]
async fn absent_saved_reasoning_is_omitted_and_malformed_saved_reasoning_never_becomes_a_default() {
    let mut f = fixture("codex", json!(":read-only"));
    f.catalog["conversations"][0]["reasoningEffort"] = Value::Null;
    let (result, _) = bind(&f, &f.body).await;
    assert!(result.map(|v| v.get("reasoningEffort").is_none()).unwrap_or(false));
    for reasoning in [json!(3), json!({}), json!(" medium "), json!("x".repeat(300))] {
        let mut f = fixture("codex", json!(":read-only"));
        f.catalog["conversations"][0]["reasoningEffort"] = reasoning;
        refused(&f, &f.body).await;
    }
}

#[tokio::test]
async fn malformed_upstream_responses_are_typed_refusals_and_parent_cancellation_is_preserved() {
    let f = fixture("codex", json!(":read-only"));
    for (status, text) in [(403, "{}"), (200, "not json"), (200, "[]"), (200, r#"{"ok":false}"#)] {
        let upstream = Upstream { answer: Some(UpstreamResult { status, text: text.into(), detached: false, run_id: None }), ..Upstream::default() };
        let result = run_binding::resolve(&FakePolicy, &f.body, &upstream, &BrowserScope::new(Signal::new())).await;
        assert_eq!(result, Err(BindingError::Refused), "{text}");
    }
    let upstream = Upstream { abort: true, ..Upstream::default() };
    let result = run_binding::resolve(&FakePolicy, &f.body, &upstream, &BrowserScope::new(Signal::new())).await;
    assert_eq!(result, Err(BindingError::Aborted));
}

#[derive(Default)]
struct Audit(Mutex<Vec<Value>>);
impl AuditSink for Audit {
    fn append(&self, entry: Value) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            if let Ok(mut entries) = self.0.lock() {
                entries.push(entry);
            }
        })
    }
}

fn dispatch_input(method: &str, path: &str, body: Option<Value>, signal: &Signal) -> Option<DispatchInput> {
    let web_route = route::resolve(&FakePolicy, method, path, body.as_ref()).ok()?;
    Some(DispatchInput { route: web_route, session_id: "browser-1".into(), key_fingerprint: "k".repeat(64), signal: signal.clone() })
}

#[tokio::test]
async fn the_run_start_uses_only_the_pc_owned_model_and_permission_binding() {
    let f = fixture("codex", json!(":read-only"));
    let upstream = Arc::new(upstream(&f));
    let audit = Arc::new(Audit::default());
    let dispatcher = PhoneDispatcher::new(Arc::new(FakePolicy), upstream.clone(), Some(audit.clone()));
    let signal = Signal::new();
    let Some(input) = dispatch_input("POST", "/companion/runs", Some(f.body.clone()), &signal) else { panic!("route") };
    let output: Dispatched = dispatcher.dispatch(input).await.unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(output.status, 202);
    assert_eq!(serde_json::from_str::<Value>(&output.text).ok(), Some(json!({"ok":true,"accepted":true,"detached":true,"runId":"run_bound"})));
    if let Some(completion) = output.completion {
        completion.await;
    }
    let writes = upstream.writes.lock().map(|w| w.clone()).unwrap_or_default();
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].1["modelChoice"], f.choice);
    assert_eq!(writes[0].1["nativePermission"], json!({"contractId":"codex","value":":read-only"}));
    let entries = audit.0.lock().map(|e| e.clone()).unwrap_or_default();
    assert_eq!(entries, vec![json!({"deviceId":"browser-1","routeId":"companion-run-start","runId":"run_bound","outcome":"write_detached"})]);
}

#[tokio::test]
async fn executor_refuses_browser_catalog_and_native_approval_routes() {
    for (method, path, body) in [
        ("POST", "/companion/browser/dispatch", Some(json!({"operation":"files.delete"}))),
        ("POST", "/companion/runs/run_1/approvals/allow_once", Some(json!({}))),
    ] {
        assert_eq!(route::resolve(&FakePolicy, method, path, body.as_ref()).err().map(|e| e.0).as_deref(), Some("web_remote_route_refused"));
    }
}

#[tokio::test]
async fn revocation_aborts_the_private_upstream_fetch() {
    let f = fixture("codex", json!(":read-only"));
    let upstream = Arc::new(upstream(&f));
    let dispatcher = PhoneDispatcher::new(Arc::new(FakePolicy), upstream.clone(), None);
    let signal = Signal::new();
    signal.abort();
    let Some(input) = dispatch_input("GET", "/mirror/runs", None, &signal) else { panic!("route") };
    assert_eq!(dispatcher.dispatch(input).await.err().map(|e| e.0).as_deref(), Some("web_remote_not_approved"));
    assert!(upstream.reads.lock().map(|r| r.is_empty()).unwrap_or(false));
}

#[tokio::test]
async fn web_writes_get_the_same_bridge_audit_entry_phone_writes_get_reads_add_none() {
    let f = fixture("codex", json!(":read-only"));
    let upstream = Arc::new(upstream(&f));
    let audit = Arc::new(Audit::default());
    let dispatcher = PhoneDispatcher::new(Arc::new(FakePolicy), upstream, Some(audit.clone()));
    let signal = Signal::new();
    let Some(read) = dispatch_input("GET", "/mirror/runs", None, &signal) else { panic!("route") };
    assert!(dispatcher.dispatch(read).await.is_ok());
    assert!(audit.0.lock().map(|e| e.is_empty()).unwrap_or(false));
    let Some(steer) = dispatch_input("POST", "/companion/runs/run_7/steer", Some(json!({"message":"go"})), &signal) else { panic!("route") };
    assert!(dispatcher.dispatch(steer).await.is_ok());
    let entries = audit.0.lock().map(|e| e.clone()).unwrap_or_default();
    assert_eq!(entries, vec![json!({"deviceId":"browser-1","routeId":"companion-run-steer","runId":"run_7","outcome":"write_relayed"})]);
}

#[test]
fn old_browsers_pause_while_web_remote_is_on_and_a_failing_check_pauses_them_too() {
    use super::phone_dispatch::legacy_browser_allowed;
    assert!(legacy_browser_allowed(|_| Some(true), "device"));
    assert!(!legacy_browser_allowed(|_| Some(false), "device"));
    assert!(!legacy_browser_allowed(|_| None, "device"), "an unreadable check pauses instead of letting through");
}

/// A PC whose catalog changes between reads.
struct LiveCatalog(Mutex<String>, Mutex<Vec<String>>);
impl PhoneUpstream for LiveCatalog {
    fn read<'a>(&'a self, path: &'a str, scope: &'a BrowserScope) -> BoxFuture<'a, Result<UpstreamResult, UpstreamError>> {
        Box::pin(async move {
            scope.check()?;
            self.1.lock().map(|mut reads| reads.push(path.into())).ok();
            let answer = self.0.lock().map(|answer| answer.clone()).unwrap_or_default();
            let catalog = json!({"ok":true,"workspaces":[],"conversations":[{"id":"c1","workspaceId":"w","title":"T","messages":[{"id":"m1","role":"assistant","body":answer}]}]});
            Ok(UpstreamResult { status: 200, text: catalog.to_string(), detached: false, run_id: None })
        })
    }
    fn write<'a>(&'a self, _: &'a str, _: &'a Value, _: &'a BrowserScope) -> BoxFuture<'a, Result<UpstreamResult, UpstreamError>> {
        Box::pin(async { Err(UpstreamError::Failed) })
    }
    fn run_start<'a>(&'a self, _: &'a Value, _: &'a str, _: &'a BrowserScope) -> BoxFuture<'a, Result<UpstreamResult, UpstreamError>> {
        Box::pin(async { Err(UpstreamError::Failed) })
    }
}

#[tokio::test]
async fn the_browser_catalog_read_answers_text_deltas_only_to_a_browser_that_asked() {
    let upstream = Arc::new(LiveCatalog(Mutex::new("Streaming".into()), Mutex::new(Vec::new())));
    let dispatcher = PhoneDispatcher::new(Arc::new(FakePolicy), upstream.clone(), None);
    let signal = Signal::new();
    let read = |path: &str| dispatch_input("GET", path, None, &signal).unwrap_or_else(|| panic!("route {path}"));
    let plain = dispatcher.dispatch(read("/companion/options")).await.unwrap_or_else(|e| panic!("{e}"));
    assert!(!plain.text.contains("textDelta"));
    let first: Value = serde_json::from_str(&dispatcher.dispatch(read("/companion/options?textDelta=1")).await.unwrap_or_else(|e| panic!("{e}")).text).unwrap_or_default();
    let fingerprint = first["textDelta"]["fingerprint"].as_str().unwrap_or_default().to_owned();
    assert_eq!(fingerprint.len(), 64);
    upstream.0.lock().map(|mut answer| answer.push_str(" text arrives")).ok();
    let delta: Value = serde_json::from_str(&dispatcher.dispatch(read(&format!("/companion/options?textDelta=1&base={fingerprint}"))).await.unwrap_or_else(|e| panic!("{e}")).text).unwrap_or_default();
    assert_eq!(delta["textDelta"]["deltas"], json!([{"conversationId":"c1","messageId":"m1","partId":"body","offset":9,"text":" text arrives"}]));
    let reads = upstream.1.lock().map(|reads| reads.clone()).unwrap_or_default();
    assert!(reads.iter().all(|path| path == PATHS[0]), "the PC never sees the delta query: {reads:?}");
}
