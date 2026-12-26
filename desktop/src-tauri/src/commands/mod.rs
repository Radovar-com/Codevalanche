//! DesktopHost command adapters.
//!
//! OWNERSHIP: this directory belongs to Agent B. It arrived here as a verbatim
//! port of the spike's `src-tauri/src/commands.rs` — the five banked commands and
//! nothing else — so the crate compiles and the shell has something to authorize.
//! Agent A has not edited the logic and will not; the remaining command groups
//! and their hostile tests land here.
//!
//! TWO THINGS EVERY NEW COMMAND MUST DO. Call `authorize` first, so the exact
//! `main-studio` label and the exact runtime-bound origin are both re-checked
//! independently of the capability manifest. And be named in BOTH `build.rs` and
//! `permissions/desktop-host.toml`, or the remote origin cannot reach it.
//!
//! SEAMS WAITING HERE (Agent A owns the logic, Agent B owns the command):
//! * `windowMaterial.set` -> `crate::window::apply_window_material`
//! * the Accounts session cookie -> `crate::proxy::cookies::SessionCookieJar::adopt`,
//!   reachable through `ShellState.runtime`, which is the single place a session
//!   credential lives for a launch.

use std::collections::BTreeMap;
use std::path::Path;
use codevalanche_platform::external::{reveal_item, url_scheme_registered};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;
use tauri::{State, WebviewWindow};

use crate::bootstrap::BootstrapRuntime;
use crate::contract::{
    authorize_main_studio_caller, normalize_external_url, prepare_reveal_workspace,
    prepare_workspace_editor_open, MenuKeymapBinding, MenuKeymapChord, MenuKeymapStore,
};

pub mod account_auth;
/// The composer's attachment picker (Q64): a native dialog owned by the
/// Studio window instead of WebView2's own file chooser.
pub mod attachment_selection;
pub mod app_shell;
pub(crate) mod host_answer;
/// The production authorities the shims delegate into. See `authorities/mod.rs`.
pub mod authorities;
// Audit RS-17: test-support only (it reads the checked-in snapshot from the build
// machine and panics without it), so it is not compiled into the shipped shell.
#[cfg(test)]
pub mod census;
pub mod cli_update;
pub mod computer_use;
/// PC resources: the Studio watches the computer's load (`crate::host_load`).
pub mod host_load;
/// The keyboard rows the shell performs itself (zoom, full screen, DevTools,
/// New Window), for the renderer's desktop-menu keyboard door. A SHELL
/// operation, not a DesktopHost contract method — see the module header.
pub mod menu_shell;
pub mod mobile_bridge;
pub mod platform;
pub mod power;
pub mod pty;
pub mod remote_pcs;
pub mod security_state;
/// The sidecar recovery the Help row runs. A SHELL operation, not a DesktopHost
/// contract method — see the module header.
pub mod service_recovery;
pub mod diagnostic_export;
pub mod dialog_copy;
pub mod diagnostic_export_file;
pub mod update;
pub mod voice_synthesis;
pub mod user_browser;
pub mod validation;
pub mod workspace_selection;

/// The six DesktopHost methods this module implements directly.
///
/// Five are the spike's commands: shell transport, OS opening/reveal, and host
/// persistence for the menu keymap. The sixth is `boot.reportMilestone`, the
/// one door through which the renderer writes into the shell's OWN boot
/// timeline — it belongs here rather than to an authority because the authority
/// it delegates to is `crate::logging`, which every command already has.
/// Everything else is adapted by the group modules above, each of which
/// validates its own requests against the contract in
/// `lib/desktop/host-contract/` and delegates to the existing authority.
pub const SHELL_COMMAND_PATHS: &[&str] = &[
    "boot.reportMilestone",
    "listWorkspaceEditors",
    "menuKeymap.get",
    "menuKeymap.set",
    "openExternal",
    "openWorkspaceInEditor",
    "revealWorkspace",
];

