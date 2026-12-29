//! The wiring between the Tauri IPC surface and Agent B's contract adapters.
//!
//! WHAT THIS FILE IS. Agent B's `commands/*.rs` modules are validate→delegate→
//! validate: each owns a `PATHS` list, a `validate_request`, a `validate_response`
//! and a `dispatch` generic over an authority trait. None of that is reachable
//! from a webview on its own. This file is the reachable part — one
//! `#[tauri::command]` shim per DesktopHost method, the registry the shims
//! delegate through, and the table the manifest gates compare against. It does
//! not contain product behaviour and does not edit Agent B's modules.
//!
//! ONE SHIM PER METHOD, PATH BAKED IN. The alternative was one command per group
//! taking a `path` argument, which is twelve doors onto sixty-six guarantees and
//! lets a compromised renderer pick which one it walks through. Here the path is
//! a literal in the shim, the renderer chooses only which command name to invoke,
//! and the ACL enumerates every one of them. Spike finding #2 forbids relying on
//! Tauri's default custom-command behaviour; this is the other half of that rule.
//!
//! **SUBSCRIPTIONS ARE NOT COMMANDS.** Eight of the seventy-four methods are
//! `kind: "subscription"` in `lib/desktop/codevalancheDesktopHostContract.ts`.
//! In the Electron preload they are `ipcRenderer.on` — there is NO invoke door
//! for them, and the P1000 registry pins that fact ("no_public_renderer_invoke").
//! Giving them a Tauri command would widen the surface past the shell being
//! replaced, so they are wired as Tauri events instead and carry the same channel
//! names the renderer listens on. 103 methods = 95 commands + 8 events.
//!
//! FAIL-CLOSED UNTIL AN AUTHORITY IS REGISTERED. The authority traits have no
//! production implementations yet — those are the existing `.cjs`/Rust
//! authorities that Agents B and E are still porting. A shim whose group has no
//! registered authority returns `host_authority_unavailable` rather than a
//! fabricated success. That is the honest state of the surface and it is visible
//! from the renderer, not hidden behind a stub that looks like it works.

use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};

use serde_json::{json, Value};
use tauri::{Emitter, State, WebviewWindow};

use crate::commands::{
    account_auth, app_shell, cli_update, mobile_bridge, platform, power, pty, remote_pcs, security_state,
    update, user_browser, workspace_selection, ShellState,
};
use crate::contract::authorize_main_studio_caller;

/// The refusal a shim returns before any authority is consulted.
pub(crate) const UNAUTHORIZED: &str = "unauthorized_sender";
/// The refusal a shim returns when its group has no registered authority.
pub const AUTHORITY_UNAVAILABLE: &str = "host_authority_unavailable";

// ---------------------------------------------------------------------------
// Groups and the authority registry
// ---------------------------------------------------------------------------

/// The adapter modules a shim can delegate into.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum HostGroup {
    AccountAuth,
    AppShell,
    CliUpdate,
    MobileBridge,
    Platform,
    Power,
    Pty,
    RemotePcs,
    SecurityState,
    Update,
    UserBrowser,
    WorkspaceSelection,
}

impl HostGroup {
    pub fn name(self) -> &'static str {
        match self {
            Self::AccountAuth => "accountAuth",
            Self::AppShell => "appShell",
            Self::CliUpdate => "cliUpdate",
            Self::MobileBridge => "mobileBridge",
            Self::Platform => "platform",
            Self::Power => "power",
            Self::Pty => "pty",
            Self::RemotePcs => "remotePcs",
            Self::SecurityState => "securityState",
            Self::Update => "update",
            Self::UserBrowser => "userBrowser",
            Self::WorkspaceSelection => "workspaceSelection",
        }
    }
}

/// What an authority does: take a contract path and a validated request, answer.
///
/// Every one of Agent B's traits reduces to this signature, so the registry
/// holds one closure shape rather than eleven boxed traits. The adapter's own
/// `dispatch` still runs on both sides of it — this is the delegation target in
/// the middle of validate→delegate→validate, not a way around either half.
pub type HostInvoke = Arc<dyn Fn(&str, &Value) -> Value + Send + Sync>;

/// The authorities registered for this launch.
///
/// SEAM FOR AGENTS B AND E: call `register` once per group as the real authority
/// lands. Until then the group's commands refuse. Registration is late-bound on
/// purpose — the PTY and process-supervisor authorities cannot exist before the
/// sidecar does.
#[derive(Default)]
pub struct HostAuthorities {
    registered: RwLock<BTreeMap<HostGroup, HostInvoke>>,
}

impl HostAuthorities {
    pub fn register(&self, group: HostGroup, invoke: HostInvoke) {
        if let Ok(mut registered) = self.registered.write() {
            registered.insert(group, invoke);
        }
    }

    pub fn get(&self, group: HostGroup) -> Option<HostInvoke> {
        self.registered
            .read()
            .ok()
            .and_then(|registered| registered.get(&group).cloned())
    }

