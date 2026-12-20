//! Wake-only bridge. A stored entry is never an instruction or execution claim.
use crate::sidecar_supervisor::{
    automation_clock::{ClockAction, ClockAlarm, ClockDocument, ClockStore},
    demand::{DemandPhase, NodeDemand},
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub type ClockReader = Arc<dyn Fn() -> (i64, String) + Send + Sync>;
pub type Reconcile = Arc<dyn Fn() -> Result<ClockDocument, String> + Send + Sync>;
static ROOTS: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
pub fn register_root(origin: &str, root: &Path) {
    if let Ok(mut roots) = ROOTS.get_or_init(Default::default).lock() {
        roots.insert(origin.into(), root.into());
    }
}
/// The Node clock is retired; native automation composition owns scheduling.
pub fn enabled(_clock: Option<&str>, _demand: Option<&str>) -> bool {
    false
}

#[cfg(test)]
mod retirement_tests {
    #[test]
    fn retired_node_clock_cannot_be_reenabled_by_legacy_flags() {
        assert!(!super::enabled(Some("rust"), Some("1")));
    }
}
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|v| v.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}
/// Read the OS zone identity, not its current UTC offset (DST is already in UTC deadlines).
pub fn zone_stamp() -> String {
    let mut stamp = std::env::var("TZ").unwrap_or_default();
    #[cfg(unix)]
    {
        for path in ["/etc/localtime", "/etc/timezone"] {
            stamp.push_str(&format!(
                "|{:?}|{:?}",
                std::fs::read_link(path).ok(),
                std::fs::metadata(path).ok().and_then(|v| v.modified().ok())
            ));
        }
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Registry::{
            RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ,
        };
        let key: Vec<u16> = "SYSTEM\\CurrentControlSet\\Control\\TimeZoneInformation\0"
            .encode_utf16()
            .collect();
        let name: Vec<u16> = "TimeZoneKeyName\0".encode_utf16().collect();
        let mut buffer = [0u16; 256];
        let mut bytes = std::mem::size_of_val(&buffer) as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                key.as_ptr(),
                name.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buffer.as_mut_ptr().cast(),
                &mut bytes,
            )
        };
        stamp.push_str(&format!("|{status}|{}", String::from_utf16_lossy(&buffer)));
    }
    stamp
}
struct AlarmState {
    alarm: Option<ClockAlarm>,
    anchored: Instant,
}
pub struct NativeAutomationClock {
    store: ClockStore,
    reconcile: Reconcile,
    read_clock: ClockReader,
    state: Mutex<AlarmState>,
    refresh_gate: Mutex<()>,
    started: AtomicBool,
}
impl NativeAutomationClock {
    pub fn new(store: ClockStore, reconcile: Reconcile) -> Arc<Self> {
        Self::with_clock(store, reconcile, Arc::new(|| (now_ms(), zone_stamp())))
    }
    pub fn with_clock(
        store: ClockStore,
        reconcile: Reconcile,
        read_clock: ClockReader,
    ) -> Arc<Self> {
        let document = store.read().ok();
        let (wall, zone) = read_clock();
        Arc::new(Self {
            store,
            reconcile,
            read_clock,
            state: Mutex::new(AlarmState {
                alarm: document.map(|doc| ClockAlarm::new(doc, wall, zone)),
                anchored: Instant::now(),
            }),
            refresh_gate: Mutex::new(()),
            started: AtomicBool::new(false),
        })
    }
    /// A failed/lost response or failed durable publication keeps the prior list.
    pub fn refresh(&self) -> Result<ClockDocument, String> {
        let _gate = self
            .refresh_gate
            .lock()
            .map_err(|_| "automation_clock_unavailable")?;
        let (wall, zone) = (self.read_clock)();
        let anchored = Instant::now();
        let unchanged = || {
            let (current_wall, current_zone) = (self.read_clock)();
            current_zone == zone
                && (current_wall - wall - anchored.elapsed().as_millis() as i64).unsigned_abs()
                    <= 2_000
        };
        let doc = (self.reconcile)()?;
        doc.validate()?;
        if !unchanged() {
            return Err("automation_clock_epoch_changed".into());
        }
        self.store.replace(&doc)?;
        if !unchanged() {
            return Err("automation_clock_epoch_changed".into());
        }
        let mut state = self
            .state
            .lock()
            .map_err(|_| "automation_clock_unavailable")?;
        state.alarm = Some(ClockAlarm::new(doc.clone(), wall, zone));
        state.anchored = anchored;
        Ok(doc)
    }
    fn action(&self) -> ClockAction {
        let (wall, zone) = (self.read_clock)();
        self.state
            .lock()
            .ok()
            .and_then(|state| {
                state.alarm.as_ref().map(|alarm| {
                    alarm.action(
                        wall,
                        state.anchored.elapsed().as_millis().min(i64::MAX as u128) as i64,
                        &zone,
                    )
                })
            })
            .unwrap_or(ClockAction::Reconcile)
    }
    /// Apply coverage only to the exact census counts and only after durable handoff.
    pub fn cover(doc: &ClockDocument, node: &mut Value, workers: &Value, now: i64) -> bool {
        if workers.as_object().map(|row| row.len()) != Some(7)
            || workers["schema"] != "codevalanche.update-idle@1"
            || workers["status"] != "idle"
            || [
                "liveWorkers",
                "unknownWorkers",
                "runnableQueues",
                "unknownSources",
            ]
            .iter()
            .any(|key| workers[*key] != 0)
            || workers["pausedQueues"].as_u64().is_none()
        {
            return false;
        }
        if doc.wake_at_ms().is_some_and(|at| at <= now)
            || node["scheduledAutomations"].as_u64() != Some(doc.scheduled_automations)
            || node["pendingWakes"].as_u64() != Some(doc.pending_wakes)
        {
            return false;
        }
        if !node["unknownSources"].as_array().is_some_and(Vec::is_empty) {
            return false;
        }
        node["scheduledAutomations"] = json!(0);
        node["pendingWakes"] = json!(0);
        if node["backgroundInFlight"] == false
            && node["activeMonitors"] == 0
            && node["status"] == "busy"
        {
            node["status"] = json!("idle");
        }
        true
    }
    pub fn start(
        self: &Arc<Self>,
        demand: Weak<NodeDemand>,
        poll: Duration,
        initial: Duration,
    ) -> Result<(), String> {
        if self.started.swap(true, Ordering::AcqRel) {
            return Err("automation_clock_already_started".into());
        }
        let clock = self.clone();
        thread::Builder::new()
            .name("codevalanche-automation-clock".into())
            .spawn(move || {
                let mut next_attempt = Instant::now() + initial;
                let mut initialize = true;
                let mut first_attempt = true;
                let mut failures = 0u32;
                loop {
                    thread::sleep(poll);
                    let Some(demand) = demand.upgrade() else {
                        break;
                    };
                    if demand.phase() == DemandPhase::Stopped {
                        break;
                    }
                    let action = clock.action();
                    if Instant::now() < next_attempt
                        && !(first_attempt && matches!(action, ClockAction::WakeFor(_)))
                    {
                        continue;
                    }
                    if action == ClockAction::Wait && !initialize {
                        continue;
                    }
                    first_attempt = false;
                    // A retry rides a background lease: a broken reconcile can neither wake
                    // Node nor extend its idle window. A due term still wakes it.
                    let retrying = failures > 0 && !matches!(action, ClockAction::WakeFor(_));
                    // No clock mutex is held while admission may wait for the sleep fence.
                    let result = (|| {
                        let _lease = if retrying {
                            demand.acquire_background()?
                        } else {
                            demand.acquire()?
                        };
                        demand.wait_ready()?;
                        // Readiness may overlap suspend, clock/zone changes, or a newer handoff.
                        if let ClockAction::WakeFor(due) = clock.action() {
                            // Retain the request lease across prewake. A zone or clock step
                            // invalidates this wait and reconciles through Node immediately.
                            while (clock.read_clock)().0 < due {
                                if demand.phase() == DemandPhase::Stopped {
                                    return Err("automation_clock_stopped".into());
                                }
                                if clock.action() != ClockAction::WakeFor(due) {
                                    break;
                                }
                                thread::sleep(poll.min(Duration::from_millis(250)));
                            }
                        }
                        clock.refresh().map(|_| ())
                    })();
                    initialize = result.is_err();
                    failures = if result.is_ok() { 0 } else { failures.saturating_add(1) };
                    // Failures retry the same authoritative beat; no deadline is consumed here.
                    next_attempt = Instant::now()
                        + if result.is_ok() {
                            poll
                        } else {
                            retry_delay(failures)
                        };
                }
            })
            .map_err(|_| "automation_clock_thread_failed".to_owned())?;
        Ok(())
    }
}
/// Consecutive reconcile failures back off from 5 s, doubling, to a 5 min cap.
pub fn retry_delay(failures: u32) -> Duration {
    Duration::from_secs(5)
        .saturating_mul(1 << failures.saturating_sub(1).min(6))
        .min(Duration::from_secs(300))
}
/// Retained for the lifecycle caller while native automations own the beat.
/// A Node clock must never reconcile or wake the retired backend.
pub fn start_registered(
    _demand: &Arc<NodeDemand>,
    _origin: &str,
    _launch: &str,
    _admission: &str,
) -> Option<Arc<NativeAutomationClock>> {
    None
}