/// Every DesktopHost path this crate adapts, in the order the census pins.
///
/// The list is assembled from each module's own `PATHS` rather than restated,
/// so a group that grows a method without an adapter shows up as a gap here
/// instead of being silently uncovered.
pub fn adapted_command_paths() -> Vec<&'static str> {
    let mut paths: Vec<&'static str> = SHELL_COMMAND_PATHS
        .iter()
        .copied()
        .chain(account_auth::PATHS.iter().copied())
        .chain(app_shell::PATHS.iter().copied())
        .chain(attachment_selection::PATHS.iter().copied())
        .chain(cli_update::PATHS.iter().copied())
        .chain(host_load::PATHS.iter().copied())
        .chain(mobile_bridge::PATHS.iter().copied())
        .chain(platform::PATHS.iter().copied())
        .chain(power::PATHS.iter().copied())
        .chain(pty::PATHS.iter().copied())
        .chain(remote_pcs::PATHS.iter().copied())
        .chain(security_state::PATHS.iter().copied())
        .chain(update::PATHS.iter().copied())
        .chain(user_browser::PATHS.iter().copied())
        .chain(voice_synthesis::PATHS.iter().copied())
        .chain(workspace_selection::PATHS.iter().copied())
        .collect();
    paths.sort_unstable();
    paths
}

pub struct ShellState {
    pub allowed_origin: String,
    pub keymap_store: MenuKeymapStore,
    pub runtime: Mutex<Option<BootstrapRuntime>>,
    /// Which directories this shell will act on.
    ///
    /// The SAME registry the PTY admits workspace roots against, so
    /// "the shell may open this" has one definition. `open_workspace_in_editor`
    /// and `reveal_workspace` used to accept any absolute path that existed
    /// (`AUDIT-API-SURFACE-20260902` §4).
    pub workspace_roots: std::sync::Arc<authorities::workspace_roots::WorkspaceRootRegistry>,
    /// The profile directory. Reachable alongside the workspaces because logs
    /// and exports live there and revealing them is a legitimate shell action.
    pub user_data_path: std::path::PathBuf,
}

impl ShellState {
    /// The one containment rule the path-taking shell commands apply: a
    /// registered workspace root (or something inside one), or the profile.
    ///
    /// Nothing else. Not the home directory, not a drive root, not "any
    /// absolute path that happens to exist" — which is what these commands
    /// accepted before.
    pub fn admits_path(&self, candidate: &std::path::Path) -> bool {
        shell_admits_path(&self.workspace_roots, &self.user_data_path, candidate)
    }
}

/// The containment rule, as a free function so it can be tested without a booted
/// runtime (`ShellState` owns a `BootstrapRuntime`, which needs a live sidecar).
pub fn shell_admits_path(
    workspace_roots: &authorities::workspace_roots::WorkspaceRootRegistry,
    user_data_path: &Path,
    candidate: &Path,
) -> bool {
    if workspace_roots.is_admitted(candidate) {
        return true;
    }
    // Links resolved on BOTH sides, so a junction into the profile is measured
    // where it lands and a junction out of it does not carry the admission.
    //
    // Security review 1.1.17: only the profile folder itself and its `logs`
    // folder, not everything in the profile (settings, keys, session files).
    // The comparison follows the platform's rules (finding 8).
    use authorities::workspace_roots::{is_inside, same_path};
    let profile = dunce::canonicalize(user_data_path).unwrap_or_else(|_| user_data_path.to_owned());
    if profile.as_os_str().is_empty() {
        return false;
    }
    let candidate = dunce::canonicalize(candidate).unwrap_or_else(|_| candidate.to_owned());
    let logs = codevalanche_platform::paths::logs(&profile);
    same_path(&candidate, &profile) || same_path(&candidate, &logs) || is_inside(&logs, &candidate)
}