    /// Which groups can currently answer. Reported in the boot log so an
    /// unwired group is visible rather than discovered by a user.
    pub fn registered_groups(&self) -> Vec<HostGroup> {
        self.registered
            .read()
            .map(|registered| registered.keys().copied().collect())
            .unwrap_or_default()
    }
}

/// Adapts the registry's closure to whichever authority trait a group's
/// `dispatch` expects.
///
/// The forwarding impls below exist because `dispatch` is generic over a sized
/// `A: XAuthority`, so a `dyn XAuthority` cannot be passed directly. Each impl is
/// one line and adds no behaviour.
struct ClosureAuthority<'a>(&'a (dyn Fn(&str, &Value) -> Value + Send + Sync));

macro_rules! forward_authority {
    ($($module:ident :: $trait_name:ident),* $(,)?) => {
        $(
            impl $module::$trait_name for ClosureAuthority<'_> {
                fn invoke(&self, path: &str, request: &Value) -> Value {
                    (self.0)(path, request)
                }
            }
        )*
    };
}

forward_authority!(
    account_auth::AccountAuthAuthority,
    cli_update::CliUpdateAuthority,
    mobile_bridge::MobileBridgeAuthority,
    platform::PlatformAuthority,
    power::PowerAuthority,
    pty::PtyAuthority,
    remote_pcs::RemotePcsAuthority,
    security_state::SecurityStateAuthority,
    update::UpdateAuthority,
    user_browser::UserBrowserAuthority,
    workspace_selection::WorkspaceSelectionAuthority,
);

// `notifications.publish` is the one authority whose trait method is named for
// what it does rather than for the dispatch shape.
impl app_shell::NotificationAuthority for ClosureAuthority<'_> {
    fn publish(&self, request: &Value) -> Value {
        (self.0)("notifications.publish", request)
    }
}

fn refusal(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

/// The gate every shim passes through.
///
/// Identical discipline to the five banked commands: the exact `main-studio`
/// label AND the exact runtime-bound origin, re-checked here rather than trusted
/// from the capability manifest. A user-browser window carrying the Studio's
/// origin still fails on the label; the Studio window navigated elsewhere still
/// fails on the origin.
pub(crate) fn authorize_studio_caller<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    state: &ShellState,
) -> Result<(), &'static str> {
    let current = window.url().map_err(|_| UNAUTHORIZED)?;
    authorize_main_studio_caller(window.label(), current.as_str(), &state.allowed_origin)
        .map_err(|_| UNAUTHORIZED)
}

/// Authorize, then hand the request to the group's own `dispatch`.
fn run(
    window: &WebviewWindow,
    state: &ShellState,
    authorities: &HostAuthorities,
    group: HostGroup,
    path: &'static str,
    request: Value,
) -> Value {
    if let Err(error) = authorize_studio_caller(window, state) {
        return refusal(error);
    }
    let Some(invoke) = authorities.get(group) else {
        return refusal(AUTHORITY_UNAVAILABLE);
    };
    let authority = ClosureAuthority(invoke.as_ref());
    match group {
        HostGroup::AccountAuth => account_auth::dispatch(&authority, path, &request),
        HostGroup::AppShell => app_shell::dispatch(&authority, &request),
        HostGroup::CliUpdate => cli_update::dispatch(&authority, path, &request),
        HostGroup::MobileBridge => mobile_bridge::dispatch(&authority, path, &request),
        HostGroup::Platform => platform::dispatch(&authority, path, &request),
        HostGroup::Power => power::dispatch(&authority, path, &request),
        HostGroup::Pty => pty::dispatch(&authority, path, &request),
        HostGroup::RemotePcs => remote_pcs::dispatch(&authority, path, &request),
        HostGroup::SecurityState => security_state::dispatch(&authority, path, &request),
        HostGroup::Update => update::dispatch(&authority, path, &request),
        HostGroup::UserBrowser => user_browser::dispatch(&authority, path, &request),
        HostGroup::WorkspaceSelection => workspace_selection::dispatch(&authority, path, &request),
    }
}

fn dispatch_blocking_authority(
    group: HostGroup,
    path: &'static str,
    request: Value,
    invoke: HostInvoke,
) -> Value {
    let authority = ClosureAuthority(invoke.as_ref());
    match group {
        HostGroup::AccountAuth => account_auth::dispatch(&authority, path, &request),
        HostGroup::Update => update::dispatch(&authority, path, &request),
        // Several PCs: every call may wait on the network (a pinned TLS read).
        HostGroup::RemotePcs => remote_pcs::dispatch(&authority, path, &request),
        _ => refusal(AUTHORITY_UNAVAILABLE),
    }
}

async fn run_authority_on_worker(
    group: HostGroup,
    path: &'static str,
    request: Value,
    invoke: HostInvoke,
) -> Value {
    tauri::async_runtime::spawn_blocking(move || dispatch_blocking_authority(group, path, request, invoke))
        .await
        .unwrap_or_else(|_| refusal(AUTHORITY_UNAVAILABLE))
}

