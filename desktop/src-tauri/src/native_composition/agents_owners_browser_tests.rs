//! The broker replays the incumbent's scenarios (fixture recorded by
//! `scripts/fn3/workspace-owners-oracle.mts`) and keeps Node's bounds.
use super::*;
use std::{thread, time::Duration};

const W: &str = "ws_oracle";

fn fixture() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/fn3-agent-runtime/workspace_owners/node.json");
    serde_json::from_slice(&std::fs::read(path).expect("oracle fixture")).unwrap()
}
fn list() -> Value {
    json!({ "action": "list" })
}
fn settle_threads() {
    thread::sleep(Duration::from_millis(60));
}
/// Command ids are random: named by order of appearance, as the oracle does.
struct Names(Vec<String>);
impl Names {
    fn name(&mut self, value: Value) -> Value {
        match value {
            Value::Object(map) => Value::Object(
                map.into_iter()
                    .map(|(k, v)| {
                        let v = match (&*k, &v) {
                            ("id", Value::String(id)) if id.len() == 36 => {
                                if !self.0.contains(id) {
                                    self.0.push(id.clone());
                                }
                                json!(format!("cmd-{}", self.0.iter().position(|x| x == id).unwrap() + 1))
                            }
                            _ => self.name(v),
                        };
                        (k, v)
                    })
                    .collect(),
            ),
            Value::Array(items) => Value::Array(items.into_iter().map(|v| self.name(v)).collect()),
            other => other,
        }
    }
    fn id(&self, n: usize) -> String {
        self.0[n - 1].clone()
    }
}
fn ask(b: &EmbeddedBrowserBroker, client: &str, wait: u64) -> Value {
    json!(b.wait(W, client, wait, &AtomicBool::new(false)))
}

#[test]
fn a_posted_answer_keeps_a_picture_only_on_a_screenshot() {
    for case in fixture()["answers"].as_array().unwrap() {
        assert_eq!(read_answer(&case["request"], &case["response"]), case["answer"], "{case}");
    }
}

#[test]
fn an_already_disconnected_ask_does_not_claim_a_queued_command() {
    let broker = EmbeddedBrowserBroker::default();
    broker.register(W, "c1", true);
    let id = "fixture-command";
    broker.lock().commands.push(Command {
        id: id.into(),
        workspace_id: W.into(),
        run_id: "fixture-run".into(),
        request: list(),
        client_id: "c1".into(),
        created_at: Instant::now(),
        claimed_at: None,
        started: false,
    });

    let old = AtomicBool::new(true);
    assert_eq!(broker.wait(W, "other-client", 25_000, &old), None);
    assert_eq!(broker.wait(W, "c1", 25_000, &old), Some(Vec::new()));
    {
        let state = broker.lock();
        assert!(state.commands[0].claimed_at.is_none());
        assert!(!state.commands[0].started);
        assert!(state.clients[W].last_asked_at.is_none());
        assert!(state.settled.is_empty());
    }

    assert_eq!(
        ask(&broker, "c1", 0),
        json!([{ "id": id, "workspaceId": W, "runId": "fixture-run", "request": list() }])
    );
    assert!(!broker.begin(W, "other-client", id));
    assert!(broker.begin(W, "c1", id));
    assert!(!broker.begin(W, "c1", id));
    let result = json!({"ok":true,"result":{"done":true}});
    assert!(broker.complete(W, "c1", id, &result));
    assert!(!broker.complete(W, "c1", id, &result));
    assert_eq!(broker.lock().settled.get(id), Some(&result));
}

#[test]
fn an_untaken_command_answers_unavailable_or_busy_and_a_taken_one_times_out() {
    let b = Arc::new(EmbeddedBrowserBroker::with_bounds(Duration::from_millis(150), Duration::from_millis(400)));
    b.register(W, "c1", true);
    let queue = |b: &Arc<EmbeddedBrowserBroker>| {
        let b = b.clone();
        thread::spawn(move || b.request(W, "run", list(), &AtomicBool::new(false)))
    };
    // Two queued; the Studio's one ask after both takes only the first and
    // then works on it: the second was asked past, so the Studio is busy.
    let first = queue(&b);
    settle_threads();
    let second = queue(&b);
    settle_threads();
    assert_eq!(ask(&b, "c1", 0).as_array().unwrap().len(), 1);
    assert_eq!(second.join().unwrap(), json!({"ok":false,"error":"embedded_browser_busy"}));
    assert_eq!(first.join().unwrap(), json!({"ok":false,"error":"embedded_browser_action_timeout"}));
    // Nobody asked since it was queued: the Studio is not serving the project.
    assert_eq!(queue(&b).join().unwrap(), json!({"ok":false,"error":"embedded_browser_unavailable"}));
    assert!(b.lock().commands.is_empty() && b.lock().settled.is_empty());
}

#[test]
fn stop_retires_a_command_not_yet_begun_and_waits_for_a_begun_one() {
    let b = Arc::new(EmbeddedBrowserBroker::with_bounds(Duration::from_secs(30), Duration::from_millis(150)));
    b.register(W, "c1", true);
    assert_eq!(b.request(W, "run", list(), &AtomicBool::new(true)), json!({"ok":false,"error":"embedded_browser_run_cancelled"}));
    let stop = Arc::new(AtomicBool::new(false));
    let queued = {
        let (b, stop) = (b.clone(), stop.clone());
        thread::spawn(move || b.request(W, "run", list(), &stop))
    };
    settle_threads();
    stop.store(true, Ordering::Release);
    assert_eq!(queued.join().unwrap(), json!({"ok":false,"error":"embedded_browser_run_cancelled"}));
    let stop = Arc::new(AtomicBool::new(false));
    let begun = {
        let (b, stop) = (b.clone(), stop.clone());
        thread::spawn(move || b.request(W, "run", list(), &stop))
    };
    settle_threads();
    let taken = ask(&b, "c1", 0);
    let id = taken[0]["id"].as_str().unwrap().to_owned();
    assert!(b.begin(W, "c1", &id));
    stop.store(true, Ordering::Release);
    settle_threads();
    // The begun action owns the command until its answer.
    assert!(b.complete(W, "c1", &id, &json!({"ok":true,"result":{"done":true}})));
    assert_eq!(begun.join().unwrap(), json!({"ok":true,"result":{"done":true}}));
}

#[test]
fn the_queue_is_bounded_and_needs_a_registered_client() {
    let b = Arc::new(EmbeddedBrowserBroker::default());
    assert_eq!(b.request(W, "run", list(), &AtomicBool::new(false)), json!({"ok":false,"error":"embedded_browser_unavailable"}));
    b.register(W, "c1", true);
    let stop = Arc::new(AtomicBool::new(false));
    let waiting: Vec<_> = (0..MAX_COMMANDS)
        .map(|_| {
            let (b, stop) = (b.clone(), stop.clone());
            thread::spawn(move || b.request(W, "run", list(), &stop))
        })
        .collect();
    while b.lock().commands.len() < MAX_COMMANDS {
        thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(b.request(W, "run", list(), &AtomicBool::new(false)), json!({"ok":false,"error":"embedded_browser_busy"}));
    stop.store(true, Ordering::Release);
    for thread in waiting {
        assert_eq!(thread.join().unwrap()["error"], "embedded_browser_run_cancelled");
    }
}
