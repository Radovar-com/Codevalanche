//! PC resources (BRIEF-RESURSE.md, part A) in the shell: the one sampler of
//! this process, who watches it, and the runs it can name.
//!
//! Watchers: the Studio (Tauri commands `host_load_watch` / `host_load_unwatch`,
//! a 30 s lease the page renews) and each read of the native route
//! `/api/codevalanche-desktop/host-load` (a 15 s lease), which the phone
//! bridge's signed `/companion/host-load` forwards to. With no lease alive no
//! thread runs and nothing is read (`codevalanche_host_load::HostLoad`).
//!
//! Runs: the agent turn's helper process is registered when its custody
//! captures it (`commands/authorities/update_fn3.rs`) and leaves when the
//! custody ends. "Force stop" goes through the existing Stop of its run; this
//! module never ends a process.
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use codevalanche_host_load::{HostLoad, RunKind, RunRegistration, RunRegistry, RunTag};

/// The Tauri event carrying each new `HostLoadSnapshot` to the Studio.
pub const HOST_LOAD_EVENT: &str = "codevalanche-desktop:host-load";
/// The Studio's lease; its hook renews it every 10 s.
pub const STUDIO_LEASE: Duration = Duration::from_secs(30);
/// The lease of one read of the native host-load route.
pub const BRIDGE_LEASE: Duration = Duration::from_secs(15);
/// The route's watcher key: one lease for every phone and PC reading.
pub const BRIDGE_WATCHER: &str = "bridge";
/// The first read waits this long for the first snapshot.
pub const FIRST_SNAPSHOT_WAIT: Duration = Duration::from_millis(1_500);

static SERVICE: OnceLock<HostLoad> = OnceLock::new();
static PROFILE: Mutex<Option<PathBuf>> = Mutex::new(None);
static EMITTER: OnceLock<u64> = OnceLock::new();

/// The process's sampler (made on first use; it samples only while watched).
pub fn service() -> &'static HostLoad {
    SERVICE.get_or_init(|| {
        HostLoad::system(codevalanche_host_load::system_host_name(), Arc::new(used_paths))
    })
}

/// The app's data folder, once the native routes know it.
pub fn note_profile(profile: PathBuf) {
    *PROFILE.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(profile);
}

/// The folders whose drives Codevalanche uses besides its runs' folders:
/// its data folder, its install folder and the temp folder.
fn used_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    paths.extend(PROFILE.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone());
    paths.extend(std::env::current_exe().ok().and_then(|exe| exe.parent().map(PathBuf::from)));
    paths.push(std::env::temp_dir());
    paths
}

/// Send every snapshot to the Studio window (installed once).
pub fn install_studio_emitter<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    EMITTER.get_or_init(|| {
        let emit = crate::host_bridge::subscription_emitter(app.clone(), HOST_LOAD_EVENT);
        service().listen(Arc::new(move |snapshot| {
            if let Ok(value) = serde_json::to_value(snapshot) {
                emit(value);
            }
        }))
    });
}

/// Where an agent run's conversation lives, to name it by its title.
#[derive(Clone, Debug)]
pub struct RunPlace {
    pub run_id: String,
    pub tenant_id: String,
    pub owner_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub folder: Option<PathBuf>,
}

/// Register the helper process `pid` an agent run's custody captured. The
/// run leaves the heaviest list when the returned guard is dropped.
pub fn register_agent_run(pid: u32, place: RunPlace) -> RunRegistration {
    let title_place = place.clone();
    RunRegistry::global().register(
        pid,
        RunTag {
            run_id: Some(place.run_id),
            conversation_id: Some(place.conversation_id),
            kind: RunKind::Agent,
            title: Some(Arc::new(move || conversation_title(&title_place))),
            folder: place.folder,
        },
    )
}

fn conversation_title(place: &RunPlace) -> Option<String> {
    crate::native_composition::missions::ports()?.conversation_title_in(
        &place.tenant_id,
        &place.owner_id,
        &place.workspace_id,
        &place.conversation_id,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agent_run_is_named_by_its_place_while_its_guard_lives() {
        let pid = std::process::id();
        let guard = register_agent_run(
            pid,
            RunPlace {
                run_id: "run_host_load_probe".into(),
                tenant_id: "t".into(),
                owner_id: "o".into(),
                workspace_id: "w".into(),
                conversation_id: "conv_probe".into(),
                folder: Some(std::env::temp_dir()),
            },
        );
        let registry = RunRegistry::global();
        let root = registry.roots().into_iter().find(|r| r.pid == pid).expect("registered");
        assert_eq!(root.run_id.as_deref(), Some("run_host_load_probe"));
        assert_eq!(root.conversation_id.as_deref(), Some("conv_probe"));
        assert_eq!(root.kind, RunKind::Agent);
        assert!(root.birth.is_some(), "the start stamp guards against a reused pid");
        assert!(registry.folders().contains(&std::env::temp_dir()));
        drop(guard);
        assert!(!registry.roots().iter().any(|r| r.pid == pid));
    }
}
