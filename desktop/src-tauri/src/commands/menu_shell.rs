//! The renderer's door to the menu rows the shell itself performs.
//!
//! WHY THIS EXISTS (settings audit R2, finding 1, 2026-09-25). Twenty keyboard
//! rows of `lib/ui/keyboard-shortcuts.ts` are native menu accelerators, and the
//! native menu is built on macOS alone (`src/lib.rs`: `if cfg!(target_os =
//! "macos")`). On Windows none of them did anything. The renderer now answers
//! those rows from its own keymap (`lib/ui/keyboard-desktop-menu.ts`); fourteen
//! of them are Studio actions it already handles, but six are shell actions —
//! New Window, Zoom In, Zoom Out, Actual Size, Toggle Full Screen and Toggle
//! DevTools — that only `menu::dispatch` performs, and nothing the renderer
//! could call reached it. This is that door, and nothing more.
//!
//! A CLOSED VOCABULARY, TAKEN FROM THE TEMPLATE. The request names a menu item
//! id. It is honoured only when the template item with that id is a
//! REBINDABLE keyboard row (`row_id` set) whose action is a shell action. That
//! is exactly the six rows above on every platform; Exit, Restart Sidecar,
//! Delete, About and Check for Updates carry no `row_id` and are refused, and
//! so is every renderer action and every unknown id. Nothing the renderer says
//! becomes anything but one of the template's own actions.
//!
//! ONE BEHAVIOUR, NOT A SECOND COPY OF IT. The body hands the action to
//! `crate::menu::dispatch`, the function the native menu event calls, so the
//! keyboard and the macOS menu cannot drift into two different zooms.
//!
//! IT IS A SHELL OPERATION, NOT A DesktopHost CONTRACT METHOD — the category of
//! the window controls and the sidecar recovery. It is published on the bridge's
//! `windowControls` key (which the contract census skips), enumerated in
//! `build.rs` and `permissions/desktop-host.toml`, and guarded by
//! `authorize_studio_caller` like every other command.

use crate::commands::shell_reply::{Ack, Flag, Refused, ShellMenu};
use serde_json::Value;
use tauri::{Manager, State, WebviewWindow};

use super::ShellState;
use crate::host_bridge::authorize_studio_caller;
use crate::menu::{application_menu_template, MenuAction, MenuActionRoute, ShellAction};

/// The one command this module registers.
pub const MENU_SHELL_COMMANDS: &[&str] = &["menu_run_shell_action"];

/// The refusal every desktop-host command gives a caller that is not the
/// Studio window on the bound origin.
const UNAUTHORIZED: &str = "unauthorized_sender";

/// No template row with that id is a keyboard row the shell performs.
const NOT_A_SHELL_KEYBOARD_ROW: &str = "menu_action_not_available";

/// An id longer than any template id is not one, and is not even looked up.
const MAX_MENU_ID_LEN: usize = 64;

/// The shell action a rebindable keyboard row of `platform`'s template runs.
///
/// `None` for an id the template does not carry, for an item that is not a
/// keyboard row (no `row_id`), and for an item whose action is not the shell's.
pub fn keyboard_shell_action(platform: &str, menu_id: &str) -> Option<ShellAction> {
    if menu_id.is_empty() || menu_id.len() > MAX_MENU_ID_LEN {
        return None;
    }
    application_menu_template(platform)
        .into_iter()
        .flat_map(|section| section.items)
        .find(|item| item.id == menu_id && item.row_id.is_some())
        .and_then(|item| match item.action {
            MenuAction::Shell(action) => Some(action),
            MenuAction::Renderer(_) | MenuAction::Native => None,
        })
}

/// Run a keyboard row's shell action on the Studio window.
///
/// Sync on purpose, like the window controls: every action here is a call on
/// the Studio window (`set_zoom`, `set_fullscreen`, `open_devtools`,
/// `set_focus`), the same calls the native menu event makes.
#[tauri::command]
pub fn menu_run_shell_action(
    window: WebviewWindow,
    state: State<'_, ShellState>,
    menu_id: String,
) -> Value {
    if authorize_studio_caller(&window, &state).is_err() {
        return ShellMenu::send(Refused::new(UNAUTHORIZED));
    }
    let Some(action) = keyboard_shell_action(std::env::consts::OS, &menu_id) else {
        return ShellMenu::send(Refused::new(NOT_A_SHELL_KEYBOARD_ROW));
    };
    crate::menu::dispatch(window.app_handle(), MenuActionRoute::Shell(action));
    ShellMenu::send(Ack { ok: Flag })
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEYBOARD_SHELL_ROWS: &[(&str, ShellAction)] = &[
        ("menu-new-window", ShellAction::NewWindow),
        ("menu-zoom-in", ShellAction::ZoomIn),
        ("menu-zoom-out", ShellAction::ZoomOut),
        ("menu-actual-size", ShellAction::ActualSize),
        ("menu-full-screen", ShellAction::ToggleFullScreen),
        ("menu-devtools", ShellAction::ToggleDevTools),
    ];

    #[test]
    fn exactly_the_six_keyboard_rows_the_shell_performs_are_honoured() {
        for platform in ["windows", "macos", "linux"] {
            for (menu_id, action) in KEYBOARD_SHELL_ROWS {
                assert_eq!(
                    keyboard_shell_action(platform, menu_id),
                    Some(*action),
                    "{platform}: {menu_id}"
                );
            }
            // Every shell action a keyboard row carries is in the list above:
            // a seventh one added to the template must be added here on purpose.
            let honoured: Vec<&str> = application_menu_template(platform)
                .into_iter()
                .flat_map(|section| section.items)
                .filter(|item| keyboard_shell_action(platform, item.id).is_some())
                .map(|item| item.id)
                .collect();
            let expected: Vec<&str> = KEYBOARD_SHELL_ROWS.iter().map(|(id, _)| *id).collect();
            assert_eq!(honoured, expected, "{platform}");
        }
    }

    #[test]
    fn shell_actions_without_a_keyboard_row_and_renderer_rows_are_refused() {
        for platform in ["windows", "macos"] {
            for menu_id in [
                // Shell actions with no `row_id`: reachable from their own
                // doors (the caption X, Help ▸ Restart Sidecar), never here.
                "menu-exit",
                "help-restart-sidecar",
                "edit-delete",
                "help-about",
                "help-check-for-updates",
                "window-front",
                // Renderer rows: the renderer runs those itself.
                "menu-new-chat",
                "menu-settings",
                "menu-toggle-sidebar",
                // Native roles and noise.
                "edit-copy",
                "window-close",
                "",
                "menu-zoom-in ",
                "MENU-ZOOM-IN",
                "menu-zoom-in-and-more-characters-than-any-template-id-ever-carries",
            ] {
                assert_eq!(
                    keyboard_shell_action(platform, menu_id),
                    None,
                    "{platform}: {menu_id:?}"
                );
            }
        }
    }

    #[test]
    fn the_command_is_named_once_and_is_not_a_contract_path() {
        assert_eq!(MENU_SHELL_COMMANDS, &["menu_run_shell_action"]);
        assert!(!crate::commands::adapted_command_paths().contains(&"menu.runShellAction"));
    }
}
