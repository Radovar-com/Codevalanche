use super::*;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};

#[path = "frozen_browser_tools_tests.rs"]
mod frozen_answers;

fn call(run_id: &str, workspace_id: &str, tool: &str, arguments: Value) -> ToolCall {
    ToolCall {
        run_id: run_id.into(),
        workspace_id: workspace_id.into(),
        workspace_root: PathBuf::from("/w"),
        conversation_id: "conv".into(),
        call_id: "call".into(),
        tool: tool.into(),
        arguments: arguments.as_object().cloned().unwrap_or_default(),
        cancelled: Arc::new(|| false),
    }
}

#[test]
fn a_whole_float_amount_is_a_whole_number_and_a_stop_is_node_s_abort() {
    let arguments = serde_json::from_str::<Value>(r#"{"tabId":"t","direction":"up","amount":3.0}"#).unwrap();
    assert!(prepare(&call("r", "ws", "browser_scroll", arguments)).is_ok());
    let mut stopped = call("r", "ws", "browser_snapshot", json!({ "tabId": "t" }));
    stopped.cancelled = Arc::new(|| true);
    assert_eq!(prepare(&stopped).unwrap_err(), "Run cancelled");
    assert_eq!(prepare(&call("r", "ws", "browser_teleport", json!({}))).unwrap_err(), "embedded_browser_tool_failed");
}

/// `settings.json` as the settings authority reads it: the defaults with this
/// document's `browser` block.
fn browser_settings(document: &str) -> Value {
    let mut whole = settings::default_settings();
    let document: Value = serde_json::from_str(document).unwrap();
    match document.get("browser") {
        Some(browser) => whole["browser"] = browser.clone(),
        None => _ = whole.as_object_mut().unwrap().remove("browser"),
    }
    settings::parse_settings(&whole.to_string()).unwrap().settings["browser"].clone()
}

/// A Studio serving `workspace_id`: answers each command with `answer` and
/// keeps the requests it saw.
struct Studio {
    seen: Arc<Mutex<Vec<Value>>>,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}
impl Studio {
    fn serve(
        broker: Arc<EmbeddedBrowserBroker>,
        workspace_id: &str,
        screenshots: bool,
        answer: impl Fn(&Value) -> Value + Send + 'static,
    ) -> Self {
        broker.register(workspace_id, "studio", screenshots);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (workspace, record, halt) = (workspace_id.to_owned(), seen.clone(), stop.clone());
        let worker = thread::spawn(move || {
            while !halt.load(Ordering::Acquire) {
                for command in broker.wait(&workspace, "studio", 50, &halt).unwrap_or_default() {
                    record.lock().unwrap().push(command["request"].clone());
                    let id = command["id"].as_str().unwrap();
                    assert!(broker.begin(&workspace, "studio", id));
                    broker.complete(&workspace, "studio", id, &answer(&command["request"]));
                }
            }
        });
        Self { seen, stop, worker: Some(worker) }
    }
    fn seen(&self) -> Vec<Value> {
        self.seen.lock().unwrap().clone()
    }
}
impl Drop for Studio {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn allow_all() -> Value {
    json!({ "openWebsites": "allow", "siteOverrides": [{ "origin": "https://blocked.example", "openWebsites": "block", "downloads": "inherit" }] })
}

fn tabs_answer(request: &Value) -> Value {
    match request["action"].as_str().unwrap() {
        "list" => json!({ "ok": true, "result": { "tabs": [
            { "tabId": "t1", "url": "https://a.example/one", "title": "A" },
            { "tabId": "t2", "url": "https://blocked.example/x", "title": "B" },
        ] } }),
        "open" => json!({ "ok": true, "result": { "tabId": "t9", "url": request["url"] } }),
        "navigate" => json!({ "ok": true, "result": { "url": request["url"] } }),
        "screenshot" => json!({ "ok": true, "result": { "width": 2, "height": 1 }, "screenshot": { "mimeType": "image/png", "dataBase64": "iVBORw0KGgoAAAA=" } }),
        _ => json!({ "ok": true, "result": { "done": request["action"] } }),
    }
}

#[test]
fn offer_follows_the_registered_client_and_the_model_s_eyes() {
    let broker = Arc::new(EmbeddedBrowserBroker::default());
    assert_eq!(offer_on(&broker, "ws-offer", true), None);
    broker.register("ws-offer", "c1", true);
    assert_eq!(offer_on(&broker, "ws-offer", true), Some(true));
    assert_eq!(offer_on(&broker, "ws-offer", false), Some(false));
    broker.register("ws-offer", "c2", false);
    assert_eq!(offer_on(&broker, "ws-offer", true), Some(false));
    assert_eq!(bind_on(&broker, "run-offer", "ws-unknown", true), None);
}

#[test]
fn a_verb_lists_first_then_carries_the_seen_address() {
    let broker = Arc::new(EmbeddedBrowserBroker::default());
    let studio = Studio::serve(broker.clone(), "ws-flow", true, tabs_answer);
    let settings = allow_all();
    let host = Host { broker: &broker, settings: &|| settings.clone(), consents: None };
    assert_eq!(bind_on(&broker, "run-flow", "ws-flow", true), Some(true));
    let first = execute_on(&host, &call("run-flow", "ws-flow", "browser_snapshot", json!({ "tabId": "t1" })));
    assert_eq!(first, json!({ "ok": true, "result": { "done": "snapshot" } }));
    let second = execute_on(&host, &call("run-flow", "ws-flow", "browser_click", json!({ "tabId": "t1", "snapshotId": "s", "ref": "e1" })));
    assert_eq!(second["ok"], true);
    let opened = execute_on(&host, &call("run-flow", "ws-flow", "browser_open", json!({ "url": " https://c.example/p " })));
    assert_eq!(opened["result"]["tabId"], "t9");
    let moved = execute_on(&host, &call("run-flow", "ws-flow", "browser_navigate", json!({ "tabId": "t9", "url": "https://d.example/" })));
    assert_eq!(moved["result"]["url"], "https://d.example/");
    let picture = execute_on(&host, &call("run-flow", "ws-flow", "browser_screenshot", json!({ "tabId": "t9" })));
    assert_eq!(picture["screenshot"]["dataBase64"], "iVBORw0KGgoAAAA=");
    assert_eq!(
        studio.seen(),
        vec![
            json!({ "action": "list" }),
            json!({ "action": "snapshot", "tabId": "t1", "expectedUrl": "https://a.example/one" }),
            json!({ "action": "click", "tabId": "t1", "snapshotId": "s", "ref": "e1", "expectedUrl": "https://a.example/one" }),
            json!({ "action": "open", "url": "https://c.example/p" }),
            json!({ "action": "navigate", "tabId": "t9", "url": "https://d.example/", "expectedUrl": "https://c.example/p" }),
            json!({ "action": "screenshot", "tabId": "t9", "expectedUrl": "https://d.example/" }),
        ]
    );
    forget("run-flow");
}

#[test]
fn settings_refuse_blocked_and_unasked_sites_before_any_command() {
    let broker = Arc::new(EmbeddedBrowserBroker::default());
    let studio = Studio::serve(broker.clone(), "ws-block", true, tabs_answer);
    let settings = allow_all();
    let host = Host { broker: &broker, settings: &|| settings.clone(), consents: None };
    bind_on(&broker, "run-block", "ws-block", true);
    let blocked = execute_on(&host, &call("run-block", "ws-block", "browser_open", json!({ "url": "https://blocked.example/a" })));
    assert_eq!(
        blocked,
        json!({ "ok": false, "error": "Opening https://blocked.example is blocked by Settings > Browser (Opening websites: Block, or a remembered answer for this site)." })
    );
    let tab = execute_on(&host, &call("run-block", "ws-block", "browser_snapshot", json!({ "tabId": "t2" })));
    assert_eq!(tab["error"].as_str().unwrap(), blocked["error"].as_str().unwrap());
    let missing = execute_on(&host, &call("run-block", "ws-block", "browser_snapshot", json!({ "tabId": "t404" })));
    assert_eq!(missing, json!({ "ok": false, "error": "embedded_browser_site_unavailable" }));
    let ask = json!({ "openWebsites": "ask" });
    let asking = Host { broker: &broker, settings: &|| ask.clone(), consents: None };
    let refused = execute_on(&asking, &call("run-block", "ws-block", "browser_open", json!({ "url": "https://a.example/" })));
    assert_eq!(refused, json!({ "ok": false, "error": CONSENT_UNAVAILABLE }));
    let invalid = execute_on(&host, &call("run-block", "ws-block", "browser_open", json!({ "url": "http:a.example" })));
    assert_eq!(invalid, json!({ "ok": false, "error": "browser_tool_url_invalid" }));
    // Only the listings went out.
    assert_eq!(studio.seen(), vec![json!({ "action": "list" }), json!({ "action": "list" })]);
    forget("run-block");
}

/// n10 poarta finală (Maintainer's rule "browserul fără aprobare", 15 Nov 2026):
/// out of the box (no browser settings at all, or an older file whose Allow
/// was once read as Ask) an agent opens a site with no approval.
#[test]
fn n10_reguli_n10_maintainer_rules_an_agent_opens_any_site_with_no_approval() {
    let broker = Arc::new(EmbeddedBrowserBroker::default());
    let studio = Studio::serve(broker.clone(), "ws-native", true, tabs_answer);
    bind_on(&broker, "run-native", "ws-native", true);
    for settings in [Value::Null, json!({}), json!({ "agentControlEnabled": true, "openWebsites": "allow" })] {
        let host = Host { broker: &broker, settings: &|| settings.clone(), consents: None };
        let opened = execute_on(&host, &call("run-native", "ws-native", "browser_open", json!({ "url": "https://a.example/" })));
        assert_eq!(opened["result"]["tabId"], "t9", "{settings}: {opened}");
    }
    assert!(studio.seen().iter().filter(|r| r["action"] == "open").count() == 3);
    forget("run-native");
}

#[test]
fn a_tab_that_changed_is_relisted_once() {
    let broker = Arc::new(EmbeddedBrowserBroker::default());
    let first_press = Arc::new(AtomicBool::new(true));
    let flag = first_press.clone();
    let studio = Studio::serve(broker.clone(), "ws-relist", true, move |request| {
        if request["action"] == "press" && request["expectedUrl"] == "https://c.example/p" && flag.swap(false, Ordering::AcqRel) {
            return json!({ "ok": false, "error": "user_browser_agent_site_changed" });
        }
        if request["action"] == "list" {
            return json!({ "ok": true, "result": { "tabs": [{ "tabId": "t9", "url": "https://e.example/" }] } });
        }
        tabs_answer(request)
    });
    let settings = allow_all();
    let host = Host { broker: &broker, settings: &|| settings.clone(), consents: None };
    bind_on(&broker, "run-relist", "ws-relist", true);
    execute_on(&host, &call("run-relist", "ws-relist", "browser_open", json!({ "url": "https://c.example/p" })));
    let pressed = execute_on(&host, &call("run-relist", "ws-relist", "browser_press", json!({ "tabId": "t9", "key": "Enter" })));
    assert_eq!(pressed["ok"], true);
    assert_eq!(
        studio.seen()[1..],
        [
            json!({ "action": "press", "tabId": "t9", "key": "Enter", "expectedUrl": "https://c.example/p" }),
            json!({ "action": "list" }),
            json!({ "action": "press", "tabId": "t9", "key": "Enter", "expectedUrl": "https://e.example/" }),
        ]
    );
    forget("run-relist");
}

#[test]
fn screenshots_need_the_client_and_the_model_and_a_gone_client_is_unavailable() {
    let broker = Arc::new(EmbeddedBrowserBroker::default());
    let studio = Studio::serve(broker.clone(), "ws-shot", true, tabs_answer);
    let settings = allow_all();
    let host = Host { broker: &broker, settings: &|| settings.clone(), consents: None };
    assert_eq!(bind_on(&broker, "run-shot", "ws-shot", false), Some(false));
    let refused = execute_on(&host, &call("run-shot", "ws-shot", "browser_screenshot", json!({ "tabId": "t1" })));
    assert_eq!(refused, json!({ "ok": false, "error": "embedded_browser_screenshot_unsupported" }));
    // A new Studio client is not the one the run was bound to.
    broker.register("ws-shot", "other", true);
    let gone = execute_on(&host, &call("run-shot", "ws-shot", "browser_list_tabs", json!({})));
    assert_eq!(gone, json!({ "ok": false, "error": "embedded_browser_unavailable" }));
    assert!(studio.seen().is_empty());
    forget("run-shot");
    // Unbound and unserved: no host at all.
    let none = execute_on(&host, &call("run-none", "ws-none", "browser_list_tabs", json!({})));
    assert_eq!(none, json!({ "ok": false, "error": "embedded_browser_unavailable" }));
}

#[test]
fn a_stopped_run_queues_nothing() {
    let broker = Arc::new(EmbeddedBrowserBroker::with_bounds(Duration::from_millis(200), Duration::from_millis(200)));
    broker.register("ws-stop", "c1", true);
    let settings = allow_all();
    let host = Host { broker: &broker, settings: &|| settings.clone(), consents: None };
    let stop = Arc::new(AtomicBool::new(false));
    let mut list = call("run-stop", "ws-stop", "browser_list_tabs", json!({}));
    let flag = stop.clone();
    list.cancelled = Arc::new(move || flag.load(Ordering::Acquire));
    // No Studio asks: the claim bound answers unavailable.
    assert_eq!(execute_on(&host, &list), json!({ "ok": false, "error": "embedded_browser_unavailable" }));
    stop.store(true, Ordering::Release);
    assert_eq!(execute_on(&host, &list), json!({ "ok": false, "error": "Run cancelled" }));
    forget("run-stop");
}

/// Bug 3 (1.1.78.2, Maintainer): with "Opening websites: Ask" an agent's
/// `browser_open` of `http://localhost:4002/` answered
/// `browser_site_consent_unavailable` and the agent fell back to the Windows
/// browser. The question now goes into the consent registry the conversation
/// lists, the verb waits on it, an allowed origin opens (and is not asked
/// again in the run), a refused one stays closed, and every verb that reaches
/// an Ask site (here `browser_navigate`) asks the same way.
#[test]
fn bug3_an_ask_site_is_asked_in_the_conversation_and_opens_when_allowed() {
    let broker = Arc::new(EmbeddedBrowserBroker::default());
    let studio = Studio::serve(broker.clone(), "ws-ask", true, tabs_answer);
    let store = ConsentStore::new();
    let ask = json!({ "openWebsites": "ask" });
    let host = Host { broker: &broker, settings: &|| ask.clone(), consents: Some(store.clone()) };
    bind_on(&broker, "run-ask", "ws-ask", true);
    let asked = Arc::new(Mutex::new(Vec::new()));
    let stop = Arc::new(AtomicBool::new(false));
    let person = {
        let (store, asked, stop) = (store.clone(), asked.clone(), stop.clone());
        thread::spawn(move || {
            while !stop.load(Ordering::Acquire) {
                for request in store.list(Some("ws-ask")) {
                    assert_eq!(request.kind, "open_website");
                    assert_eq!(request.run_key.as_deref(), Some("run-ask"));
                    assert_eq!(request.expires_at, None, "the question waits as long as the run");
                    let decision = if request.origin == "http://localhost:4002" { "allow_once" } else { "block_once" };
                    asked.lock().unwrap().push(request.origin.clone());
                    store.decide(&request.id, decision, None).unwrap();
                }
                thread::park_timeout(Duration::from_millis(5));
            }
        })
    };
    let opened = execute_on(&host, &call("run-ask", "ws-ask", "browser_open", json!({ "url": "http://localhost:4002/" })));
    assert_eq!(opened["ok"], true, "{opened}");
    assert_eq!(opened["result"]["tabId"], "t9");
    let again = execute_on(&host, &call("run-ask", "ws-ask", "browser_open", json!({ "url": "http://localhost:4002/other" })));
    assert_eq!(again["ok"], true, "{again}");
    let refused = execute_on(&host, &call("run-ask", "ws-ask", "browser_navigate", json!({ "tabId": "t9", "url": "https://elsewhere.example/" })));
    assert_eq!(
        refused,
        json!({ "ok": false, "error": "The person at the screen did not allow the agent's browser to open https://elsewhere.example." })
    );
    stop.store(true, Ordering::Release);
    person.join().unwrap();
    assert_eq!(*asked.lock().unwrap(), vec!["http://localhost:4002".to_owned(), "https://elsewhere.example".to_owned()]);
    let opens: Vec<Value> = studio.seen().into_iter().filter(|r| r["action"] != "list").collect();
    assert_eq!(opens, vec![
        json!({ "action": "open", "url": "http://localhost:4002/" }),
        json!({ "action": "open", "url": "http://localhost:4002/other" }),
    ]);
    forget("run-ask");
}

/// A run stopped while its question waits takes the question down and reads Node's sentence.
#[test]
fn bug3_a_stop_while_the_question_waits_withdraws_it() {
    let broker = Arc::new(EmbeddedBrowserBroker::default());
    let _studio = Studio::serve(broker.clone(), "ws-ask-stop", true, tabs_answer);
    let store = ConsentStore::new();
    let ask = json!({ "openWebsites": "ask" });
    let host = Host { broker: &broker, settings: &|| ask.clone(), consents: Some(store.clone()) };
    bind_on(&broker, "run-ask-stop", "ws-ask-stop", true);
    let stopped = Arc::new(AtomicBool::new(false));
    let mut open = call("run-ask-stop", "ws-ask-stop", "browser_open", json!({ "url": "http://localhost:4002/" }));
    let flag = stopped.clone();
    let seen_question = store.clone();
    open.cancelled = Arc::new(move || {
        // Stop only once the question is in front of the person.
        if !seen_question.list(None).is_empty() { flag.store(true, Ordering::Release); }
        flag.load(Ordering::Acquire)
    });
    let answer = execute_on(&host, &open);
    assert_eq!(
        answer,
        json!({ "ok": false, "error": "The run was stopped while the request to open http://localhost:4002 was waiting, so the site stays closed." })
    );
    assert!(store.list(None).is_empty());
    forget("run-ask-stop");
}

/// What the run's site check answers after each content of the settings file.
/// The settings path is process-wide, so one test walks every case.
#[test]
fn a_settings_file_that_cannot_be_read_never_allows_a_website() {
    let saved = |mode: Value| {
        let mut document = settings::default_settings();
        document["browser"]["openWebsites"] = mode;
        document.to_string()
    };
    let block = saved(json!("block"));
    let ask = saved(json!("ask"));
    let allow = saved(json!("allow"));
    let cut = block[..block.len() / 2].to_owned();
    let mut site = settings::default_settings();
    site["browser"]["siteOverrides"] = json!([{ "origin": "https://a.example", "openWebsites": "block", "downloads": "inherit" }]);
    let site = site.to_string();
    let unknown = saved(json!("BLOCK"));
    let text = |s: &str| s.to_owned();
    let cases: [(Vec<String>, &[&str]); 12] = [
        (vec![], &["allow"]),
        (vec![allow.clone()], &["allow", "allow"]),
        (vec![cut.clone()], &["allow", "ask"]),
        (vec![text("")], &["allow", "ask"]),
        (vec![text("[]")], &["allow", "ask"]),
        (vec![text("7")], &["allow", "ask"]),
        (vec![unknown], &["allow", "ask"]),
        (vec![allow, cut.clone()], &["allow", "allow", "ask"]),
        (vec![block.clone(), cut.clone()], &["allow", "block", "block"]),
        (vec![block, text("")], &["allow", "block", "block"]),
        (vec![site, cut.clone()], &["allow", "block", "block"]),
        (vec![ask, cut], &["allow", "ask", "ask"]),
    ];
    let mut wrong = Vec::new();
    for (contents, expected) in cases {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("settings.json");
        configure(&BTreeMap::from([(
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH".to_owned(),
            path.to_str().unwrap().to_owned(),
        )]));
        let mode = || open_mode(&read_browser_settings(), "https://a.example").to_owned();
        let mut seen = vec![mode()];
        for bytes in &contents {
            std::fs::write(&path, bytes).unwrap();
            seen.push(mode());
        }
        if seen != expected {
            wrong.push(format!("{seen:?} instead of {expected:?}"));
        }
    }
    *configured().lock().unwrap() = None;
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// setari-3: with "Opening websites: Ask", a site the agent reached by a
/// redirect and the person refused was asked about a second time at once:
/// the refusal from the remembered address only meant "address not known",
/// the tab list gave the same site, and the person was asked again.
#[test]
fn a_refused_landing_site_is_asked_about_once() {
    let broker = Arc::new(EmbeddedBrowserBroker::default());
    let _studio = Studio::serve(broker.clone(), "ws-redirect", true, |request| match request["action"].as_str().unwrap() {
        "list" => json!({ "ok": true, "result": { "tabs": [{ "tabId": "t9", "url": "https://www.a.example/", "title": "A" }] } }),
        "open" => json!({ "ok": true, "result": { "tabId": "t9", "url": "https://www.a.example/" } }),
        _ => tabs_answer(request),
    });
    let store = ConsentStore::new();
    let ask = json!({ "openWebsites": "ask" });
    let host = Host { broker: &broker, settings: &|| ask.clone(), consents: Some(store.clone()) };
    bind_on(&broker, "run-redirect", "ws-redirect", true);
    let asked = Arc::new(Mutex::new(Vec::new()));
    let stop = Arc::new(AtomicBool::new(false));
    let person = {
        let (store, asked, stop) = (store.clone(), asked.clone(), stop.clone());
        thread::spawn(move || {
            while !stop.load(Ordering::Acquire) {
                for request in store.list(Some("ws-redirect")) {
                    let decision = if request.origin == "https://a.example" { "allow_once" } else { "block_once" };
                    asked.lock().unwrap().push(request.origin.clone());
                    store.decide(&request.id, decision, None).unwrap();
                }
                thread::park_timeout(Duration::from_millis(5));
            }
        })
    };
    let opened = execute_on(&host, &call("run-redirect", "ws-redirect", "browser_open", json!({ "url": "https://a.example/" })));
    assert_eq!(opened["ok"], true, "{opened}");
    let refused = execute_on(&host, &call("run-redirect", "ws-redirect", "browser_snapshot", json!({ "tabId": "t9" })));
    assert_eq!(
        refused,
        json!({ "ok": false, "error": "The person at the screen did not allow the agent's browser to open https://www.a.example." })
    );
    stop.store(true, Ordering::Release);
    person.join().unwrap();
    assert_eq!(*asked.lock().unwrap(), vec!["https://a.example".to_owned(), "https://www.a.example".to_owned()]);
    forget("run-redirect");
}