#[derive(Debug, Serialize)]
pub struct ActionResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct MenuGetResult {
    ok: bool,
    keymap: BTreeMap<String, MenuKeymapBinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn authorize(window: &WebviewWindow, state: &ShellState) -> Result<(), String> {
    let current = window.url().map_err(|_| "unauthorized_sender".to_owned())?;
    authorize_main_studio_caller(window.label(), current.as_str(), &state.allowed_origin)
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
use codevalanche_platform::external::open_uri;

#[cfg(windows)]
fn open_uri(uri: &str) -> Result<(), ()> {
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    codevalanche_platform::external::open_uri_with(uri, |verb, target| {
        // SAFETY: open_uri_with keeps both NUL-terminated UTF-16 buffers alive
        // through this call. Owner, parameters and directory are optional.
        unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            ) as isize
        }
    })
}

#[tauri::command]
pub fn open_external(
    window: WebviewWindow,
    state: State<ShellState>,
    target_url: String,
) -> ActionResult {
    if let Err(error) = authorize(&window, &state) {
        return ActionResult {
            ok: false,
            error: Some(error),
            url: None,
        };
    }
    let Some(url) = normalize_external_url(&target_url) else {
        return ActionResult {
            ok: false,
            error: Some("invalid_url".into()),
            url: None,
        };
    };
    match open_uri(&url) {
        Ok(()) => ActionResult {
            ok: true,
            error: None,
            url: Some(url),
        },
        Err(_) => ActionResult {
            ok: false,
            error: Some("open_failed".into()),
            url: None,
        },
    }
}

/// f45: which of the editors the page offers are installed here. Read only.
#[tauri::command]
pub fn list_workspace_editors(window: WebviewWindow, state: State<ShellState>) -> serde_json::Value {
    if let Err(error) = authorize(&window, &state) {
        return serde_json::json!({ "ok": false, "error": error });
    }
    serde_json::json!({
        "ok": true,
        "editors": crate::contract::installed_workspace_editors(&url_scheme_registered),
    })
}

#[tauri::command]
pub fn open_workspace_in_editor(
    window: WebviewWindow,
    state: State<ShellState>,
    path: String,
    editor: String,
) -> ActionResult {
    if let Err(error) = authorize(&window, &state) {
        return ActionResult {
            ok: false,
            error: Some(error),
            url: None,
        };
    }
    let prepared = match prepare_workspace_editor_open(&path, &editor, &|candidate| {
        state.admits_path(candidate)
    }) {
        Ok(prepared) => prepared,
        Err(error) => {
            return ActionResult {
                ok: false,
                error: Some(error.to_string()),
                url: None,
            }
        }
    };
    // f45: an editor that is not installed gets its own answer instead of the
    // shell's "pick an app" dialog or a vague failure.
    let scheme = prepared.url.split("://").next().unwrap_or_default();
    if !url_scheme_registered(scheme) {
        return ActionResult {
            ok: false,
            error: Some("workspace_editor_not_installed".into()),
            url: None,
        };
    }
    // The editor asks about every link, so its program is started on the path;
    // the link stays for an editor whose program cannot be found.
    let opened = codevalanche_platform::editor::open_in_editor(scheme, &prepared.path)
        .or_else(|()| open_uri(&prepared.url));
    match opened {
        Ok(()) => ActionResult {
            ok: true,
            error: None,
            url: None,
        },
        Err(_) => ActionResult {
            ok: false,
            error: Some("workspace_editor_open_failed".into()),
            url: None,
        },
    }
}