// ---------------------------------------------------------------------------
// The shims
// ---------------------------------------------------------------------------

/// Generates the shim and the manifest row from one place.
///
/// The fn name and the contract path cannot drift apart because they are written
/// once; `WIRED_COMMANDS` is what `tests/command_wiring.rs` compares `build.rs`,
/// `permissions/desktop-host.toml` and `generate_handler!` against.
macro_rules! host_commands {
    ($($fn_name:ident => ($path:literal, $group:expr)),* $(,)?) => {
        $(
            // `async` moves every shim off the main thread and onto the async
            // runtime's pool. This is parity, not an optimization: Electron's
            // `ipcMain.handle` handlers are async, so no authority call ever
            // blocked its UI thread — while a sync Tauri command runs ON the
            // main thread, where a blocking authority (a dialog in particular:
            // `blocking_pick_folder` needs the event loop the call would be
            // occupying) deadlocks the window with no error and no log line.
            #[tauri::command]
            pub async fn $fn_name(
                window: WebviewWindow,
                state: State<'_, ShellState>,
                authorities: State<'_, HostAuthorities>,
                request: Value,
            ) -> Result<Value, ()> {
                if matches!($group, HostGroup::AccountAuth | HostGroup::Update | HostGroup::RemotePcs) {
                    if let Err(error) = authorize_studio_caller(&window, &state) {
                        return Ok(refusal(error));
                    }
                    let Some(invoke) = authorities.get($group) else {
                        return Ok(refusal(AUTHORITY_UNAVAILABLE));
                    };
                    let validated = match $group {
                        HostGroup::AccountAuth => account_auth::validate_request($path, &request),
                        HostGroup::Update => update::validate_request($path, &request),
                        HostGroup::RemotePcs => remote_pcs::validate_request($path, &request),
                        _ => unreachable!("only blocking groups enter this branch"),
                    };
                    if let Err(refusal) = validated {
                        return Ok(refusal.to_value());
                    }
                    return Ok(run_authority_on_worker($group, $path, request, invoke).await);
                }
                Ok(run(&window, &state, &authorities, $group, $path, request))
            }
        )*

        /// `(command name, contract path)` for every shim in this file.
        pub const WIRED_COMMANDS: &[(&str, &str)] = &[$((stringify!($fn_name), $path)),*];
    };
}

