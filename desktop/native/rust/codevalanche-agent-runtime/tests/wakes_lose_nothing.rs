//! What an agent asked to be woken for reaches its conversation, or the agent
//! is told it will not: a store that cannot be read or written, an app closed
//! for days, and watched lines not delivered yet when it restarts.
use codevalanche_agent_runtime::wakes::{
    scheduler::{iso, Binding, Limits, Live, Outcome, Scheduler, WakePorts},
    tools::Features,
};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};

const START: i64 = 1_800_000_000_000;
const HOUR: i64 = 60 * 60_000;

struct Ports {
    now: Cell<i64>,
    answer: Cell<Outcome>,
    saved: RefCell<Vec<Value>>,
    /// The next loads and saves that fail.
    unreadable: Cell<usize>,
    unwritable: Cell<bool>,
    file: RefCell<String>,
    told: RefCell<Vec<String>>,
    ids: Cell<usize>,
}
impl Ports {
    fn new() -> Self {
        Self {
            now: Cell::new(START),
            answer: Cell::new(Outcome::Delivered),
            saved: RefCell::default(),
            unreadable: Cell::new(0),
            unwritable: Cell::new(false),
            file: RefCell::default(),
            told: RefCell::default(),
            ids: Cell::new(0),
        }
    }
    fn run(&self, scheduler: &mut Scheduler, ms: i64) {
        let end = self.now.get() + ms;
        while self.now.get() < end {
            self.now.set(self.now.get() + 1_000);
            scheduler.tick(self);
        }
    }
    fn times_told(&self, line: &str) -> usize {
        self.told
            .borrow()
            .iter()
            .map(|text| text.matches(line).count())
            .sum()
    }
}
impl WakePorts for Ports {
    fn now(&self) -> i64 {
        self.now.get()
    }
    fn load(&self) -> Result<Vec<Value>, ()> {
        if self.unreadable.get() > 0 {
            self.unreadable.set(self.unreadable.get() - 1);
            return Err(());
        }
        Ok(self.saved.borrow().clone())
    }
    fn persist(&self, entries: &[Value]) -> Result<(), ()> {
        if self.unwritable.get() {
            return Err(());
        }
        *self.saved.borrow_mut() = entries.to_vec();
        Ok(())
    }
    fn deliver(&self, _: &Value, text: &str, _: &str) -> Outcome {
        if self.answer.get() == Outcome::Delivered {
            self.told.borrow_mut().push(text.to_owned());
        }
        self.answer.get()
    }
    fn is_live(&self, _: &Value) -> Live {
        Live::Live
    }
    fn stat_size(&self, _: &str) -> Option<u64> {
        Some(self.file.borrow().len() as u64)
    }
    fn read_range(&self, _: &str, start: u64, end: u64) -> Option<Vec<u8>> {
        Some(self.file.borrow().as_bytes()[start as usize..end as usize].to_vec())
    }
    fn process_alive(&self, _: i64) -> bool {
        true
    }
    fn resolve_path(&self, _: &str, file: &str) -> Option<String> {
        Some(file.to_owned())
    }
    fn features(&self) -> Features {
        Features::read(|_| false)
    }
    fn new_id(&self, prefix: &str) -> String {
        self.ids.set(self.ids.get() + 1);
        format!("{prefix}_{}", self.ids.get())
    }
}
fn binding() -> Binding {
    Binding {
        owner_key: "k".into(),
        workspace_id: "w".into(),
        workspace_root: "/r".into(),
        conversation_id: "c".into(),
    }
}
fn wake_after(scheduler: &mut Scheduler, ports: &Ports, reason: &str) -> Value {
    scheduler.schedule_timer(
        ports,
        &binding(),
        &json!({}),
        json!({"delaySeconds":600,"reason":reason})
            .as_object()
            .unwrap(),
    )
}
fn watch(scheduler: &mut Scheduler, ports: &Ports) -> Value {
    scheduler.start_monitor(
        ports,
        &binding(),
        &json!({}),
        json!({"file":"build.log","reason":"watch the build"})
            .as_object()
            .unwrap(),
    )
}