#[tauri::command]
pub fn reveal_workspace(
    window: WebviewWindow,
    state: State<ShellState>,
    path: String,
) -> ActionResult {
    if let Err(error) = authorize(&window, &state) {
        return ActionResult {
            ok: false,
            error: Some(error),
            url: None,
        };
    }
    let canonical = match prepare_reveal_workspace(&path, &|candidate| {
        state.admits_path(candidate)
    }) {
        Ok(canonical) => canonical,
        Err(error) => {
            return ActionResult {
                ok: false,
                error: Some(error.to_string()),
                url: None,
            }
        }
    };
    match reveal_item(&canonical) {
        Ok(()) => ActionResult {
            ok: true,
            error: None,
            url: None,
        },
        Err(_) => ActionResult {
            ok: false,
            error: Some("workspace_reveal_failed".into()),
            url: None,
        },
    }
}

/// The renderer milestones the shell will write into its own boot timeline.
///
/// WHY AN ALLOWLIST AND NOT THE STRING THE RENDERER SENDS. `main.log` is the
/// field instrument: it is what a slow-boot report is read out of, and
/// `lib/desktop/codevalancheDesktopBootTimelineSummary.ts` builds a dependency
/// graph out of the names in it. A free-text event name would let the page
/// invent a milestone — or, worse, re-emit one of the SHELL's
/// (`studio.did-finish-load`, `proxy.ready`), which would move a declared
/// prerequisite and silently change every critical path computed afterwards.
///
/// WHAT EACH NAME ASSERTS, and why the renderer is the only thing that can say
/// it:
///
/// * `session.restored` — the session store first published `authenticated`
///   (`lib/codevalanche/session/codevalancheSessionStore.ts`, `commitSession`).
///   Guest counts: it is the local identity being admitted, and the store does
///   not special-case it.
/// * `selection.authorized` — the composer's resolved model selection first
///   became runnable (`codevalancheStudioComposerModelReadiness.ts`). Not "a
///   catalog arrived": the selected model has a usable connection.
/// * `studio.interactive` — the composer textarea is mounted and enabled AND
///   the submit gate is open (`codevalancheStudioComposerSubmitGate.ts`), i.e.
///   the first prompt would be accepted. A painted skeleton is not this.
///
/// Order matters to the summary, not to this list: the shell records whatever
/// arrives and declares the dependencies on the TypeScript side.
pub const RENDERER_BOOT_MILESTONES: &[&str] = &[
    "session.restored",
    "selection.authorized",
    "studio.interactive",
];

/// One claim bit per entry of [`RENDERER_BOOT_MILESTONES`], for the life of the
/// shell process.
///
/// A RELOAD IS NOT A BOOT — the same guard `window/mod.rs:366` states for
/// `studio.did-finish-load`, and for the same reason: every emitter in the page
/// re-runs when the document is replaced, and a boot timeline with two
/// `studio.interactive` lines in one launch is a timeline whose gaps mean
/// nothing. The summary's `arrivedAt` map already takes the first occurrence,
/// so a duplicate would not corrupt the graph; it would corrupt the LOG, which
/// is the artifact a person reads.
static RENDERER_BOOT_MILESTONES_REPORTED: AtomicU8 = AtomicU8::new(0);

/// Eight bits, so a ninth milestone must widen the register rather than
/// silently share a bit with the first. Refused at compile time, not at runtime.
const _: () = assert!(RENDERER_BOOT_MILESTONES.len() <= 8);

/// The detail keys [`crate::logging::boot_event`] writes itself. It merges
/// `extra` OVER them, so accepting one of these from the renderer would let the
/// page rename its own line in the boot timeline.
const BOOT_MILESTONE_RESERVED_DETAIL_KEYS: &[&str] =
    &["schema", "event", "utc", "elapsedMs", "outcome"];

/// At most this many renderer-supplied detail keys. A boot milestone is a
/// timing fact; anything that needs a record of its own is not this call.
const BOOT_MILESTONE_MAX_DETAIL_KEYS: usize = 16;

/// The longest renderer-supplied detail string. `main.log` travels in
/// diagnostics bundles, so an unbounded string here is an unbounded amount of
/// page state leaving the machine.
const BOOT_MILESTONE_MAX_DETAIL_STRING: usize = 512;