host_commands! {
    // accountAuth — 7 commands (accountAuth.onState is a subscription)
    account_auth_cancel => ("accountAuth.cancel", HostGroup::AccountAuth),
    account_auth_get_state => ("accountAuth.getState", HostGroup::AccountAuth),
    account_auth_list_accounts => ("accountAuth.listAccounts", HostGroup::AccountAuth),
    account_auth_sign_out => ("accountAuth.signOut", HostGroup::AccountAuth),
    account_auth_skip => ("accountAuth.skip", HostGroup::AccountAuth),
    account_auth_start => ("accountAuth.start", HostGroup::AccountAuth),
    account_auth_switch_account => ("accountAuth.switchAccount", HostGroup::AccountAuth),

    // appShell — 1 command (onMenuAction is a subscription, delivered by the menu)
    notifications_publish => ("notifications.publish", HostGroup::AppShell),

    // cliUpdates — 3 commands (cliUpdates.onProgress is a subscription; no
    // revert, owner 11 Oct 2026)
    cli_updates_get_state => ("cliUpdates.getState", HostGroup::CliUpdate),
    cli_updates_install => ("cliUpdates.install", HostGroup::CliUpdate),
    cli_updates_update => ("cliUpdates.update", HostGroup::CliUpdate),

    // mobileBridge — 10 commands
    mobile_bridge_approve_device => ("mobileBridge.approveDevice", HostGroup::MobileBridge),
    mobile_bridge_disable => ("mobileBridge.disable", HostGroup::MobileBridge),
    mobile_bridge_enable => ("mobileBridge.enable", HostGroup::MobileBridge),
    mobile_bridge_get_state => ("mobileBridge.getState", HostGroup::MobileBridge),
    mobile_bridge_list_devices => ("mobileBridge.listDevices", HostGroup::MobileBridge),
    mobile_bridge_open_pairing => ("mobileBridge.openPairing", HostGroup::MobileBridge),
    mobile_bridge_read_audit => ("mobileBridge.readAudit", HostGroup::MobileBridge),
    mobile_bridge_rename_device => ("mobileBridge.renameDevice", HostGroup::MobileBridge),
    mobile_bridge_revoke_all_devices => ("mobileBridge.revokeAllDevices", HostGroup::MobileBridge),
    mobile_bridge_revoke_device => ("mobileBridge.revokeDevice", HostGroup::MobileBridge),

    // platform — 5 commands
    app_icon_get => ("appIcon.get", HostGroup::Platform),
    app_icon_set => ("appIcon.set", HostGroup::Platform),
    app_icon_set_badge => ("appIcon.setBadge", HostGroup::Platform),
    computer_use_pip => ("computerUsePip", HostGroup::Platform),
    get_build_info => ("getBuildInfo", HostGroup::Platform),
    window_material_set => ("windowMaterial.set", HostGroup::Platform),

    // power — 3 commands (power.onEvent is a subscription)
    power_get_status => ("power.getStatus", HostGroup::Power),
    power_open_windows_power_settings => ("power.openWindowsPowerSettings", HostGroup::Power),
    power_publish_activity => ("power.publishActivity", HostGroup::Power),

    // pty — 8 commands (pty.subscribe is a subscription; owner 12 Oct 2026: no
    // tree, transcriptList, transcriptRead or transcriptExport — the bottom
    // panel that used them is gone)
    pty_close => ("pty.close", HostGroup::Pty),
    pty_interrupt => ("pty.interrupt", HostGroup::Pty),
    pty_list => ("pty.list", HostGroup::Pty),
    pty_plan => ("pty.plan", HostGroup::Pty),
    pty_replay => ("pty.replay", HostGroup::Pty),
    pty_resize => ("pty.resize", HostGroup::Pty),
    pty_start => ("pty.start", HostGroup::Pty),
    pty_write => ("pty.write", HostGroup::Pty),

    // remotePcs — 15 commands (several PCs, parts 4 to 6, 18 Dec 2026: Calculatoare)
    remote_pcs_answer_approval => ("remotePcs.answerApproval", HostGroup::RemotePcs),
    remote_pcs_answer_question => ("remotePcs.answerQuestion", HostGroup::RemotePcs),
    remote_pcs_check => ("remotePcs.check", HostGroup::RemotePcs),
    remote_pcs_connect => ("remotePcs.connect", HostGroup::RemotePcs),
    remote_pcs_discard => ("remotePcs.discard", HostGroup::RemotePcs),
    remote_pcs_follow_run => ("remotePcs.followRun", HostGroup::RemotePcs),
    remote_pcs_forget => ("remotePcs.forget", HostGroup::RemotePcs),
    remote_pcs_list => ("remotePcs.list", HostGroup::RemotePcs),
    remote_pcs_pending_commands => ("remotePcs.pendingCommands", HostGroup::RemotePcs),
    remote_pcs_read_conversations => ("remotePcs.readConversations", HostGroup::RemotePcs),
    remote_pcs_rename => ("remotePcs.rename", HostGroup::RemotePcs),
    remote_pcs_resend => ("remotePcs.resend", HostGroup::RemotePcs),
    remote_pcs_send => ("remotePcs.send", HostGroup::RemotePcs),
    remote_pcs_start_run => ("remotePcs.startRun", HostGroup::RemotePcs),
    remote_pcs_stop => ("remotePcs.stop", HostGroup::RemotePcs),

    // securityState — 6 commands (sidecar.onEvent is a subscription)
    safe_reset_apply => ("safeReset.apply", HostGroup::SecurityState),
    safe_reset_preview => ("safeReset.preview", HostGroup::SecurityState),
    secrets_connection_activate => ("secrets.connectionActivate", HostGroup::SecurityState),
    secrets_connection_create => ("secrets.connectionCreate", HostGroup::SecurityState),
    secrets_connection_discard => ("secrets.connectionDiscard", HostGroup::SecurityState),
    secrets_connection_delete => ("secrets.connectionDelete", HostGroup::SecurityState),
    secrets_connection_prepare => ("secrets.connectionPrepare", HostGroup::SecurityState),
    secrets_connections_list => ("secrets.connectionsList", HostGroup::SecurityState),
    secrets_delete => ("secrets.delete", HostGroup::SecurityState),
    secrets_list => ("secrets.list", HostGroup::SecurityState),
    secrets_set => ("secrets.set", HostGroup::SecurityState),
    sidecar_get_state => ("sidecar.getState", HostGroup::SecurityState),

    // updates — 5 commands (no rollback,
    // owner 11 Oct 2026)
    updates_get_state => ("updates.getState", HostGroup::Update),
    updates_install_and_restart => ("updates.installAndRestart", HostGroup::Update),
    updates_install_on_quit => ("updates.installOnQuit", HostGroup::Update),
    updates_observe_restart => ("updates.observeRestart", HostGroup::Update),
    updates_open_staged_installer => ("updates.openStagedInstaller", HostGroup::Update),

    // userBrowser — 7 tab-lifecycle commands (onUserBrowserEvent is a subscription)
    user_browser_agent => ("userBrowser.agent", HostGroup::UserBrowser),
    user_browser_close_tab => ("userBrowser.closeTab", HostGroup::UserBrowser),
    user_browser_create_tab => ("userBrowser.createTab", HostGroup::UserBrowser),
    user_browser_eval_script => ("userBrowser.evalScript", HostGroup::UserBrowser),
    user_browser_navigate_tab => ("userBrowser.navigateTab", HostGroup::UserBrowser),
    user_browser_traverse_history => ("userBrowser.traverseHistory", HostGroup::UserBrowser),
    user_browser_set_tab_bounds => ("userBrowser.setTabBounds", HostGroup::UserBrowser),
    user_browser_set_tab_cutouts => ("userBrowser.setTabCutouts", HostGroup::UserBrowser),
    user_browser_set_tab_visibility => ("userBrowser.setTabVisibility", HostGroup::UserBrowser),

    // workspaceSelection — 3 commands, none of which takes a renderer-named path
    create_workspace_folder => ("createWorkspaceFolder", HostGroup::WorkspaceSelection),
    pick_github_import_folder => ("pickGithubImportFolder", HostGroup::WorkspaceSelection),
    pick_workspace_folder => ("pickWorkspaceFolder", HostGroup::WorkspaceSelection),
}

