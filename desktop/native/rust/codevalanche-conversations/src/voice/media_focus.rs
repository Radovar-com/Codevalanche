//! The desktop enables this only in its Windows entry point. The page can
//! lease focus, never pick a process or specify a volume. The mixer lives
//! across application exits, so release also has to work on a broken pipe.
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex,
    },
    time::{Duration, Instant},
};

mod mixer;

const SWITCH: &str = "--voice-media-focus";
const EXPIRE: Duration = Duration::from_secs(8);
static ENABLED: AtomicBool = AtomicBool::new(false);
static BROKER: Mutex<Broker> = Mutex::new(Broker {
    child: None,
    leases: BTreeMap::new(),
});

/// Called before single-instance handling. No profiles, webviews or services.
pub fn dispatch() -> bool {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new(SWITCH)) {
        if std::env::var_os("CODEVALANCHE_TEST_MODE").is_none() {
            worker();
        }
        return true;
    }
    ENABLED.store(
        std::env::var_os("CODEVALANCHE_TEST_MODE").is_none(),
        Ordering::Release,
    );
    false
}

#[derive(Default)]
struct Broker {
    child: Option<Child>,
    leases: BTreeMap<(String, String, String), (Instant, bool)>,
}
impl Broker {
    fn update(&mut self, key: (String, String, String), on: bool, now: Instant) -> bool {
        self.leases
            .retain(|_, (time, _)| now.duration_since(*time) < EXPIRE);
        // Keep a short tombstone: a late renewal cannot reopen a stopped session.
        if self.leases.len() < 64 || self.leases.contains_key(&key) {
            let lease = self.leases.entry(key).or_insert((now, on));
            if lease.1 {
                *lease = (now, on);
            }
        }
        self.leases.values().any(|(_, active)| *active)
    }
    fn signal(&mut self, active: bool) -> bool {
        if self
            .child
            .as_mut()
            .is_some_and(|c| !matches!(c.try_wait(), Ok(None)))
        {
            self.child = None;
        }
        if active && self.child.is_none() {
            let Ok(exe) = std::env::current_exe() else {
                return false;
            };
            let mut command = Command::new(exe);
            command
                .arg(SWITCH)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            // Outside the app's kill-on-close Job on purpose: when the app
            // exits or crashes, the broken pipe is what tells the mixer to
            // give every other program its volume back, so it must outlive us
            // long enough to do that (`worker`, then `mixer::run`).
            self.child =
                codevalanche_process_supervisor::windows_process::spawn_outliving_owner(&mut command).ok();
        }
        let Some(child) = self.child.as_mut() else {
            return !active;
        };
        child
            .stdin
            .as_mut()
            .is_some_and(|pipe| pipe.write_all(&[active as u8]).is_ok())
    }
}

pub(super) fn set(ctx: &crate::Context, session: &str, active: bool) -> bool {
    if !ENABLED.load(Ordering::Acquire) {
        return false;
    }
    let mut broker = BROKER
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let owner = &ctx.projects;
    let any = broker.update(
        (
            owner.tenant_id.clone(),
            owner.owner_id.clone(),
            session.to_owned(),
        ),
        active,
        Instant::now(),
    );
    broker.signal(any)
}

fn worker() {
    let (tx, rx) = mpsc::sync_channel(4);
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        let mut byte = [0];
        while input.read_exact(&mut byte).is_ok() {
            if byte[0] > 1 || tx.send(byte[0] == 1).is_err() {
                break;
            }
        }
    });
    if rx.recv_timeout(EXPIRE) != Ok(true) {
        return;
    }
    mixer::run(rx);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn separate_windows_late_renewals_and_lost_pages() {
        let mut b = Broker::default();
        let now = Instant::now();
        let key = |n: &str| ("tenant".into(), "actor".into(), n.to_owned());
        assert!(b.update(key("a"), true, now));
        assert!(b.update(key("b"), true, now));
        assert!(b.update(key("a"), false, now));
        assert!(!b.update(key("b"), false, now));
        assert!(!b.update(key("a"), true, now));
        assert!(b.update(key("c"), true, now));
        assert!(!b.update(key("b"), false, now + EXPIRE));
    }
}