/// What the renderer is told about its report.
///
/// `recorded` is FALSE on a duplicate rather than an error: a reload legitimately
/// re-runs every emitter, and answering it with a failure would turn correct
/// renderer behaviour into console noise the next reader has to dismiss.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct BootMilestoneReportResult {
    pub ok: bool,
    pub recorded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl BootMilestoneReportResult {
    /// The milestone was written to the boot timeline by this call.
    pub fn recorded() -> Self {
        Self {
            ok: true,
            recorded: true,
            error: None,
        }
    }

    /// Admitted, and already in this process's timeline.
    pub fn already_recorded() -> Self {
        Self {
            ok: true,
            recorded: false,
            error: None,
        }
    }

    pub fn refused(error: &str) -> Self {
        Self {
            ok: false,
            recorded: false,
            error: Some(error.to_owned()),
        }
    }
}

/// `Some(index)` when `event` is on the allowlist, comparing exactly — no trim,
/// no case folding. A milestone name is a log key, and two spellings of one key
/// are two phases in the summary.
fn renderer_boot_milestone_index(event: &str) -> Option<usize> {
    RENDERER_BOOT_MILESTONES
        .iter()
        .position(|candidate| *candidate == event)
}

/// The renderer detail that is allowed onto a log line: a flat object of
/// bounded scalars, none of them naming a key `boot_event` owns.
///
/// `None` for anything else, INCLUDING a nested object — a log record is flat,
/// and a nested value is the door through which a workspace path or a
/// conversation title reaches `main.log`.
fn admit_boot_milestone_detail(extra: Option<Value>) -> Option<Option<Value>> {
    let Some(extra) = extra else {
        return Some(None);
    };
    // `null` is what a renderer sends for "no detail" through JSON; treat it as
    // the absence it is rather than as an invalid object.
    if extra.is_null() {
        return Some(None);
    }
    let Value::Object(map) = &extra else {
        return None;
    };
    if map.len() > BOOT_MILESTONE_MAX_DETAIL_KEYS {
        return None;
    }
    for (key, value) in map {
        if key.is_empty() || BOOT_MILESTONE_RESERVED_DETAIL_KEYS.contains(&key.as_str()) {
            return None;
        }
        let admitted = match value {
            Value::Bool(_) => true,
            // Finite only: `f64::MAX` serializes, but a non-finite number does
            // not round-trip through JSON, and a log line that cannot be parsed
            // back loses the whole record.
            Value::Number(number) => number.as_f64().is_some_and(f64::is_finite),
            Value::String(text) => text.chars().count() <= BOOT_MILESTONE_MAX_DETAIL_STRING,
            _ => false,
        };
        if !admitted {
            return None;
        }
    }
    Some(Some(extra))
}

/// One renderer milestone, decided and — when admitted — written.
///
/// The authorization outcome is a PARAMETER so the order can be tested: a
/// refused call must not consume the one claim a real report still has. The
/// command below is this call and nothing else.
pub fn report_boot_milestone(
    authorized: Result<(), String>,
    event: &str,
    extra: Option<Value>,
    reported: &AtomicU8,
) -> BootMilestoneReportResult {
    if let Err(error) = authorized {
        return BootMilestoneReportResult::refused(&error);
    }
    let Some(index) = renderer_boot_milestone_index(event) else {
        return BootMilestoneReportResult::refused("boot_milestone_unknown");
    };
    let Some(detail) = admit_boot_milestone_detail(extra) else {
        return BootMilestoneReportResult::refused("boot_milestone_detail_invalid");
    };
    // Claim and test in one atomic step, so two renderer calls racing on the
    // same milestone produce one log line rather than two.
    let bit = 1u8 << index;
    if reported.fetch_or(bit, Ordering::AcqRel) & bit != 0 {
        return BootMilestoneReportResult::already_recorded();
    }
    crate::logging::boot_event(event, "ok", detail);
    if event=="studio.interactive"{crate::native_route_extensions::mark_studio_interactive();crate::native_composition::agents::mark_studio_interactive();}
    BootMilestoneReportResult::recorded()
}