/// The seven methods `commands/mod.rs` implements directly rather than through an
/// authority. Five were the spike's banked commands; the sixth is the boot
/// milestone the renderer reports into the shell's own timeline, whose authority
/// is `crate::logging`; the seventh (f45) lists the installed editors. They appear here so the manifest gates see the whole
/// surface.
pub const SHELL_WIRED_COMMANDS: &[(&str, &str)] = &[
    ("boot_report_milestone", "boot.reportMilestone"),
    ("list_workspace_editors", "listWorkspaceEditors"),
    ("menu_keymap_get", "menuKeymap.get"),
    ("menu_keymap_set", "menuKeymap.set"),
    ("open_external", "openExternal"),
    ("open_workspace_in_editor", "openWorkspaceInEditor"),
    ("reveal_workspace", "revealWorkspace"),
];

/// PC load is registered separately, but also belongs to the public contract.
pub const HOST_LOAD_WIRED_COMMANDS: &[(&str, &str)] = {
    use crate::commands::host_load::HOST_LOAD_COMMANDS;
    &[
        (HOST_LOAD_COMMANDS[0], "hostLoad.snapshot"),
        (HOST_LOAD_COMMANDS[1], "hostLoad.unwatch"),
        (HOST_LOAD_COMMANDS[2], "hostLoad.watch"),
    ]
};

/// The eight subscriptions, and the channel each one keeps.
///
/// These are Tauri events, not commands. The names are the ones
/// `codevalanche-desktop-host-api.cjs` already uses, so the renderer's
/// subscription code is unchanged by the shell swap.
pub const SUBSCRIPTION_CHANNELS: &[(&str, &str)] = &[
    (
        "accountAuth.onState",
        "codevalanche-desktop:account-auth-event",
    ),
    (
        "cliUpdates.onProgress",
        "codevalanche-desktop:cli-update-event",
    ),
    ("hostLoad.onSnapshot", crate::host_load::HOST_LOAD_EVENT),
    ("onMenuAction", crate::menu::MENU_ACTION_EVENT),
    ("power.onEvent", "codevalanche-desktop:power-event"),
    ("pty.subscribe", "codevalanche-desktop:pty-event"),
    ("sidecar.onEvent", "codevalanche-desktop:sidecar-event"),
    (
        "userBrowser.onUserBrowserEvent",
        "codevalanche-desktop:user-browser-event",
    ),
];

/// The channel a subscription publishes on, or `None` if the path is not one.
pub fn subscription_channel(path: &str) -> Option<&'static str> {
    SUBSCRIPTION_CHANNELS
        .iter()
        .find(|(candidate, _)| *candidate == path)
        .map(|(_, channel)| *channel)
}

/// Build a publisher that delivers subscription frames to the Studio and to
/// nothing else.
///
/// WHY `emit_to` AND NOT `emit`. Tauri's `Emitter::emit` broadcasts to every
/// target regardless of which handle it is called on — a `WebviewWindow` handle
/// does not scope it. PTY frames carry terminal output, which is the most
/// sensitive stream in the product; broadcasting it to the splash today and to a
/// user-browser webview tomorrow is exactly the leak the exact-label discipline
/// exists to prevent. The target is pinned to `main-studio` here for the same
/// reason every command re-checks the label.
///
/// A frame emitted while the Studio does not exist is dropped rather than
/// queued: the window is created after readiness and destroyed on close, and a
/// queue would hand a later window an earlier session's output.
pub fn subscription_emitter<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    channel: &'static str,
) -> Arc<dyn Fn(Value) + Send + Sync> {
    Arc::new(move |frame: Value| {
        let _ = app.emit_to(
            tauri::EventTarget::webview_window(crate::MAIN_STUDIO_LABEL),
            channel,
            frame,
        );
    })
}

/// Every Tauri command name the DesktopHost surface needs, sorted.
///
/// This is the list `build.rs`, `permissions/desktop-host.toml` and
/// `generate_handler!` must all agree with. Window controls are added on top by
/// [`all_registered_command_names`]; they are shell operations, not DesktopHost
/// contract methods, and the census would reject them as orphans.
pub fn host_command_names() -> Vec<&'static str> {
    let mut names: Vec<&'static str> = WIRED_COMMANDS
        .iter()
        .chain(SHELL_WIRED_COMMANDS.iter())
        .map(|(name, _)| *name)
        .collect();
    names.sort_unstable();
    names
}