#[test]
fn a_store_that_cannot_be_read_for_a_moment_never_erases_the_wake_ups_in_it() {
    let ports = Ports::new();
    assert_eq!(
        wake_after(&mut Scheduler::new(Limits::default()), &ports, "first")["ok"],
        true
    );
    // The app restarts and cannot read the file yet; an agent asks for another.
    ports.unreadable.set(2);
    let mut scheduler = Scheduler::new(Limits::default());
    let answer = wake_after(&mut scheduler, &ports, "second");
    assert_eq!(
        ports
            .saved
            .borrow()
            .iter()
            .filter(|e| e["note"] == "first")
            .count(),
        1,
        "the saved one is still there"
    );
    assert_eq!(answer["ok"], false, "and the agent is told: {answer}");
    // The next beat reads it; each fires once.
    scheduler.resume(&ports);
    assert_eq!(wake_after(&mut scheduler, &ports, "second")["ok"], true);
    ports.run(&mut scheduler, HOUR);
    assert_eq!(
        (
            ports.times_told("Your reason: first"),
            ports.times_told("Your reason: second")
        ),
        (1, 1)
    );
}

#[test]
fn an_unreadable_store_is_not_listed_as_no_wake_ups() {
    let ports = Ports::new();
    wake_after(&mut Scheduler::new(Limits::default()), &ports, "first");
    ports.unreadable.set(4);
    let mut scheduler = Scheduler::new(Limits::default());
    assert_eq!(scheduler.list(&ports, &binding())["ok"], false);
    assert_eq!(
        scheduler.cancel(&ports, &binding(), Some(&json!("wake_1")))["ok"],
        false
    );
    assert_eq!(
        scheduler.list(&ports, &binding())["result"]["pending"]
            .as_array()
            .map(Vec::len),
        Some(1)
    );
}

#[test]
fn a_wake_up_that_could_not_be_saved_is_not_confirmed() {
    let ports = Ports::new();
    let mut scheduler = Scheduler::new(Limits::default());
    ports.unwritable.set(true);
    let (timer, monitor) = (
        wake_after(&mut scheduler, &ports, "first"),
        watch(&mut scheduler, &ports),
    );
    assert_eq!(
        (&timer["ok"], &monitor["ok"]),
        (&json!(false), &json!(false)),
        "{timer} {monitor}"
    );
    ports.run(&mut scheduler, HOUR);
    assert!(
        ports.told.borrow().is_empty(),
        "a refused one does not fire either"
    );
    // Asked again once the disk is back: kept over a restart, fired once.
    ports.unwritable.set(false);
    assert_eq!(wake_after(&mut scheduler, &ports, "first")["ok"], true);
    let mut scheduler = Scheduler::new(Limits::default());
    scheduler.resume(&ports);
    ports.run(&mut scheduler, HOUR);
    assert_eq!(ports.times_told("Your reason: first"), 1);
}

#[test]
fn a_cancel_that_could_not_be_saved_is_not_confirmed() {
    let ports = Ports::new();
    let mut scheduler = Scheduler::new(Limits::default());
    let id = wake_after(&mut scheduler, &ports, "first")["result"]["id"].clone();
    ports.unwritable.set(true);
    assert_eq!(scheduler.cancel(&ports, &binding(), Some(&id))["ok"], false);
    ports.unwritable.set(false);
    assert_eq!(scheduler.cancel(&ports, &binding(), Some(&id))["ok"], true);
    let mut scheduler = Scheduler::new(Limits::default());
    scheduler.resume(&ports);
    ports.run(&mut scheduler, HOUR);
    assert!(ports.told.borrow().is_empty());
}

