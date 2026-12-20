//! FN-7's remaining domains bound with the live owners that exist in this
//! process. `fn7_host::build` binds only Updates and FeatureFlags; this
//! factory adds every domain whose real collaborator is composed here and
//! leaves the rest unbound, so Node keeps those routes:
//!
//! - LocalServers: FN-6's preview registry for PID provenance and FN-1's
//!   registry for the workspace root. Bound only while FN-6 is composed,
//!   because otherwise previews (and their PIDs) belong to Node.
//! - Settings: bound over FN-2's connections owner (`fn7_owners`) while FN-2
//!   serves the provider routes; otherwise Node keeps it.
//! - ComputerUse (L4b): bound only once this process took Computer Use from
//!   Node at boot (`agents_tools_computer::claim_at_boot`: FN-3's runtime
//!   composed, FN-2 serving the settings, the host Node would have run
//!   resolved; the host executable then leaves Node's environment, so Node
//!   builds no runtime of its own). One runtime per profile serves the route
//!   and the native runs (`fn7_host::live_computer_use`): the app rules keep
//!   exactly one owner. Otherwise unbound and Node keeps the routes.
//! - Automations (L7a): the process's one domain once FN-3 composed
//!   (`agents_automations`), bound as is.
//! - Sandbox (L7a): the person's own Codex over FN-2's trusted runtime and the
//!   Codex adapter's metadata session (`codex_sandbox`).
//! - Update idle: [`native_update_idle`] (prompt-queue wakeups in flight;
//!   runs and kept processes are counted by the update authority itself).
//! - Cleanup: the process's one cleanup owner (`fn7_host::cleanup`) is
//!   installed here, before Node is spawned; its sidecar delta disarms Node's
//!   scheduled run and its own row answers the manual route.
//! - Terminal: Node's gateway is its own row (`native_route_terminal`); the
//!   transport is a buffered loopback call to the proxy's terminal door.
//! - TerminalCommand: bound to the packaged Rust launcher
//!   (`<resources>/native/codevalanche-terminal.exe`) and the Windows user PATH.
//!   Off Windows the owner answers Node's fixed non-Windows replies and never
//!   reads a launcher or PATH.
//! - Accounts: its own row (`fn7_host::auth::accounts`, registered as
//!   `fn7_accounts`) answers the three routes, because Node's handler decides
//!   the backend, the CORS headers and the origin policy before the domain and
//!   the provider is the shell's account token custody; the domain stays
//!   unbound here so this row never answers them without that front half.
//! - Adoption (L9): bound to [`GuestAdoption`]. The domain answers every
//!   session that is not a v2 online account itself (no offer; a move is
//!   `account_session_required`). Only a v2 account (`supabase-account`
//!   source with an `acct-` tenant) reaches the authority, and no build of
//!   this app enables account v2 (`next.config.mjs` defaults it to off and a
//!   release ignores the environment), so that path is unreachable; were it
//!   reached, Guest's projects are never moved and the answer is the route's
//!   own failure.
use super::{fn7_owners, web};
use crate::fn7_host::{
    cleanup, Collaborators, LocalServersPorts, SettingsPorts, TerminalCommandPorts,
};
use codevalanche_desktop_host_domain::terminal_installation::UserPath;
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::Arc,
};

pub const FLAG: &str = "CODEVALANCHE_DESKTOP_FN7_NATIVE";
/// A development override for the Rust terminal launcher. A packaged build
/// ships it as `<resources>/native/codevalanche-terminal(.exe)`
/// (`scripts/prepare-codevalanche-engine-host-package.mjs`); it is optional:
/// without it the terminal-command route stays with Node.
pub const TERMINAL_LAUNCHER_ENV: &str = "CODEVALANCHE_DESKTOP_TERMINAL_LAUNCHER_EXE";

fn packaged_launcher(environment: &HashMap<&str, &str>) -> Option<PathBuf> {
    if let Some(explicit) = environment
        .get(TERMINAL_LAUNCHER_ENV)
        .filter(|v| !v.is_empty())
    {
        return Some(PathBuf::from(explicit));
    }
    let resources = environment
        .get("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")
        .filter(|v| !v.is_empty())?;
    Some(PathBuf::from(resources).join("native").join(format!(
        "codevalanche-terminal{}",
        std::env::consts::EXE_SUFFIX
    )))
}