/// Every command name the manifest must enumerate: the DesktopHost surface plus
/// the shell operations the custom titlebar needs — the three window controls
/// and, since 2026-09-21, the sidecar recovery behind `Help ▸ Restart Sidecar`;
/// since 2026-09-25, the keyboard rows the shell performs itself
/// (`menu_run_shell_action`: zoom, full screen, DevTools, New Window).
/// None of those is a contract method, and the census would call them orphans,
/// so they are added here rather than to [`host_command_names`].
pub fn all_registered_command_names() -> Vec<&'static str> {
    let mut names = host_command_names();
    names.extend_from_slice(crate::commands::attachment_selection::ATTACHMENT_SELECTION_COMMANDS);
    // Shell-only, scoped to a pending Studio request. Neither command can read a credential.
    names.extend_from_slice(&["studio_custody_pending", "studio_custody_answer"]);
    names.push("real_browser_control");
    names.extend_from_slice(crate::commands::computer_use::COMPUTER_USE_COMMANDS);
    names.extend_from_slice(crate::commands::host_load::HOST_LOAD_COMMANDS);
    names.extend_from_slice(crate::commands::menu_shell::MENU_SHELL_COMMANDS);
    names.extend_from_slice(crate::commands::service_recovery::SERVICE_RECOVERY_COMMANDS);
    names.extend_from_slice(crate::commands::diagnostic_export::DIAGNOSTIC_EXPORT_COMMANDS);
    names.extend_from_slice(&["mix_post", "mix_post_cancel", "mix_projects"]);
    names.extend_from_slice(&[
        "mix_export_open",
        "mix_export_append",
        "mix_export_run",
        "mix_export_read",
        "mix_export_close",
    ]);
    names.extend_from_slice(crate::commands::voice_synthesis::VOICE_SYNTHESIS_COMMANDS);
    names.extend_from_slice(crate::window::controls::WINDOW_CONTROL_COMMANDS);
    // Lot E — E5 (Q87): the Studio's answer to a held close.
    names.extend_from_slice(crate::window::close_gate::CLOSE_GATE_COMMANDS);
    names.extend_from_slice(crate::window::page_watchdog::PAGE_WATCHDOG_COMMANDS);
    // Enumerated for the invoke handler/manifest; their separate permission
    // is granted only by the explicit isolated playlist runtime capability.
    names.extend_from_slice(crate::playlist_mode::COMMAND_NAMES);
    names.sort_unstable();
    names
}