#[test]
fn a_wake_up_due_while_the_app_was_closed_for_days_survives_a_first_try_that_fails() {
    let ports = Ports::new();
    let mut scheduler = Scheduler::new(Limits::default());
    wake_after(&mut scheduler, &ports, "after the weekend");
    watch(&mut scheduler, &ports);
    // Closed for three days; the project's drive is there a little after the app.
    ports.now.set(START + 72 * HOUR);
    ports.answer.set(Outcome::Retry);
    let mut scheduler = Scheduler::new(Limits::default());
    scheduler.resume(&ports);
    ports.run(&mut scheduler, 2 * 60_000);
    assert_eq!(
        ports.saved.borrow().len(),
        2,
        "one failed try is not a day of them"
    );
    // Asleep for two more days in the middle of trying: the same.
    ports.now.set(ports.now.get() + 48 * HOUR);
    ports.run(&mut scheduler, 60_000);
    assert_eq!(ports.saved.borrow().len(), 2);
    ports.answer.set(Outcome::Delivered);
    ports.run(&mut scheduler, HOUR);
    assert_eq!(ports.times_told("Your reason: after the weekend"), 1);
    assert_eq!(ports.times_told("reached its time limit"), 1);
    assert!(ports.saved.borrow().is_empty());
}

#[test]
fn a_wake_up_that_really_fails_for_a_day_still_ends() {
    let ports = Ports::new();
    let mut scheduler = Scheduler::new(Limits::default());
    wake_after(&mut scheduler, &ports, "first");
    ports.answer.set(Outcome::Retry);
    ports.run(&mut scheduler, 23 * HOUR);
    assert_eq!(ports.saved.borrow().len(), 1);
    ports.run(&mut scheduler, 2 * HOUR);
    assert!(ports.saved.borrow().is_empty());
}

#[test]
fn watched_lines_not_delivered_yet_are_told_once_after_a_restart() {
    // Held (a pause) or just waiting for the spacing between two wakes.
    for held in [true, false] {
        let ports = Ports::new();
        let mut scheduler = Scheduler::new(Limits::default());
        assert_eq!(watch(&mut scheduler, &ports)["ok"], true);
        ports.file.borrow_mut().push_str("line one\n");
        ports.run(&mut scheduler, 5_000);
        assert_eq!(ports.times_told("line one"), 1);
        if held {
            ports.answer.set(Outcome::Waits);
        }
        ports.file.borrow_mut().push_str("BUILD FAILED\nhalf a li");
        ports.run(&mut scheduler, 5_000);
        assert_eq!(ports.times_told("BUILD FAILED"), 0);

        // The app restarts before it could tell them.
        let mut scheduler = Scheduler::new(Limits::default());
        scheduler.resume(&ports);
        ports.answer.set(Outcome::Delivered);
        ports.file.borrow_mut().push_str("ne\n");
        ports.run(&mut scheduler, 120_000);
        assert_eq!(ports.times_told("BUILD FAILED"), 1, "held: {held}");
        assert_eq!(
            ports.times_told("half a line"),
            1,
            "a line read in halves is whole"
        );
        assert_eq!(
            ports.times_told("line one"),
            1,
            "nothing told is told again"
        );
        // And once more: a second restart finds nothing owed.
        let mut scheduler = Scheduler::new(Limits::default());
        scheduler.resume(&ports);
        ports.run(&mut scheduler, 120_000);
        assert_eq!(ports.times_told("BUILD FAILED"), 1);
        assert_eq!(
            ports.saved.borrow()[0]["monitor"]["expiresAt"],
            json!(iso(START + 24 * HOUR))
        );
    }
}

#[test]
fn a_rotated_file_is_followed_from_its_start() {
    let ports = Ports::new();
    let mut scheduler = Scheduler::new(Limits::default());
    ports
        .file
        .borrow_mut()
        .push_str("an old and rather long line\n");
    watch(&mut scheduler, &ports);
    *ports.file.borrow_mut() = "fresh\n".into();
    ports.run(&mut scheduler, 60_000);
    assert_eq!(ports.times_told("fresh"), 1);
    let mut scheduler = Scheduler::new(Limits::default());
    scheduler.resume(&ports);
    ports.run(&mut scheduler, 60_000);
    assert_eq!(ports.times_told("fresh"), 1);
}
