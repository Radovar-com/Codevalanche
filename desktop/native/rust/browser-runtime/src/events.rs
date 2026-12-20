//! Event ownership continues while a page is idle between agent commands.
use crate::BrowserAuthority;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Condvar, Mutex,
};
pub(crate) struct EventPump {
    active: Mutex<bool>,
    wake: Condvar,
    stopping: AtomicBool,
    ready: AtomicBool,
}
impl EventPump {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(false),
            wake: Condvar::new(),
            stopping: AtomicBool::new(false),
            ready: AtomicBool::new(false),
        }
    }
    pub fn arm(&self) {
        *self.active.lock().unwrap_or_else(|p| p.into_inner()) = true;
        self.wake.notify_one();
    }
    pub fn ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }
    pub fn stop(&self) {
        let _active = self.active.lock().unwrap_or_else(|p| p.into_inner());
        self.stopping.store(true, Ordering::Release);
        self.wake.notify_all();
    }
}
pub(crate) fn start(authority: &Arc<BrowserAuthority>) {
    let weak = Arc::downgrade(authority);
    let control = authority.event_pump.clone();
    let started = std::thread::Builder::new()
        .name("browser-cdp-events".into())
        .spawn(move || loop {
            let mut active = control.active.lock().unwrap_or_else(|p| p.into_inner());
            while !*active && !control.stopping.load(Ordering::Acquire) {
                active = control.wake.wait(active).unwrap_or_else(|p| p.into_inner());
            }
            if control.stopping.load(Ordering::Acquire) {
                break;
            }
            drop(active);
            let Some(authority) = weak.upgrade() else {
                break;
            };
            authority.pump_idle_sessions();
            {
                let sessions = authority.sessions.lock().unwrap_or_else(|p| p.into_inner());
                if sessions.is_empty() {
                    *control.active.lock().unwrap_or_else(|p| p.into_inner()) = false;
                }
            }
            drop(authority);
            std::thread::sleep(std::time::Duration::from_millis(10));
        });
    authority
        .event_pump
        .ready
        .store(started.is_ok(), Ordering::Release);
}