/// Derive a Tauri command name from a DesktopHost path.
///
/// `pty.start` → `pty_start`, `accountAuth.getState` → `account_auth_get_state`.
/// Kept as a function rather than only as a table so the five banked commands —
/// named long before this file existed — can be checked against the same rule
/// everything else follows.
pub fn command_name_for_path(path: &str) -> String {
    let mut name = String::with_capacity(path.len() + 8);
    for character in path.chars() {
        if character == '.' {
            name.push('_');
        } else if character.is_ascii_uppercase() {
            name.push('_');
            name.push(character.to_ascii_lowercase());
        } else {
            name.push(character);
        }
    }
    name
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn r9_auth_and_update_dispatch_use_a_blocking_worker() {
        let source = include_str!("host_bridge.rs");
        let call = ["spawn_blocking", "(move || dispatch_blocking_authority("].concat();
        let shim_route = ["return Ok(run_authority_on_worker", "($group, $path, request, invoke).await);"].concat();
        assert!(
            source.contains(&call),
            "auth and update shims still dispatch synchronously on the async executor"
        );
        assert!(source.contains(&shim_route), "auth and update shims do not use the blocking worker");
    }

    #[test]
    fn r9_slow_auth_authority_does_not_delay_a_light_update_command() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("single-thread test runtime");
        let started = std::time::Instant::now();
        let (slow, (light, light_elapsed)) = runtime.block_on(async {
            tokio::join!(
                run_authority_on_worker(
                    HostGroup::AccountAuth,
                    "accountAuth.getState",
                    Value::Null,
                    Arc::new(|_, _| {
                        std::thread::sleep(std::time::Duration::from_millis(350));
                        json!({ "ok": false, "error": "account_auth_not_ready" })
                    }),
                ),
                async {
                    let answer = run_authority_on_worker(
                        HostGroup::Update,
                        "updates.getState",
                        Value::Null,
                        Arc::new(|_, _| json!({ "ok": false, "error": "light_authority" })),
                    ).await;
                    (answer, started.elapsed())
                },
            )
        });
        assert_eq!(slow["error"], "account_auth_not_ready");
        assert_eq!(light["error"], "light_authority");
        assert!(light_elapsed < std::time::Duration::from_millis(200),
            "the light command waited on the slow authority: {light_elapsed:?}");
    }

    #[test]
    fn the_surface_splits_into_group_shell_voice_pc_commands_and_eight_subscriptions() {
        assert_eq!(WIRED_COMMANDS.len(), 82);
        assert_eq!(SHELL_WIRED_COMMANDS.len(), 7);
        assert_eq!(HOST_LOAD_WIRED_COMMANDS.len(), 3);
        assert_eq!(SUBSCRIPTION_CHANNELS.len(), 8);
        assert_eq!(
            WIRED_COMMANDS.len()
                + SHELL_WIRED_COMMANDS.len()
                + HOST_LOAD_WIRED_COMMANDS.len()
                + crate::commands::voice_synthesis::WIRED_COMMANDS.len()
                + crate::commands::attachment_selection::WIRED_COMMANDS.len()
                + SUBSCRIPTION_CHANNELS.len(),
            103,
            "the census pins 103 DesktopHost methods"
        );
    }

    #[test]
    fn every_command_name_follows_the_same_rule_including_the_shell_wired_ones() {
        for (name, path) in WIRED_COMMANDS.iter().chain(SHELL_WIRED_COMMANDS.iter()).chain(HOST_LOAD_WIRED_COMMANDS.iter()) {
            assert_eq!(
                &command_name_for_path(path),
                name,
                "{path} does not derive {name}"
            );
        }
        // The rule itself, on the shapes that actually occur.
        assert_eq!(
            command_name_for_path("boot.reportMilestone"),
            "boot_report_milestone"
        );
        assert_eq!(command_name_for_path("pty.start"), "pty_start");
        assert_eq!(
            command_name_for_path("accountAuth.getState"),
            "account_auth_get_state"
        );
        assert_eq!(command_name_for_path("computerUsePip"), "computer_use_pip");
        assert_eq!(
            command_name_for_path("userBrowser.setTabVisibility"),
            "user_browser_set_tab_visibility"
        );
        assert_eq!(
            command_name_for_path("userBrowser.traverseHistory"),
            "user_browser_traverse_history"
        );
    }

    #[test]
    fn no_command_name_is_claimed_twice_and_none_collides_with_a_window_control() {
        let names = all_registered_command_names();
        let mut unique = names.clone();
        unique.dedup();
        assert_eq!(
            names.len(),
            unique.len(),
            "a command name is registered twice"
        );
        // 73 contract commands (f45 adds listWorkspaceEditors; Connections adds six instance-custody operations;
        // owner 10 Oct 2026: updates.installOnQuit; owner
        // 11 Oct 2026: no cliUpdates.revert, no updates.rollbackInfo/rollbackInstall;
        // #91, 11 Oct 2026: no mobileBridge.setScopes / setWrites; owner 12 Oct
        // 2026: no pty.tree / transcriptList / transcriptRead / transcriptExport;
        // several PCs, 18 Dec 2026: + mobileBridge.approveDevice and the six
        // remotePcs commands of Calculatoare)
        // + 5 Computer Use + 3 window controls + 1 sidecar
        // recovery + 1 keyboard menu door + 1 close question (Lot E — E5, Q87)
        // + 1 diagnostic export destination picker + 1 page watchdog heartbeat
        // (`window_page_heartbeat`, PAGE_WATCHDOG_COMMANDS; n10, 15 Nov 2026:
        // it was registered but never counted here, so this test was red).
        // The last seven groups are shell operations, not contract methods;
        // `tests/command_wiring.rs` keeps them out of the snapshot.
        assert_eq!(crate::window::page_watchdog::PAGE_WATCHDOG_COMMANDS, ["window_page_heartbeat"]);
        // 23 Dec 2026: + userBrowser.setTabCutouts (menus over a live page).
        // PC resources (18 Dec 2026): + 3 host-load commands (watch, unwatch, snapshot).
        assert!(names.contains(&"mix_post"));
        assert!(names.contains(&"mix_post_cancel") && names.contains(&"mix_projects"));
        assert!(names.contains(&"studio_custody_pending"));
        assert!(names.contains(&"studio_custody_answer"));
        assert_eq!(names.len(), 92 + 5 + 3 + 1 + 1 + 1 + 1 + 1 + 3 + 2 + 1 + 8 + crate::playlist_mode::COMMAND_NAMES.len());
        assert!(names.contains(&"host_load_watch"));
        assert!(names.contains(&"window_page_heartbeat"));
        assert!(names.contains(&"diagnostic_export_save"));
        assert!(!names.contains(&"cli_updates_revert"));
        assert!(!names.contains(&"updates_rollback_install"));
        assert!(!names.contains(&"updates_rollback_info"));
        assert!(!names.contains(&"cli_updates_recover_pending"));
        assert!(!names.contains(&"mobile_bridge_set_scopes"));
        assert!(!names.contains(&"mobile_bridge_set_writes"));
        assert!(!names.contains(&"pty_tree"));
        assert!(!names.contains(&"pty_transcript_list"));
        assert!(!names.contains(&"pty_transcript_read"));
        assert!(!names.contains(&"pty_transcript_export"));
        assert!(names.contains(&"sidecar_request_restart"));
        assert!(names.contains(&"menu_run_shell_action"));
        // `windowMaterial.set` derives `window_material_set`, which must not be
        // confusable with the window-control commands.
        assert!(names.contains(&"window_material_set"));
        assert!(names.contains(&"window_toggle_maximize"));
    }

    #[test]
    fn commands_and_subscriptions_partition_the_adapted_surface_exactly() {
        // A path is wired as a command or delivered as an event, never both and
        // never neither: the two lists must partition what Agent B adapts.
        let wired: Vec<&str> = WIRED_COMMANDS
            .iter()
            .chain(SHELL_WIRED_COMMANDS.iter())
            .chain(HOST_LOAD_WIRED_COMMANDS.iter())
            .chain(crate::commands::voice_synthesis::WIRED_COMMANDS.iter())
            .chain(crate::commands::attachment_selection::WIRED_COMMANDS.iter())
            .map(|(_, path)| *path)
            .collect();
        for (path, _) in SUBSCRIPTION_CHANNELS {
            assert!(
                !wired.contains(path),
                "{path} is a subscription but is also wired as a command"
            );
        }
        let adapted = crate::commands::adapted_command_paths();
        for path in &wired {
            assert!(adapted.contains(path), "{path} has no adapter");
        }
        for (path, _) in SUBSCRIPTION_CHANNELS {
            assert!(adapted.contains(path), "{path} has no adapter");
        }
        // Nothing Agent B adapts is left unreachable.
        for path in &adapted {
            let reachable = wired.contains(path)
                || SUBSCRIPTION_CHANNELS
                    .iter()
                    .any(|(subscription, _)| subscription == path);
            assert!(
                reachable,
                "{path} is adapted but neither wired nor delivered"
            );
        }
    }

    #[test]
    fn a_group_with_no_registered_authority_refuses_rather_than_answering() {
        let authorities = HostAuthorities::default();
        assert!(authorities.get(HostGroup::Pty).is_none());
        assert!(authorities.registered_groups().is_empty());

        authorities.register(
            HostGroup::Pty,
            Arc::new(|path: &str, _request: &Value| json!({ "ok": true, "path": path })),
        );
        assert!(authorities.get(HostGroup::Pty).is_some());
        assert_eq!(authorities.registered_groups(), vec![HostGroup::Pty]);
        // Registering one group does not answer for another.
        assert!(authorities.get(HostGroup::Update).is_none());
    }

    #[test]
    fn a_registered_authority_is_reached_through_the_groups_own_validation() {
        let authorities = HostAuthorities::default();
        let seen = Arc::new(RwLock::new(Vec::<String>::new()));
        let recorder = seen.clone();
        authorities.register(
            HostGroup::WorkspaceSelection,
            Arc::new(move |path: &str, _request: &Value| {
                recorder.write().unwrap().push(path.to_owned());
                json!({ "ok": true, "canceled": true, "path": Value::Null })
            }),
        );

        let invoke = authorities.get(HostGroup::WorkspaceSelection).unwrap();
        let authority = ClosureAuthority(invoke.as_ref());

        // A well-formed call reaches the authority and its answer survives.
        let accepted =
            workspace_selection::dispatch(&authority, "pickWorkspaceFolder", &Value::Null);
        assert_eq!(accepted["ok"], json!(true));
        assert_eq!(seen.read().unwrap().as_slice(), ["pickWorkspaceFolder"]);

        // A request the adapter refuses never reaches the authority at all —
        // the shim did not bypass the first half of validate→delegate→validate.
        let refused = workspace_selection::dispatch(
            &authority,
            "pickWorkspaceFolder",
            &json!({ "path": "C:\\Windows" }),
        );
        assert_eq!(refused["ok"], json!(false));
        assert_eq!(
            seen.read().unwrap().len(),
            1,
            "the authority was consulted anyway"
        );
    }

    #[test]
    fn the_pty_frame_sink_publishes_on_the_channel_the_electron_preload_used() {
        // `lib.rs` builds the PTY frame sink by looking this up and `expect`s it,
        // so a renamed path would panic the boot rather than silently drop
        // terminal output.
        assert_eq!(
            subscription_channel("pty.subscribe"),
            Some("codevalanche-desktop:pty-event")
        );
        assert_eq!(
            subscription_channel("pty.write"),
            None,
            "not a subscription"
        );
        assert_eq!(subscription_channel("nonsense"), None);
        for (path, channel) in SUBSCRIPTION_CHANNELS {
            assert_eq!(subscription_channel(path), Some(*channel));
        }
    }

    #[test]
    fn subscription_channels_keep_the_names_the_renderer_listens_on() {
        for (_, channel) in SUBSCRIPTION_CHANNELS {
            assert!(
                channel.starts_with("codevalanche-desktop:"),
                "{channel} is not a shipped channel name"
            );
        }
        assert_eq!(
            SUBSCRIPTION_CHANNELS
                .iter()
                .find(|(path, _)| *path == "onMenuAction")
                .map(|(_, channel)| *channel),
            Some(crate::menu::MENU_ACTION_EVENT)
        );
    }
}