/// Off Windows there is no user PATH to edit; Node's route never edited one
/// there either, and the owner refuses before reaching it.
struct NoUserPath;
impl UserPath for NoUserPath {
    fn read(&self) -> Result<String, String> {
        Err("terminal_path_unsupported".into())
    }
    fn compare_exchange(&self, _: &str, _: &str) -> Result<(), String> {
        Err("terminal_path_unsupported".into())
    }
}

/// The launcher the installer copies, and the PATH it edits. On Windows only
/// the packaged launcher qualifies; without it Node keeps the route.
pub fn terminal_command(environment: &HashMap<&str, &str>) -> Option<TerminalCommandPorts> {
    // The owner binds itself to this launch's token; without one it cannot.
    environment
        .get("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN")
        .filter(|token| !token.is_empty())?;
    if cfg!(windows) {
        let executable = packaged_launcher(environment)?;
        if !crate::fn7_host::valid_terminal_launcher(&executable) {
            return None;
        }
        #[cfg(windows)]
        let user_path: Arc<dyn UserPath> =
            Arc::new(codevalanche_desktop_host_domain::terminal_installation::WindowsUserPath);
        #[cfg(not(windows))]
        let user_path: Arc<dyn UserPath> = Arc::new(NoUserPath);
        Some(TerminalCommandPorts {
            executable,
            user_path,
        })
    } else {
        // The owner's descriptor check fails closed off Windows, so it answers
        // `{installed:false,available:false}` / 503 exactly as Node did there;
        // the shell's own image only satisfies the port's "a file" contract.
        Some(TerminalCommandPorts {
            executable: std::env::current_exe()
                .ok()
                .filter(|path| crate::fn7_host::valid_terminal_launcher(path))?,
            user_path: Arc::new(NoUserPath),
        })
    }
}

/// The collaborators the composed owners can supply right now.
pub fn collaborators(
    local_servers: Option<std::sync::Arc<web::WebLocalServers>>,
    runtime: Option<fn7_owners::RuntimeOwners>,
) -> Collaborators {
    Collaborators {
        local_servers: local_servers.map(|sources| LocalServersPorts {
            preview_pids: sources.clone(),
            workspaces: sources,
        }),
        settings: runtime.as_ref().map(|owners| SettingsPorts {
            projection: Arc::new(fn7_owners::ConnectionsSettings::new(owners.connections.clone())),
            warm_catalog: fn7_owners::warm_catalog(owners.connections.clone()),
        }),
        update_idle: Some(Arc::new(native_update_idle)),
        // Every other port is named, never `..Collaborators::default()`: a port
        // added to the struct has to be decided here before the shell compiles.
        // `update_idle` was left to that default until 26 Nov 2026.
        //
        // Bound by `live_collaborators` once their owner is composed:
        computer_use: None,
        sandbox: None,
        automations_bound: None,
        terminal_command: None,
        adoption: None,
        // Left empty by this composition; the module doc says who answers.
        automations: None,
        terminal: None,
        account_provider: None,
        account_v2: false,
        cleanup: None,
    }
}

/// The census `/update/idle` answers in this process (Node no longer ships).
/// Before 26 Nov 2026 it was unbound, so the route always said `unknown` and
/// every "Restart to update" and every install at quit was refused with
/// `update_activity_unavailable`. The update authority already counts the
/// native runs it admitted, the renderer's claims and the kept Claude
/// processes; what only this process knows is a prompt-queue wakeup that may
/// be starting a queued message right now.
pub fn native_update_idle() -> serde_json::Value {
    let waking = codevalanche_agent_runtime::workspace::queue_tick::wake_work_in_progress();
    serde_json::json!({
        "schema": "codevalanche.update-idle@1",
        "status": if waking == 0 { "idle" } else { "busy" },
        "liveWorkers": 0,
        "unknownWorkers": 0,
        "runnableQueues": waking,
        "pausedQueues": 0,
        "unknownSources": 0,
    })
}

