//! Replays the "broker" steps of tests/fixtures/fn3-agent-runtime/workspace_owners/node.json: how the
//! Studio takes an agent's browser commands one by one, and what each side is told.
use super::*;
use std::sync::mpsc::{channel, Receiver};

struct Replay {
    broker: Arc<EmbeddedBrowserBroker>,
    queued: Receiver<()>,
    names: Names,
    steps: std::vec::IntoIter<Value>,
}
impl Replay {
    fn new() -> Self {
        let broker = Arc::new(EmbeddedBrowserBroker::default());
        let (told, queued) = channel();
        let told = Mutex::new(told);
        broker.on_queued(move || told.lock().unwrap().send(()).unwrap());
        let steps = fixture()["broker"].as_array().unwrap().clone().into_iter();
        Self { broker, queued, names: Names(vec![]), steps }
    }
    /// The next recorded step has this name and this answer.
    fn step(&mut self, name: &str, answer: Value) {
        let recorded = self.steps.next().unwrap();
        assert_eq!(recorded["step"], name);
        assert_eq!(self.names.name(answer), recorded["answer"], "{name}");
    }
    /// A run asks for the list of tabs; back once the command is in the queue, with its id named.
    fn queue(&mut self, run: &'static str) -> thread::JoinHandle<Value> {
        let broker = self.broker.clone();
        let asked = thread::spawn(move || broker.request(W, run, list(), &AtomicBool::new(false)));
        self.queued.recv_timeout(Duration::from_secs(10)).unwrap();
        let ids: Vec<_> = self.broker.lock().commands.iter().map(|command| json!({"id": command.id})).collect();
        self.names.name(json!(ids));
        asked
    }
    /// The Studio's ask that is held until something happens; back once it is held.
    fn held(&self, client: &'static str, stop: &Arc<AtomicBool>) -> thread::JoinHandle<Value> {
        let (broker, stop) = (self.broker.clone(), stop.clone());
        let ask = thread::spawn(move || json!(broker.wait(W, client, 20_000, &stop)));
        assert!(self.broker.wait_for_waiter_for_testing(W, client, Duration::from_secs(10)));
        ask
    }
}

#[test]
fn every_frozen_step_of_the_browser_queue_is_answered_the_same() {
    let mut r = Replay::new();
    let b = r.broker.clone();
    let on = Arc::new(AtomicBool::new(false));
    b.register(W, "c1", true);
    r.step("wait other client", ask(&b, "c2", 0));
    r.step("wait empty", ask(&b, "c1", 0));
    let (first, second) = (r.queue("run-1"), r.queue("run-1"));
    let (one, two) = (r.names.id(1), r.names.id(2));
    let tabs = json!({"ok": true, "result": {"tabs": []}});
    r.step("take one of two", ask(&b, "c1", 0));
    r.step("begin other client", json!(b.begin(W, "c2", &one)));
    r.step("begin unknown", json!(b.begin(W, "c1", "unknown")));
    r.step("begin unclaimed", json!(b.begin(W, "c1", &two)));
    r.step("complete unclaimed", json!(b.complete(W, "c1", &two, &tabs)));
    r.step("begin", json!(b.begin(W, "c1", &one)));
    r.step("begin again", json!(b.begin(W, "c1", &one)));
    r.step("complete", json!(b.complete(W, "c1", &one, &tabs)));
    r.step("first answer", first.join().unwrap());
    r.step("complete again", json!(b.complete(W, "c1", &one, &tabs)));
    r.step("take second", ask(&b, "c1", 0));
    r.step("complete without begin", json!(b.complete(W, "c1", &two, &json!({"ok": false, "error": "boom"}))));
    r.step("second answer", second.join().unwrap());

    let third = r.queue("run-1");
    b.unregister(W, "c1");
    r.step("answer after unregister", third.join().unwrap());
    r.step("wait after unregister", ask(&b, "c1", 0));

    b.register(W, "c1", true);
    let replaced = r.held("c1", &on);
    b.register(W, "c2", true);
    r.step("replaced client", replaced.join().unwrap());

    let held = r.held("c2", &on);
    let fourth = r.queue("run-2");
    r.step("held ask takes the queued command", held.join().unwrap());
    let page = json!({"ok": true, "result": {"tabs": [{"tabId": "t", "url": "https://a.example/"}]}});
    assert!(b.complete(W, "c2", &r.names.id(4), &page));
    r.step("fourth answer", fourth.join().unwrap());

    let stop = Arc::new(AtomicBool::new(false));
    let older = r.held("c2", &on);
    let newer = r.held("c2", &stop);
    r.step("older ask after takeover", older.join().unwrap());
    stop.store(true, Ordering::Release);
    r.step("newer ask after cancel", newer.join().unwrap());
    r.step("short ask times out empty", ask(&b, "c2", 30));
    let held = r.held("c2", &on);
    b.unregister(W, "c2");
    r.step("held ask after unregister", held.join().unwrap());
    assert!(r.steps.next().is_none());
}
