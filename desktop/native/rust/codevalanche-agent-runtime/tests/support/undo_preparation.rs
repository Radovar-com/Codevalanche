//! Copies for Undo are made one project at a time and never compete with the app.
use super::*;
use std::{sync::Condvar, thread::{self, ThreadId}, time::{Duration, Instant}};

/// Which threads asked whether they may work now, and whether their priority was low.
#[derive(Default)]
pub struct Asked {
    held: Mutex<bool>,
    calls: Mutex<Vec<(ThreadId, bool)>>,
    changed: Condvar,
}
impl Asked {
    pub fn ask(&self) {
        self.calls.lock().unwrap().push((thread::current().id(), low_priority()));
        self.changed.notify_all();
        drop(self.changed.wait_while(self.held.lock().unwrap(), |held| *held).unwrap());
    }
    fn hold(&self, held: bool) {
        *self.held.lock().unwrap() = held;
        self.changed.notify_all();
    }
    /// Whether `done` became true of the calls within `limit`.
    pub fn within(&self, limit: Duration, done: impl Fn(&[(ThreadId, bool)]) -> bool) -> bool {
        done(&self.changed.wait_timeout_while(self.calls.lock().unwrap(), limit, |calls| !done(calls)).unwrap().0)
    }
}
fn threads(calls: &[(ThreadId, bool)]) -> usize {
    calls.iter().map(|(id, _)| *id).collect::<std::collections::HashSet<_>>().len()
}

#[cfg(target_os = "linux")]
fn low_priority() -> bool {
    let stat = std::fs::read_to_string("/proc/thread-self/stat").unwrap();
    // The name, in parentheses, may hold anything; the nice value is the 19th field.
    stat[stat.rfind(')').unwrap() + 1..].split_whitespace().nth(16).unwrap().parse::<i32>().unwrap() > 0
}
#[cfg(windows)]
fn low_priority() -> bool {
    use windows_sys::Win32::System::Threading::{GetCurrentThread, GetThreadPriority};
    // SAFETY: the pseudo-handle of the calling thread.
    unsafe { GetThreadPriority(GetCurrentThread()) < 0 }
}
#[cfg(not(any(windows, target_os = "linux")))]
fn low_priority() -> bool {
    true
}

pub fn until(what: &str, done: impl Fn() -> bool) {
    let limit = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < limit, "{what}");
        thread::park_timeout(Duration::from_millis(10));
    }
}

#[test]
fn undo_is_prepared_for_one_project_at_a_time_and_at_a_low_priority() {
    let (_t, c, first) = fixture();
    let second = registry::handle(&c, "POST", None, &BTreeMap::new(), &json!({"name":"Second"})).unwrap()["workspace"].clone();
    let owner = Arc::new(Owners::default());
    let runtime = runtime(owner.clone());
    owner.preparing.hold(true);
    for project in [&first, &second] {
        let root = c.root(project).unwrap();
        (0..20).for_each(|n| std::fs::write(root.join(format!("{n}.txt")), format!("{n} of {}", project["id"])).unwrap());
        assert_eq!(runtime.dispatch(&c, request(project, "POST", "agent-turns", json!({"action":"prepare"}))).status, 202);
    }
    assert!(owner.preparing.within(Duration::from_secs(20), |calls| threads(calls) > 0), "nothing was prepared");
    assert!(!owner.preparing.within(Duration::from_millis(500), |calls| threads(calls) > 1), "the second project did not wait for the first");
    owner.preparing.hold(false);
    let whole = || std::fs::read_dir(c.profile_dir.join("agent-turns")).map_or(0, |states| {
        states.filter(|state| std::fs::read_to_string(state.as_ref().unwrap().path().join("prepared")).is_ok_and(|mark| mark.ends_with(" whole"))).count()
    });
    until("both projects were not prepared", || whole() == 2);
    let calls = owner.preparing.calls.lock().unwrap();
    assert!(calls.len() > 40 && calls.iter().all(|(_, low)| *low), "a thread kept the app's priority");
}