/// FN-2's connections owner when it is native here.
pub fn runtime_owners(environment: &HashMap<&str, &str>) -> Option<fn7_owners::RuntimeOwners> {
    if !crate::proxy::http_ingress::enabled(
        environment
            .get(crate::native_route_extensions::ai_connections::FLAG)
            .copied(),
    ) {
        return None;
    }
    Some(fn7_owners::RuntimeOwners {
        connections: crate::native_route_extensions::ai_connections::prepare(environment)?,
    })
}

/// Guest -> account adoption without a projects mover: see the module doc.
pub struct GuestAdoption;

impl codevalanche_desktop_host_domain::adoption::AdoptionAuthority for GuestAdoption {
    fn describe(&self, _: &codevalanche_desktop_host_domain::adoption::AdoptionIdentity) -> Result<serde_json::Value, ()> {
        Err(())
    }
    fn inventory(&self, _: &codevalanche_desktop_host_domain::adoption::AdoptionIdentity) -> Result<codevalanche_desktop_host_domain::adoption::AdoptionInventory, ()> {
        Err(())
    }
    fn adopt(&self, _: &codevalanche_desktop_host_domain::adoption::AdoptionIdentity) -> Result<serde_json::Value, ()> {
        Err(())
    }
    fn resume(&self, _: &codevalanche_desktop_host_domain::adoption::AdoptionIdentity) -> Result<serde_json::Value, ()> {
        Err(())
    }
}

fn live_collaborators(environment: &HashMap<&str, &str>) -> Collaborators {
    let mut collaborators = Collaborators {
        // L9: Guest sessions answered by the domain; see `GuestAdoption`.
        adoption: Some(Arc::new(GuestAdoption)),
        terminal_command: terminal_command(environment),
        // FN-7 L7a: composed with FN-3's runtime (`agents_automations::compose`).
        automations_bound: super::agents_automations::domain(),
        // FN-7 L7a: the person's own Codex and its app-server metadata session.
        sandbox: Some(super::codex_sandbox::ports(environment.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect())),
        ..collaborators(
            web::local_servers(),
            runtime_owners(environment),
        )
    };
    // L4b: the Computer Use runtime, only while this process took it from
    // Node (`agents_tools_computer::claim_at_boot`) and FN-2's settings are
    // here to read its switch from (the build refuses it without them).
    if collaborators.settings.is_some() {
        collaborators.computer_use = super::agents_tools_computer::ports();
    }
    collaborators
}

/// Installs the cleanup owner, then the factory the FN-7 row reads when the
/// ingress is built. The owner's sidecar delta reaches Node's environment.
pub fn compose_at_boot(values: &mut BTreeMap<String, String>) {
    if values.get(FLAG).map(String::as_str) != Some("1") {
        return;
    }
    install_cleanup(values);
    let refs: HashMap<&str, &str> = values
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let mut bound: Vec<&str> = web::local_servers()
        .map(|_| "local_servers")
        .into_iter()
        .collect();
    if terminal_command(&refs).is_some() {
        bound.push("terminal_command");
    }
    if cleanup::service().is_some() {
        bound.push("cleanup");
    }
    match crate::native_route_fn7::install_collaborators(Box::new(live_collaborators)) {
        Ok(()) => crate::logging::boot_event(
            "native.fn7-collaborators",
            "ok",
            Some(serde_json::json!({ "bound": bound })),
        ),
        Err(code) => crate::logging::boot_event(
            "native.fn7-collaborators",
            "unavailable",
            Some(serde_json::json!({ "errorCode": code })),
        ),
    }
}

/// Node's timer stands down only once this owner is installed.
pub fn install_cleanup(values: &mut BTreeMap<String, String>) {
    let installed = {
        let refs: HashMap<&str, &str> = values
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let interactive = crate::native_route_extensions::studio_interactivity_signal();
        cleanup::install(
            &refs,
            Arc::new(move || interactive.load(std::sync::atomic::Ordering::Acquire)),
            Arc::new(cleanup::native_requests_in_flight),
        )
    };
    match installed {
        Ok(_) => values.extend(cleanup::sidecar_environment()),
        Err("disk_cleanup_native_disabled") => {}
        Err(code) => crate::logging::boot_event(
            "native.fn7-cleanup",
            "unavailable",
            Some(serde_json::json!({ "errorCode": code })),
        ),
    }
}

#[cfg(test)]
#[path = "fn7_tests.rs"]
mod tests;