/// The renderer's one way to put a milestone in the shell's boot timeline.
///
/// Authorized by the same `authorize` gate as every other command here: the
/// exact `main-studio` label and the exact runtime-bound loopback origin, so a
/// user-browser tab or the shell's own local documents cannot report a boot.
#[tauri::command]
pub fn boot_report_milestone(
    window: WebviewWindow,
    state: State<ShellState>,
    event: String,
    extra: Option<Value>,
) -> BootMilestoneReportResult {
    let result = report_boot_milestone(
        authorize(&window, &state),
        &event,
        extra,
        &RENDERER_BOOT_MILESTONES_REPORTED,
    );
    if result.ok && event == "studio.interactive" {
        crate::playlist_mode::mark_interactive();
        if let Some(runtime) = state.runtime.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            crate::native_route_extensions::ai_connections::mark_studio_interactive(
                &runtime.user_data_path,
                &runtime.launch_token,
            );
        }
    }
    result
}

#[tauri::command]
pub fn menu_keymap_get(window: WebviewWindow, state: State<ShellState>) -> MenuGetResult {
    if let Err(error) = authorize(&window, &state) {
        return MenuGetResult {
            ok: false,
            keymap: BTreeMap::new(),
            error: Some(error),
        };
    }
    match state.keymap_store.get() {
        Ok(keymap) => MenuGetResult {
            ok: true,
            keymap,
            error: None,
        },
        Err(error) => MenuGetResult {
            ok: false,
            keymap: BTreeMap::new(),
            error: Some(error.to_string()),
        },
    }
}

#[tauri::command]
pub fn menu_keymap_set(
    window: WebviewWindow,
    state: State<ShellState>,
    overrides: BTreeMap<String, Option<MenuKeymapChord>>,
    keymap: BTreeMap<String, MenuKeymapBinding>,
) -> serde_json::Value {
    if let Err(error) = authorize(&window, &state) {
        return serde_json::json!({ "ok": false, "error": error });
    }
    serde_json::to_value(state.keymap_store.set(overrides, keymap)).unwrap_or_else(
        |_| serde_json::json!({ "ok": false, "persisted": false, "count": 0, "keymapCount": 0 }),
    )
}

#[cfg(test)]
mod containment_tests {
    use super::*;
    use authorities::workspace_roots::WorkspaceRootRegistry;
    use tempfile::tempdir;

    /// `AUDIT-API-SURFACE-20260902` §4, MEDIUM. `open_workspace_in_editor` and
    /// `reveal_workspace` used to accept any absolute path that existed. This is
    /// the rule that replaced "absolute and exists".
    #[test]
    fn the_shell_acts_only_on_a_workspace_or_the_profile() {
        let profile = tempdir().expect("tempdir");
        let storage_root = profile.path().join(".creator-workspaces");
        let workspace = storage_root.join("local").join("ws_1");
        std::fs::create_dir_all(&workspace).expect("workspace");
        let registry = WorkspaceRootRegistry::new(storage_root);
        let admits = |candidate: &Path| shell_admits_path(&registry, profile.path(), candidate);

        // A workspace the product owns, and anything inside it.
        assert!(admits(&workspace));
        let nested = workspace.join("src");
        std::fs::create_dir_all(&nested).expect("nested");
        assert!(admits(&nested));

        // The profile itself and its logs folder: revealing them is a
        // legitimate shell action.
        assert!(admits(profile.path()));
        let logs = profile.path().join("logs");
        std::fs::create_dir_all(&logs).expect("logs");
        assert!(admits(&logs));
        assert!(admits(&logs.join("main.log")));
        // But not the rest of the profile (security review 1.1.17).
        assert!(!admits(&profile.path().join("settings.json")));
        assert!(!admits(&profile.path().join("session-secret")));

        // Everything else. Each of these was accepted before.
        let outside = tempdir().expect("outside");
        for hostile in [
            outside.path().to_path_buf(),
            outside.path().join("secrets.txt"),
            std::path::PathBuf::from(if codevalanche_platform::WINDOWS { "C:\\Windows" } else { "/etc" }),
            std::path::PathBuf::from(if codevalanche_platform::WINDOWS { "C:\\" } else { "/" }),
        ] {
            assert!(
                !admits(&hostile),
                "{} is still reachable from the shell",
                hostile.display()
            );
        }

        // The sibling-prefix mistake: a directory whose NAME starts with the
        // profile's is not inside it.
        let sibling = profile
            .path()
            .parent()
            .map(|parent| parent.join(format!("{}-other", profile.path().file_name().unwrap().to_string_lossy())));
        if let Some(sibling) = sibling {
            assert!(!admits(&sibling), "a name-prefix sibling was admitted");
        }
    }
}

