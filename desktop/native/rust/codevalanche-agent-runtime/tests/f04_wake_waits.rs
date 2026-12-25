//! F04-D1: a wake-up its conversation holds (project paused, agent stopped by
//! its owner) is kept for as long as that lasts, past the undelivered bound.
use codevalanche_agent_runtime::wakes::{
    scheduler::{iso, Limits, Live, Outcome, Scheduler, WakePorts},
    tools::Features,
};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};

const HOUR: i64 = 60 * 60_000;

struct Ports {
    now: Cell<i64>,
    answer: Cell<Outcome>,
    saved: RefCell<Vec<Value>>,
    asked: Cell<usize>,
}
impl WakePorts for Ports {
    fn now(&self) -> i64 {
        self.now.get()
    }
    fn load(&self) -> Result<Vec<Value>, ()> {
        Ok(self.saved.borrow().clone())
    }
    fn persist(&self, entries: &[Value]) -> Result<(), ()> {
        *self.saved.borrow_mut() = entries.to_vec();
        Ok(())
    }
    fn deliver(&self, _: &Value, _: &str, _: &str) -> Outcome {
        self.asked.set(self.asked.get() + 1);
        self.answer.get()
    }
    fn is_live(&self, _: &Value) -> Live {
        Live::Live
    }
    fn stat_size(&self, _: &str) -> Option<u64> {
        None
    }
    fn read_range(&self, _: &str, _: u64, _: u64) -> Option<Vec<u8>> {
        None
    }
    fn process_alive(&self, _: i64) -> bool {
        false
    }
    fn resolve_path(&self, _: &str, _: &str) -> Option<String> {
        None
    }
    fn features(&self) -> Features {
        Features::read(|_| false)
    }
    fn new_id(&self, prefix: &str) -> String {
        format!("{prefix}_1")
    }
}

#[test]
fn f04_a_held_wake_outlives_a_long_pause_and_is_delivered_once_after_it() {
    let start = 1_800_000_000_000;
    let common = json!({"ownerKey":"k","workspaceId":"w","workspaceRoot":"/r","conversationId":"c","note":"n","createdAt":iso(start),"template":{}});
    let entry = |id: &str, extra: Value| {
        let mut entry = common.clone();
        entry["id"] = json!(id);
        entry.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        entry
    };
    let ports = Ports {
        now: Cell::new(start),
        answer: Cell::new(Outcome::Waits),
        saved: RefCell::new(vec![
            entry("wake_t", json!({"kind":"timer","dueAt":iso(start)})),
            entry("wake_m", json!({"kind":"monitor","monitor":{"target":{"kind":"process","pid":12},"expiresAt":iso(start + HOUR),"offset":0,"filter":null}})),
        ]),
        asked: Cell::new(0),
    };
    let mut scheduler = Scheduler::new(Limits::default());
    scheduler.resume(&ports);
    for hour in 0..72 {
        ports.now.set(start + hour * HOUR);
        scheduler.tick(&ports);
    }
    assert_eq!(ports.saved.borrow().len(), 2, "three days of pause drop nothing");
    // The first try after the hold does not go through: still not the end of it.
    ports.answer.set(Outcome::Retry);
    ports.now.set(ports.now.get() + HOUR);
    scheduler.tick(&ports);
    assert_eq!(ports.saved.borrow().len(), 2);
    ports.answer.set(Outcome::Delivered);
    ports.asked.set(0);
    for _ in 0..3 {
        ports.now.set(ports.now.get() + HOUR);
        scheduler.tick(&ports);
    }
    assert_eq!((ports.asked.get(), ports.saved.borrow().len()), (2, 0), "each once");
}
