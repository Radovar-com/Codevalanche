//! The one scheduled and manual disk-cleanup owner of this process.
//!
//! Node schedules its cleanup from `instrumentation.ts` five seconds after it
//! boots; this owner takes over that schedule. It is composed before Node is
//! spawned, so `sidecar_environment()` can tell Node to stand its timer down
//! only while this owner is installed. The manual route reads the same
//! service, so a run and its report have one latch, as in Node.
//!
//! The remote kill switch is read from the live update authority of the same
//! profile when one exists, else from the persisted statement that authority
//! would load. Holding no update service here keeps the router's own update
//! owner (and its idle collaborator) the only live one.
use super::config::Configuration;
use codevalanche_desktop_domain_api::updates;
use codevalanche_desktop_host_domain::cleanup::{CleanupService, CleanupSignals, CleanupWorker};
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

/// Its own default-off flag; the FN-7 flag must be on as well.
pub const FLAG: &str = "CODEVALANCHE_DESKTOP_NATIVE_DISK_CLEANUP";
/// Read by `instrumentation.ts` and `scheduleCodevalancheDiskCleanup`.
pub const NODE_OWNER_ENV: &str = "CODEVALANCHE_DESKTOP_NATIVE_DISK_CLEANUP_OWNER";

static OWNER: Mutex<Option<Arc<CleanupOwner>>> = Mutex::new(None);
static NATIVE_REQUESTS: AtomicU64 = AtomicU64::new(0);

/// Held while an FN-7 native row answers. Node postponed its run while its own
/// observed requests were open; the native rows count theirs here.
pub struct InFlight(());
impl InFlight {
    pub fn enter() -> Self {
        NATIVE_REQUESTS.fetch_add(1, Ordering::AcqRel);
        Self(())
    }
}
impl Drop for InFlight {
    fn drop(&mut self) {
        NATIVE_REQUESTS.fetch_sub(1, Ordering::AcqRel);
    }
}
pub fn native_requests_in_flight() -> u64 {
    NATIVE_REQUESTS.load(Ordering::Acquire)
}

pub struct CleanupOwner {
    pub service: Arc<CleanupService>,
    _worker: Option<CleanupWorker>,
}

struct ComposedSignals {
    local_enabled: bool,
    profile: PathBuf,
    interactive: Arc<dyn Fn() -> bool + Send + Sync>,
    requests: Arc<dyn Fn() -> u64 + Send + Sync>,
}
impl CleanupSignals for ComposedSignals {
    fn enabled(&self) -> bool {
        self.local_enabled
            && !match super::live_update_service(&self.profile) {
                Some(live) => live.is_feature_disabled("diskCleanup"),
                None => updates::persisted_feature_disabled(
                    &self.profile.join("updates"),
                    "diskCleanup",
                ),
            }
    }
    fn interactive(&self) -> bool {
        (self.interactive)()
    }
    fn requests_in_flight(&self) -> u64 {
        (self.requests)()
    }
}

/// Node's local switch: `CODEVALANCHE_DESKTOP_DISK_CLEANUP=0` after `trim()`.
fn locally_enabled(value: Option<&str>) -> bool {
    let whitespace = |ch: char| matches!(ch,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}');
    !value.is_some_and(|value| value.trim_matches(whitespace) == "0")
}

/// Installs the owner and starts its schedule when cleanup is enabled now,
/// as Node's `scheduleCodevalancheDiskCleanup` decides once per process. A
/// disabled owner still holds: Node schedules nothing and the manual route
/// stays gated by the live switches.
pub fn install(
    environment: &HashMap<&str, &str>,
    interactive: Arc<dyn Fn() -> bool + Send + Sync>,
    requests: Arc<dyn Fn() -> u64 + Send + Sync>,
) -> Result<Arc<CleanupOwner>, &'static str> {
    if environment.get(FLAG).copied() != Some("1") {
        return Err("disk_cleanup_native_disabled");
    }
    let configuration = Configuration::parse(environment)?;
    let mut slot = OWNER.lock().map_err(|_| "disk_cleanup_owner_unavailable")?;
    if slot.is_some() {
        return Err("disk_cleanup_owner_already_installed");
    }
    let signals = Arc::new(ComposedSignals {
        local_enabled: locally_enabled(configuration.cleanup_override.as_deref()),
        profile: configuration.profile.clone(),
        interactive,
        requests,
    });
    let service = Arc::new(CleanupService::new(configuration.profile, signals)?);
    let worker = if service.enabled() {
        Some(service.start()?)
    } else {
        None
    };
    let owner = Arc::new(CleanupOwner {
        service,
        _worker: worker,
    });
    *slot = Some(owner.clone());
    Ok(owner)
}

/// The installed service, for the manual route.
pub fn service() -> Option<Arc<CleanupService>> {
    OWNER
        .lock()
        .ok()?
        .as_ref()
        .map(|owner| owner.service.clone())
}

/// What Node must see while this owner holds: its timer stays disarmed.
pub fn sidecar_environment() -> BTreeMap<String, String> {
    service()
        .map(|_| BTreeMap::from([(NODE_OWNER_ENV.to_owned(), "rust".to_owned())]))
        .unwrap_or_default()
}

/// Releases the owner and joins its worker (tests).
#[cfg_attr(not(test), allow(dead_code))]
pub fn release() {
    let owner = OWNER.lock().ok().and_then(|mut slot| slot.take());
    drop(owner);
}