#[cfg(test)]
mod boot_milestone_tests {
    use super::*;
    use serde_json::json;

    /// A fresh, private claim register. The command uses a process-wide one;
    /// every test here owns its own, so a dedupe test cannot be decided by
    /// whichever test ran first in the same process.
    fn register() -> AtomicU8 {
        AtomicU8::new(0)
    }

    #[test]
    fn only_the_three_renderer_milestones_are_admitted() {
        assert_eq!(
            RENDERER_BOOT_MILESTONES,
            &["session.restored", "selection.authorized", "studio.interactive"],
        );
        let reported = register();
        for hostile in [
            // A shell milestone: the renderer must not be able to forge one.
            "studio.did-finish-load",
            "main.start",
            "proxy.ready",
            // Near misses and shapes a log parser would have to guess at.
            "session.restored ",
            "Session.Restored",
            "",
            "boot.session.restored",
        ] {
            let result = report_boot_milestone(Ok(()), hostile, None, &reported);
            assert_eq!(
                result,
                BootMilestoneReportResult::refused("boot_milestone_unknown"),
                "{hostile} was admitted",
            );
        }
        // Nothing refused left a mark: a refusal must not consume the one claim
        // a real milestone still has.
        assert_eq!(reported.load(Ordering::Acquire), 0);
    }

    #[test]
    fn each_milestone_is_recorded_once_per_process() {
        let reported = register();
        for event in RENDERER_BOOT_MILESTONES {
            assert_eq!(
                report_boot_milestone(Ok(()), event, None, &reported),
                BootMilestoneReportResult::recorded(),
                "{event} was not recorded the first time",
            );
        }
        // A reload re-runs every emitter in the page. It is not a boot.
        for event in RENDERER_BOOT_MILESTONES {
            assert_eq!(
                report_boot_milestone(Ok(()), event, None, &reported),
                BootMilestoneReportResult::already_recorded(),
                "{event} was recorded twice",
            );
        }
        assert_eq!(reported.load(Ordering::Acquire), 0b111);
    }

    #[test]
    fn one_milestone_claim_does_not_consume_another() {
        let reported = register();
        assert_eq!(
            report_boot_milestone(Ok(()), "studio.interactive", None, &reported),
            BootMilestoneReportResult::recorded(),
        );
        assert_eq!(
            report_boot_milestone(Ok(()), "session.restored", None, &reported),
            BootMilestoneReportResult::recorded(),
        );
        assert_eq!(
            report_boot_milestone(Ok(()), "studio.interactive", None, &reported),
            BootMilestoneReportResult::already_recorded(),
        );
    }

    #[test]
    fn an_unauthorized_caller_is_refused_before_anything_is_claimed() {
        let reported = register();
        assert_eq!(
            report_boot_milestone(
                Err("unauthorized_sender".to_owned()),
                "session.restored",
                None,
                &reported,
            ),
            BootMilestoneReportResult::refused("unauthorized_sender"),
        );
        // THE POINT OF THE ORDER. A refused call that had already claimed the
        // bit would make the milestone unreportable for the rest of the launch.
        assert_eq!(reported.load(Ordering::Acquire), 0);
        assert_eq!(
            report_boot_milestone(Ok(()), "session.restored", None, &reported),
            BootMilestoneReportResult::recorded(),
        );
    }

    #[test]
    fn renderer_detail_cannot_overwrite_the_timeline_schema() {
        // `boot_event` merges `extra` over the details it just wrote, so a
        // renderer that sent `event` or `outcome` would rename its own line in
        // the boot timeline — a milestone the shell never emitted.
        for reserved in ["schema", "event", "utc", "elapsedMs", "outcome"] {
            let reported = register();
            assert_eq!(
                report_boot_milestone(
                    Ok(()),
                    "studio.interactive",
                    Some(json!({ reserved: "studio.did-finish-load" })),
                    &reported,
                ),
                BootMilestoneReportResult::refused("boot_milestone_detail_invalid"),
                "{reserved} was accepted as renderer detail",
            );
            assert_eq!(reported.load(Ordering::Acquire), 0);
        }
    }

    #[test]
    fn renderer_detail_is_bounded_scalars_only() {
        for accepted in [
            json!({}),
            json!({ "waitedMs": 812 }),
            json!({ "guest": true, "providerId": "anthropic" }),
            json!({
                "a": 1, "b": 2, "c": 3, "d": 4, "e": 5, "f": 6, "g": 7,
                "h": 8, "i": 9, "j": 10, "k": 11, "l": 12,
                "holds": "account-restore:e:10/80,studio-sidebar-conversations:d:12/p"
            }),
            // `null` IS the absence: a page with no detail to add sends it
            // through JSON rather than omitting the argument, and refusing it
            // would refuse the common case.
            json!(null),
        ] {
            let reported = register();
            assert_eq!(
                report_boot_milestone(Ok(()), "session.restored", Some(accepted.clone()), &reported),
                BootMilestoneReportResult::recorded(),
                "{accepted} was refused",
            );
        }
        for refused in [
            // Not an object: `boot_event` would drop it silently.
            json!([1, 2, 3]),
            json!("session.restored"),
            json!(7),
            // Nested values: a log line is a flat record, and an object here is
            // the door through which a conversation title reaches main.log.
            json!({ "workspace": { "path": "C:/secret" } }),
            json!({ "ids": ["a"] }),
            // Unbounded text.
            json!({ "detail": "x".repeat(BOOT_MILESTONE_MAX_DETAIL_STRING + 1) }),
            // Too many keys.
            json!({
                "a": 1, "b": 2, "c": 3, "d": 4, "e": 5, "f": 6, "g": 7, "h": 8,
                "i": 9, "j": 10, "k": 11, "l": 12, "m": 13, "n": 14, "o": 15, "p": 16, "q": 17
            }),
            // A non-finite number does not survive JSON at all — it arrives as
            // `null`, which is not a scalar this accepts. Pinned as the shape
            // that REACHES the shell rather than as the `f64` the page held.
            json!({ "waitedMs": f64::NAN }),
            json!({ "waitedMs": f64::INFINITY }),
        ] {
            let reported = register();
            assert_eq!(
                report_boot_milestone(Ok(()), "session.restored", Some(refused.clone()), &reported),
                BootMilestoneReportResult::refused("boot_milestone_detail_invalid"),
                "{refused} was accepted",
            );
            assert_eq!(reported.load(Ordering::Acquire), 0);
        }
    }

    #[test]
    fn the_allowlist_fits_the_claim_register() {
        // The register is one bit per milestone. A fourth milestone added
        // without widening it would silently share a bit with the first.
        assert!(RENDERER_BOOT_MILESTONES.len() <= 8);
    }
}
