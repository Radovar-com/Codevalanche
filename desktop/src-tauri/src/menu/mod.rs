//! The native application menu, rebuilt from Electron's template.
//!
//! WHAT THE SPIKE BANKED AND WHAT IT DID NOT (finding #9). `menuKeymap.get/set`
//! already validates and persists the renderer's keymap. What it never did was
//! turn those persisted overrides back into a native menu. Until that happens the
//! rebound chord is stored and ignored, which is the worst of both behaviours,
//! and Electron's menu authority cannot be deleted.
//!
//! THREE THINGS HAD TO BE PORTED, NOT TWO.
//!
//! 1. The template — labels, order, separators, roles — from
//!    the Electron `application-menu.cjs` (deleted with the shell).
//! 2. The accelerator vocabulary from the Electron `menu-keymap.cjs` (deleted). The
//!    renderer sends chords, never accelerator strings, and the host builds the
//!    string from a closed vocabulary so nothing a renderer says becomes
//!    arbitrary text in a native menu. muda's parser spells two of those keys
//!    differently from Electron (`Return` is `Enter`), and it REJECTS an
//!    unknown token rather than ignoring it, so the translation is validated
//!    here and an unspellable chord drops back to the shipped one.
//! 3. The roles Electron gets for free and Tauri does not have: zoom, DevTools,
//!    full screen and delete. Those become shell actions rather than silently
//!    missing items.
//!
//! WHAT CROSSES TO THE RENDERER. Exactly what crosses today: the action string,
//! on the channel named `codevalanche-desktop:menu-action`. `onMenuAction` in
//! `codevalanche-desktop-host-api.cjs` and the subscription in
//! `CodevalancheStudioShell.tsx` are unchanged, because from Studio's side
//! nothing about this moved.

mod keyboard_defaults;

use std::collections::BTreeMap;
use std::sync::Mutex;

use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::MAIN_STUDIO_LABEL;

/// The channel Studio already listens on. Renaming it would be a renderer change,
/// and the renderer is not part of this cutover.
pub const MENU_ACTION_EVENT: &str = "codevalanche-desktop:menu-action";

/// Zoom steps, matching Electron's `zoomIn`/`zoomOut` roles closely enough that
/// the same number of presses lands in the same place.
const ZOOM_STEP: f64 = 1.2;
const ZOOM_MIN: f64 = 0.25;
const ZOOM_MAX: f64 = 5.0;

/// What a menu item does when it is clicked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuAction {
    /// Emitted to the Studio window on [`MENU_ACTION_EVENT`].
    Renderer(&'static str),
    /// Handled in Rust, because Electron used a native role Tauri lacks.
    Shell(ShellAction),
    /// A muda predefined role handles it; nothing to dispatch.
    Native,
}

/// The menu behaviours the shell has to implement itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellAction {
    /// Electron's `actions.newWindow`.
    ///
    /// SEAM: a second Studio window cannot simply be created here — every
    /// DesktopHost command requires the exact `main-studio` label, so a second
    /// window would have the Studio's origin and none of its authority. The
    /// multi-window decision is Agent 0's; until it is made this focuses the
    /// existing window rather than opening one that half-works.
    NewWindow,
    ZoomIn,
    ZoomOut,
    ActualSize,
    ToggleFullScreen,
    ToggleDevTools,
    /// Electron's `delete` role: remove the current selection.
    DeleteSelection,
    /// macOS `front` role.
    BringAllToFront,
    /// SEAM for Agent C: `showAbout(updateInfo)` and `checkForUpdates(updateInfo)`
    /// are the updater's surface, not the shell's.
    ShowAbout,
    CheckForUpdates,
    /// File ▸ Exit, on every platform that is not macOS.
    ///
    /// NOT `PredefinedRole::Quit`, AND THAT IS THE WHOLE POINT (H92).
    /// muda's Windows handler for the predefined quit role is
    /// `PostQuitMessage(0)` (muda 0.19.3,
    /// `src/platform_impl/windows/mod.rs:1223`). `WM_QUIT` is read by
    /// `GetMessageW` and ends tao's message loop on the spot (tao 0.35.3,
    /// `src/platform_impl/windows/event_loop.rs:256` —
    /// `if !GetMessageW(..).as_bool() { break 'main 0; }`); it is never
    /// dispatched to a window, so no `WM_CLOSE` is sent and neither
    /// `WindowEvent::CloseRequested` nor `WindowEvent::Destroyed` is raised.
    /// Those two events are where this shell's orderly teardown lives
    /// (`lib.rs`: auxiliary windows destroyed, authorities shut down, runtime
    /// dropped, sidecar job closed), and tao's `LoopDestroyed` becomes
    /// `RunEvent::Exit` rather than the `RunEvent::ExitRequested` the shell
    /// listens for. A predefined quit on Windows would therefore skip every
    /// step the caption X runs.
    ///
    /// So Exit asks the Studio window to close, exactly as the caption button
    /// does, and the process ends the way it already ends. Never
    /// `process::exit`.
    ExitApplication,
    /// Ask the sidecar supervisor for one more process after it has given up.
    ///
    /// Handled in Rust and NOT emitted to the renderer: when the supervisor is
    /// `dead` the proxy answers `503 sidecar_restart_limit_reached` for every
    /// request, so a renderer round-trip is exactly the thing that cannot
    /// happen. The native menu is the surface that still works when the
    /// application's own transport does not.
    RestartSidecar,
}

/// The muda predefined roles this template uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PredefinedRole {
    Separator,
    Quit,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
    Minimize,
    Maximize,
    CloseWindow,
    About,
    Services,
    Hide,
    HideOthers,
    ShowAll,
}

/// One row of the template.
#[derive(Debug, Clone)]
pub struct MenuItemSpec {
    /// Stable menu id. Dispatch looks the action up by this, so it must not
    /// change without changing the lookup.
    pub id: &'static str,
    pub label: &'static str,
    /// The `lib/ui/keyboard-shortcuts.ts` row this accelerator belongs to, when
    /// the user is allowed to rebind it.
    pub row_id: Option<&'static str>,
    /// The binding the product ships with, and the provenance the settings
    /// screen pins.
    pub shipped_accelerator: Option<&'static str>,
    pub action: MenuAction,
    pub predefined: Option<PredefinedRole>,
}

/// One top-level menu.
#[derive(Debug, Clone)]
pub struct MenuSectionSpec {
    pub label: &'static str,
    pub items: Vec<MenuItemSpec>,
}

fn item(
    id: &'static str,
    label: &'static str,
    row_id: Option<&'static str>,
    shipped: Option<&'static str>,
    action: MenuAction,
) -> MenuItemSpec {
    MenuItemSpec {
        id,
        label,
        row_id,
        shipped_accelerator: shipped,
        action,
        predefined: None,
    }
}

fn role(
    id: &'static str,
    label: &'static str,
    shipped: Option<&'static str>,
    predefined: PredefinedRole,
) -> MenuItemSpec {
    MenuItemSpec {
        id,
        label,
        row_id: None,
        shipped_accelerator: shipped,
        action: MenuAction::Native,
        predefined: Some(predefined),
    }
}

fn separator(id: &'static str) -> MenuItemSpec {
    MenuItemSpec {
        id,
        label: "",
        row_id: None,
        shipped_accelerator: None,
        action: MenuAction::Native,
        predefined: Some(PredefinedRole::Separator),
    }
}

/// The whole template, as data.
///
/// It is data rather than builder calls so the parity test can compare it with
/// `application-menu.cjs` field by field instead of by eye.
pub fn application_menu_template(platform: &str) -> Vec<MenuSectionSpec> {
    let mut sections = Vec::new();

    // macOS puts the application menu first, before File, and expects the quit
    // and hide roles to live there. Electron's template does not carry it because
    // Codevalanche ships Windows first; the convention is required to be correct
    // on macOS, and finding #9 names it.
    if platform == "macos" {
        sections.push(MenuSectionSpec {
            label: "Codevalanche",
            items: vec![
                role(
                    "app-about",
                    "About Codevalanche",
                    None,
                    PredefinedRole::About,
                ),
                separator("app-sep-1"),
                role("app-services", "Services", None, PredefinedRole::Services),
                separator("app-sep-2"),
                role("app-hide", "Hide Codevalanche", None, PredefinedRole::Hide),
                role(
                    "app-hide-others",
                    "Hide Others",
                    None,
                    PredefinedRole::HideOthers,
                ),
                role("app-show-all", "Show All", None, PredefinedRole::ShowAll),
                separator("app-sep-3"),
                role("app-quit", "Quit Codevalanche", None, PredefinedRole::Quit),
            ],
        });
    }

    let mut file_items = vec![
        item(
            "menu-new-window",
            "New Window",
            Some("menu-new-window"),
            keyboard_defaults::accelerator("menu-new-window"),
            MenuAction::Shell(ShellAction::NewWindow),
        ),
        item(
            "menu-new-chat",
            "New Chat",
            Some("menu-new-chat"),
            keyboard_defaults::accelerator("menu-new-chat"),
            MenuAction::Renderer("new-chat"),
        ),
        item(
            "menu-open-folder",
            "Open Folder",
            Some("menu-open-folder"),
            keyboard_defaults::accelerator("menu-open-folder"),
            MenuAction::Renderer("open-folder"),
        ),
        separator("file-sep-1"),
        item(
            "menu-settings",
            "Settings",
            Some("menu-settings"),
            keyboard_defaults::accelerator("menu-settings"),
            MenuAction::Renderer("settings"),
        ),
        separator("file-sep-2"),
    ];
    // THE WAY OUT OF THE APPLICATION, AND WHO PERFORMS IT (H92).
    //
    // macOS is unchanged: the platform convention is Quit in the application
    // menu, the predefined role is what draws it there, and the File row keeps
    // the same role it has always had — on macOS muda maps it to AppKit's
    // `terminate:`, which Tauri observes as `RunEvent::ExitRequested`, so the
    // shell's session-end teardown does run.
    //
    // Everywhere else the predefined role is the wrong tool: see
    // `ShellAction::ExitApplication` for the muda/tao chain that makes it skip
    // `CloseRequested` and `Destroyed` entirely. The row keeps its label and
    // its Alt+F4 legend — which is the accelerator Windows already honours on
    // the caption button, not a new binding and not a rebindable row — and
    // closes the Studio window, which is the same path the caption X takes.
    if platform == "macos" {
        file_items.push(role(
            "menu-exit",
            "Exit",
            Some("Alt+F4"),
            PredefinedRole::Quit,
        ));
    } else {
        file_items.push(item(
            "menu-exit",
            "Exit",
            None,
            Some("Alt+F4"),
            MenuAction::Shell(ShellAction::ExitApplication),
        ));
    }
    sections.push(MenuSectionSpec {
        label: "File",
        items: file_items,
    });

    sections.push(MenuSectionSpec {
        label: "Edit",
        items: vec![
            role(
                "edit-undo",
                "Undo",
                Some("CmdOrCtrl+Z"),
                PredefinedRole::Undo,
            ),
            role(
                "edit-redo",
                "Redo",
                Some("CmdOrCtrl+Y"),
                PredefinedRole::Redo,
            ),
            separator("edit-sep-1"),
            role("edit-cut", "Cut", Some("CmdOrCtrl+X"), PredefinedRole::Cut),
            role(
                "edit-copy",
                "Copy",
                Some("CmdOrCtrl+C"),
                PredefinedRole::Copy,
            ),
            role(
                "edit-paste",
                "Paste",
                Some("CmdOrCtrl+V"),
                PredefinedRole::Paste,
            ),
            item(
                "edit-delete",
                "Delete",
                None,
                None,
                MenuAction::Shell(ShellAction::DeleteSelection),
            ),
            separator("edit-sep-2"),
            role(
                "edit-select-all",
                "Select All",
                Some("CmdOrCtrl+A"),
                PredefinedRole::SelectAll,
            ),
        ],
    });

    sections.push(MenuSectionSpec {
        label: "View",
        items: vec![
            item(
                "menu-toggle-sidebar",
                "Toggle Sidebar",
                Some("menu-toggle-sidebar"),
                keyboard_defaults::accelerator("menu-toggle-sidebar"),
                MenuAction::Renderer("toggle-sidebar"),
            ),
            item(
                "menu-toggle-terminal",
                "Toggle Terminal",
                Some("menu-toggle-terminal"),
                keyboard_defaults::accelerator("menu-toggle-terminal"),
                MenuAction::Renderer("toggle-terminal"),
            ),
            item(
                "menu-open-terminal",
                "Open Terminal",
                Some("menu-open-terminal"),
                keyboard_defaults::accelerator("menu-open-terminal"),
                MenuAction::Renderer("open-terminal"),
            ),
            item(
                "menu-toggle-file-tree",
                "Toggle File Tree",
                Some("menu-toggle-file-tree"),
                keyboard_defaults::accelerator("menu-toggle-file-tree"),
                MenuAction::Renderer("toggle-file-tree"),
            ),
            item(
                "menu-open-browser-tab",
                "Open Browser Tab",
                None,
                None,
                MenuAction::Renderer("open-browser-tab"),
            ),
            item(
                "menu-reload-browser-page",
                "Reload Browser Page",
                Some("menu-reload-browser-page"),
                keyboard_defaults::accelerator("menu-reload-browser-page"),
                MenuAction::Renderer("reload-browser-page"),
            ),
            item(
                "menu-toggle-side-panel",
                "Toggle Side Panel",
                Some("menu-toggle-side-panel"),
                keyboard_defaults::accelerator("menu-toggle-side-panel"),
                MenuAction::Renderer("toggle-side-panel"),
            ),
            item(
                "menu-find",
                "Find",
                Some("menu-find"),
                keyboard_defaults::accelerator("menu-find"),
                MenuAction::Renderer("find"),
            ),
            separator("view-sep-1"),
            item(
                "menu-previous-chat",
                "Previous Chat",
                Some("menu-previous-chat"),
                keyboard_defaults::accelerator("menu-previous-chat"),
                MenuAction::Renderer("previous-chat"),
            ),
            item(
                "menu-next-chat",
                "Next Chat",
                Some("menu-next-chat"),
                keyboard_defaults::accelerator("menu-next-chat"),
                MenuAction::Renderer("next-chat"),
            ),
            item(
                "menu-back",
                "Back",
                Some("menu-back"),
                keyboard_defaults::accelerator("menu-back"),
                MenuAction::Renderer("back"),
            ),
            item(
                "menu-forward",
                "Forward",
                Some("menu-forward"),
                keyboard_defaults::accelerator("menu-forward"),
                MenuAction::Renderer("forward"),
            ),
            separator("view-sep-2"),
            item(
                "menu-zoom-in",
                "Zoom In",
                Some("menu-zoom-in"),
                keyboard_defaults::accelerator("menu-zoom-in"),
                MenuAction::Shell(ShellAction::ZoomIn),
            ),
            item(
                "menu-zoom-out",
                "Zoom Out",
                Some("menu-zoom-out"),
                keyboard_defaults::accelerator("menu-zoom-out"),
                MenuAction::Shell(ShellAction::ZoomOut),
            ),
            item(
                "menu-actual-size",
                "Actual Size",
                Some("menu-actual-size"),
                keyboard_defaults::accelerator("menu-actual-size"),
                MenuAction::Shell(ShellAction::ActualSize),
            ),
            separator("view-sep-3"),
            item(
                "menu-full-screen",
                "Toggle Full Screen",
                Some("menu-full-screen"),
                keyboard_defaults::accelerator("menu-full-screen"),
                MenuAction::Shell(ShellAction::ToggleFullScreen),
            ),
            separator("view-sep-4"),
            item(
                "menu-devtools",
                "Toggle DevTools",
                Some("menu-devtools"),
                keyboard_defaults::accelerator("menu-devtools"),
                MenuAction::Shell(ShellAction::ToggleDevTools),
            ),
        ],
    });

    let mut window_items = vec![
        role(
            "window-minimize",
            "Minimize",
            Some("CmdOrCtrl+M"),
            PredefinedRole::Minimize,
        ),
        role("window-zoom", "Zoom", None, PredefinedRole::Maximize),
        role(
            "window-close",
            "Close",
            Some("CmdOrCtrl+W"),
            PredefinedRole::CloseWindow,
        ),
    ];
    if platform == "macos" {
        window_items.push(separator("window-sep-1"));
        window_items.push(item(
            "window-front",
            "Bring All to Front",
            None,
            None,
            MenuAction::Shell(ShellAction::BringAllToFront),
        ));
    }
    sections.push(MenuSectionSpec {
        label: "Window",
        items: window_items,
    });

    sections.push(MenuSectionSpec {
        label: "Help",
        items: vec![
            item(
                "help-about",
                "About Codevalanche",
                None,
                None,
                MenuAction::Shell(ShellAction::ShowAbout),
            ),
            item(
                "help-check-for-updates",
                "Check for Updates",
                None,
                None,
                MenuAction::Shell(ShellAction::CheckForUpdates),
            ),
            item(
                "help-provide-feedback",
                "Provide Feedback",
                None,
                None,
                MenuAction::Renderer("provide-feedback"),
            ),
            // No `row_id` and no shipped chord ON PURPOSE. A rebindable row
            // would have to exist in `lib/ui/keyboard-shortcuts.ts` and in all
            // seventeen settings locale bundles; a recovery affordance does not
            // need an accelerator, and an accidental one on a wedged machine is
            // the last thing anybody wants.
            item(
                "help-restart-sidecar",
                "Restart Sidecar",
                None,
                None,
                MenuAction::Shell(ShellAction::RestartSidecar),
            ),
        ],
    });

    sections
}

/// The same structural check `validateCodevalancheDesktopApplicationMenuTemplate`
/// makes, so a template edit that loses a menu fails here rather than at the
/// user.
pub fn validate_application_menu_template(sections: &[MenuSectionSpec]) -> Result<(), Vec<String>> {
    let mut errors = Vec::new();
    if sections.is_empty() {
        return Err(vec!["missing_template".into()]);
    }
    let labels: Vec<&str> = sections.iter().map(|section| section.label).collect();
    for required in ["File", "Edit", "View", "Window", "Help"] {
        if !labels.contains(&required) {
            errors.push(format!("missing_{}_menu", required.to_lowercase()));
        }
    }
    let help_labels: Vec<&str> = sections
        .iter()
        .find(|section| section.label == "Help")
        .map(|section| section.items.iter().map(|item| item.label).collect())
        .unwrap_or_default();
    for required in [
        "Check for Updates",
        "About Codevalanche",
        "Provide Feedback",
    ] {
        if !help_labels.contains(&required) {
            errors.push(format!(
                "missing_{}",
                required.to_lowercase().replace(' ', "_")
            ));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

/// The user's override for a row, or the shipped binding.
///
/// Port of `resolveCodevalancheDesktopMenuAccelerator`: a missing row uses the
/// shipped chord, while a present `null` is an intentional unassignment.
pub fn resolve_menu_accelerator(
    accelerators: &BTreeMap<String, Option<String>>,
    row_id: Option<&str>,
    shipped: Option<&str>,
) -> Option<String> {
    if let Some(value) = row_id.and_then(|row_id| accelerators.get(row_id)) {
        match value {
            None => return None,
            Some(value) if !value.is_empty() => return Some(value.to_owned()),
            Some(_) => {}
        }
    }
    shipped.map(|value| value.to_owned())
}

/// Translate an Electron accelerator into muda's spelling, or refuse it.
///
/// This is the same closed vocabulary `menu-keymap.cjs` builds, re-validated on
/// the way into a different parser. muda REJECTS an unknown token, and a rejected
/// accelerator fails the whole menu build, so a chord that cannot be spelled has
/// to be dropped here — the item keeps its label and loses its shortcut, which is
/// a working menu rather than no menu.
pub fn to_muda_accelerator(electron: &str) -> Option<String> {
    let electron = electron.trim();
    if electron.is_empty() {
        return None;
    }
    let (modifier_part, key_part) = match electron.rfind('+') {
        Some(index) => (&electron[..index], &electron[index + 1..]),
        None => ("", electron),
    };
    let mut modifiers = Vec::new();
    if !modifier_part.is_empty() {
        for token in modifier_part.split('+') {
            let normalized = match token.trim().to_ascii_lowercase().as_str() {
                "cmdorctrl" | "commandorcontrol" => "CmdOrCtrl",
                "ctrl" | "control" => "Ctrl",
                "alt" | "option" => "Alt",
                "shift" => "Shift",
                _ => return None,
            };
            modifiers.push(normalized);
        }
    }
    let key = translate_accelerator_key(key_part)?;
    // A menu accelerator with no modifier swallows a bare keypress for the whole
    // application, including while the user is typing. Function keys are the one
    // exception, exactly as `buildCodevalancheDesktopMenuAccelerator` allows.
    if modifiers.is_empty() && !is_function_key(&key) {
        return None;
    }
    modifiers.push(&key);
    Some(modifiers.join("+"))
}

fn translate_accelerator_key(value: &str) -> Option<String> {
    let translated = match value {
        // muda spells this one differently from Electron.
        "Return" | "Enter" => "Enter",
        "Esc" | "Escape" => "Esc",
        "Up" | "Down" | "Left" | "Right" | "Space" | "Home" | "End" | "PageUp" | "PageDown"
        | "Backspace" | "Delete" | "Insert" | "Tab" => value,
        _ if is_function_key(value) => value,
        _ if value.chars().count() == 1 => {
            let character = value.chars().next()?;
            if character.is_ascii_alphanumeric() {
                return Some(character.to_ascii_uppercase().to_string());
            }
            // The punctuation muda's parser accepts as a key.
            if matches!(
                character,
                '`' | '\\' | '[' | ']' | ',' | '=' | '-' | '.' | '\'' | ';' | '/'
            ) {
                return Some(character.to_string());
            }
            return None;
        }
        _ => return None,
    };
    Some(translated.to_owned())
}

fn is_function_key(value: &str) -> bool {
    value
        .strip_prefix('F')
        .and_then(|number| number.parse::<u8>().ok())
        .map(|number| (1..=24).contains(&number))
        .unwrap_or(false)
}

/// Where a clicked menu id goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MenuActionRoute {
    Renderer(&'static str),
    Shell(ShellAction),
    Ignored,
}

impl MenuActionRoute {
    /// Look a menu id up in the template. Unknown ids are ignored rather than
    /// guessed at.
    pub fn from_menu_id(id: &str) -> Self {
        for section in application_menu_template(std::env::consts::OS) {
            for item in section.items {
                if item.id != id {
                    continue;
                }
                return match item.action {
                    MenuAction::Renderer(action) => Self::Renderer(action),
                    MenuAction::Shell(action) => Self::Shell(action),
                    MenuAction::Native => Self::Ignored,
                };
            }
        }
        Self::Ignored
    }
}

/// The shell's own menu state: the zoom factor Electron's roles kept for us.
#[derive(Debug)]
pub struct MenuState {
    zoom: Mutex<f64>,
}

impl Default for MenuState {
    fn default() -> Self {
        Self {
            zoom: Mutex::new(1.0),
        }
    }
}

impl MenuState {
    /// Apply a step and return the new factor, clamped.
    pub fn step_zoom(&self, action: ShellAction) -> f64 {
        let Ok(mut zoom) = self.zoom.lock() else {
            return 1.0;
        };
        *zoom = match action {
            ShellAction::ZoomIn => (*zoom * ZOOM_STEP).min(ZOOM_MAX),
            ShellAction::ZoomOut => (*zoom / ZOOM_STEP).max(ZOOM_MIN),
            _ => 1.0,
        };
        *zoom
    }
}

/// Build the native menu from the template and the persisted overrides.
pub fn build_application_menu<R: Runtime>(
    app: &AppHandle<R>,
    accelerators: &BTreeMap<String, Option<String>>,
) -> tauri::Result<Menu<R>> {
    let sections = application_menu_template(std::env::consts::OS);
    if let Err(errors) = validate_application_menu_template(&sections) {
        crate::logging::warn(
            "application_menu_invalid",
            Some(serde_json::json!({ "code": "application_menu_invalid", "errors": errors })),
        );
    }
    let mut menu = MenuBuilder::new(app);
    for section in sections {
        let mut submenu = SubmenuBuilder::new(app, section.label);
        for spec in section.items {
            let accelerator =
                resolve_menu_accelerator(accelerators, spec.row_id, spec.shipped_accelerator)
                    .and_then(|value| to_muda_accelerator(&value));
            submenu = append_item(app, submenu, &spec, accelerator)?;
        }
        menu = menu.item(&submenu.build()?);
    }
    menu.build()
}

fn append_item<'m, R: Runtime>(
    app: &AppHandle<R>,
    submenu: SubmenuBuilder<'m, R, AppHandle<R>>,
    spec: &MenuItemSpec,
    accelerator: Option<String>,
) -> tauri::Result<SubmenuBuilder<'m, R, AppHandle<R>>> {
    use PredefinedRole::*;
    Ok(match spec.predefined {
        Some(Separator) => submenu.separator(),
        Some(Quit) => submenu.quit_with_text(spec.label),
        Some(Undo) => submenu.undo_with_text(spec.label),
        Some(Redo) => submenu.redo_with_text(spec.label),
        Some(Cut) => submenu.cut_with_text(spec.label),
        Some(Copy) => submenu.copy_with_text(spec.label),
        Some(Paste) => submenu.paste_with_text(spec.label),
        Some(SelectAll) => submenu.select_all_with_text(spec.label),
        Some(Minimize) => submenu.minimize_with_text(spec.label),
        Some(Maximize) => submenu.maximize_with_text(spec.label),
        Some(CloseWindow) => submenu.close_window_with_text(spec.label),
        // `about(None)` left this item DEAD on Windows: muda's Windows handler
        // only shows the dialog when `PredefinedMenuItemType::About` carries
        // `Some(metadata)` (see `show_about_dialog` in muda's windows platform
        // impl) -- with `None` the click matched no arm and silently did
        // nothing. `AboutMetadata::icon` is itself documented "Windows:
        // Unsupported", so there is no icon to carry here; name/version/
        // copyright are the fields this platform actually renders, sourced
        // the same way `tauri::menu::Menu::default()` does it, so this dialog
        // can never drift from the app's real package version. None of these
        // fields is the internal dev/build/commit stamp -- that stays out of
        // a dialog the OS renders with no "copy" affordance.
        Some(About) => {
            let pkg_info = app.package_info();
            let config = app.config();
            submenu.about(Some(tauri::menu::AboutMetadata {
                name: Some(pkg_info.name.clone()),
                version: Some(pkg_info.version.to_string()),
                copyright: config.bundle.copyright.clone(),
                authors: config.bundle.publisher.clone().map(|publisher| vec![publisher]),
                ..Default::default()
            }))
        }
        Some(Services) => submenu.services_with_text(spec.label),
        Some(Hide) => submenu.hide_with_text(spec.label),
        Some(HideOthers) => submenu.hide_others_with_text(spec.label),
        Some(ShowAll) => submenu.show_all_with_text(spec.label),
        None => {
            let mut builder = MenuItemBuilder::with_id(spec.id, spec.label);
            if let Some(accelerator) = accelerator {
                builder = builder.accelerator(accelerator);
            }
            let built = builder.build(app)?;
            submenu.item(&built)
        }
    })
}

/// Lot F — F3 (D-2): developer tools exist only in a debug build. The shipped
/// `tauri` dependency carries no `devtools` feature, so a release webview has
/// none to open (and `open_devtools` does not exist there); the Studio hides
/// the row through `capabilities.developerTools`.
#[cfg(debug_assertions)]
fn toggle_developer_tools<R: Runtime>(studio: &tauri::WebviewWindow<R>) {
    if studio.is_devtools_open() {
        studio.close_devtools();
    } else {
        studio.open_devtools();
    }
}

#[cfg(not(debug_assertions))]
fn toggle_developer_tools<R: Runtime>(_studio: &tauri::WebviewWindow<R>) {
    crate::logging::info("developer tools are not part of a release build", None);
}

/// Run a clicked menu item.
pub fn dispatch<R: Runtime>(app: &AppHandle<R>, route: MenuActionRoute) {
    let Some(studio) = app.get_webview_window(MAIN_STUDIO_LABEL) else {
        return;
    };
    match route {
        MenuActionRoute::Ignored => {}
        // The same channel name, carrying the same payload shape, that
        // `onMenuAction` has always delivered.
        //
        // `emit_to` rather than `emit`: Tauri's `Emitter::emit` broadcasts to
        // EVERY target no matter which handle it is called on, so `studio.emit`
        // would also deliver to the splash — and to any future user-browser
        // webview. Menu actions belong to the Studio window alone, which is the
        // same exact-label discipline the commands enforce.
        MenuActionRoute::Renderer(action) => {
            let _ = app.emit_to(
                tauri::EventTarget::webview_window(MAIN_STUDIO_LABEL),
                MENU_ACTION_EVENT,
                action,
            );
        }
        MenuActionRoute::Shell(action) => match action {
            ShellAction::NewWindow => {
                let _ = studio.set_focus();
            }
            ShellAction::ZoomIn | ShellAction::ZoomOut | ShellAction::ActualSize => {
                let factor = app
                    .try_state::<MenuState>()
                    .map(|state| state.step_zoom(action))
                    .unwrap_or(1.0);
                let _ = studio.set_zoom(factor);
            }
            ShellAction::ToggleFullScreen => {
                let currently = studio.is_fullscreen().unwrap_or(false);
                let _ = studio.set_fullscreen(!currently);
            }
            // Lot F — F3 (D-2): compiled only into a debug build.
            ShellAction::ToggleDevTools => toggle_developer_tools(&studio),
            ShellAction::DeleteSelection => {
                let _ = studio.eval("document.execCommand('delete')");
            }
            ShellAction::BringAllToFront => {
                for (_, window) in app.webview_windows() {
                    let _ = window.set_focus();
                }
            }
            // THE SAME DOOR THE CAPTION X USES.
            //
            // `close()` is a close REQUEST: it raises `CloseRequested` on the
            // Studio window, which is where the shell destroys the auxiliary
            // windows and shuts the authorities down, and then `Destroyed`,
            // which drops the runtime and closes the job object the sidecar
            // tree lives in. `destroy()` would skip both, and `process::exit`
            // would skip the whole application.
            ShellAction::ExitApplication => {
                let _ = studio.close();
            }
            ShellAction::RestartSidecar => {
                let outcome = restart_sidecar(app);
                crate::logging::info(
                    "menu_restart_sidecar",
                    Some(
                        serde_json::json!({ "code": "menu_restart_sidecar", "outcome": format!("{outcome:?}") }),
                    ),
                );
            }
            // Owned by the updater surface (Agent C). Logged rather than
            // silently dropped so an unwired item is visible in the boot log.
            ShellAction::ShowAbout | ShellAction::CheckForUpdates => {
                crate::logging::warn(
                    "menu_action_unwired",
                    Some(
                        serde_json::json!({ "code": "menu_action_unwired", "action": format!("{action:?}") }),
                    ),
                );
            }
        },
    }
}

/// Ask the supervisor for one more sidecar, through the runtime the shell owns.
///
/// THE LOCK IS HELD FOR ONE CALL AND THAT CALL DOES NOT BLOCK.
/// `request_sidecar_restart` publishes the transition and hands the launch to a
/// thread the supervisor owns, precisely so this mutex — which
/// `sidecar.getState` also takes — is never held across a readiness wait.
///
/// A shell with no runtime (the state was taken at shutdown, or its lock is
/// poisoned) reports `Stopped`: the application is going away and there is
/// nothing to recover.
///
/// `pub(crate)` since 2026-09-21 and for exactly one caller:
/// `commands::service_recovery::sidecar_request_restart`, the door the HTML
/// titlebar's `Help ▸ Restart Sidecar` row needs on Windows, where no native
/// menu is installed. One function, so the two surfaces cannot drift into two
/// recoveries.
pub(crate) fn restart_sidecar<R: Runtime>(
    app: &AppHandle<R>,
) -> crate::sidecar_supervisor::ManualRestartOutcome {
    use crate::sidecar_supervisor::ManualRestartOutcome;
    let Some(state) = app.try_state::<crate::commands::ShellState>() else {
        return ManualRestartOutcome::Stopped;
    };
    let Ok(runtime) = state.runtime.lock() else {
        return ManualRestartOutcome::Stopped;
    };
    match runtime.as_ref() {
        Some(runtime) => runtime.request_sidecar_restart(),
        None => ManualRestartOutcome::Stopped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_template_keeps_the_five_menus_and_the_three_help_items() {
        let template = application_menu_template("windows");
        assert!(validate_application_menu_template(&template).is_ok());
        let labels: Vec<&str> = template.iter().map(|section| section.label).collect();
        assert_eq!(labels, vec!["File", "Edit", "View", "Window", "Help"]);
    }

    /// The recovery affordance, on every platform.
    ///
    /// It is a SHELL action and never a renderer one: when the supervisor is
    /// `dead` the proxy answers `503 sidecar_restart_limit_reached` for every
    /// request, so a route through the renderer is exactly the route that
    /// cannot work. It carries no rebindable row either — a row would have to
    /// exist in `lib/ui/keyboard-shortcuts.ts` and in every settings locale
    /// bundle, and a recovery command does not need a chord.
    #[test]
    fn the_restart_sidecar_item_is_a_shell_action_on_every_platform() {
        for os in ["windows", "macos", "linux"] {
            let template = application_menu_template(os);
            let help = template
                .iter()
                .find(|section| section.label == "Help")
                .unwrap_or_else(|| panic!("{os} has no Help menu"));
            let item = help
                .items
                .iter()
                .find(|item| item.id == "help-restart-sidecar")
                .unwrap_or_else(|| panic!("{os} lost the sidecar recovery item"));
            assert_eq!(item.label, "Restart Sidecar");
            assert_eq!(item.action, MenuAction::Shell(ShellAction::RestartSidecar));
            assert_eq!(item.row_id, None);
            assert_eq!(item.shipped_accelerator, None);
            assert_eq!(item.predefined, None);
        }
        assert_eq!(
            MenuActionRoute::from_menu_id("help-restart-sidecar"),
            MenuActionRoute::Shell(ShellAction::RestartSidecar)
        );
    }

    /// H92: the way out of the application, and the path it takes.
    ///
    /// The File section must END in settings → separator → Exit, and on every
    /// platform but macOS that Exit must be a SHELL action rather than muda's
    /// predefined quit role, because the predefined role on Windows posts
    /// `WM_QUIT` and skips `CloseRequested`/`Destroyed` — the two events the
    /// orderly teardown hangs on. See `ShellAction::ExitApplication`.
    #[test]
    fn the_file_menu_ends_in_an_exit_that_closes_the_window_rather_than_the_process() {
        for os in ["windows", "linux"] {
            let template = application_menu_template(os);
            let file = template
                .iter()
                .find(|section| section.label == "File")
                .unwrap_or_else(|| panic!("{os} has no File menu"));
            let tail: Vec<&str> = file
                .items
                .iter()
                .rev()
                .take(3)
                .map(|item| item.id)
                .collect();
            assert_eq!(
                tail,
                vec!["menu-exit", "file-sep-2", "menu-settings"],
                "{os}: Exit must follow the settings item and its separator"
            );
            let exit = file
                .items
                .iter()
                .find(|item| item.id == "menu-exit")
                .unwrap_or_else(|| panic!("{os} lost the exit item"));
            assert_eq!(exit.label, "Exit");
            assert_eq!(
                exit.predefined, None,
                "{os}: the predefined quit role skips the orderly close path"
            );
            assert_eq!(
                exit.action,
                MenuAction::Shell(ShellAction::ExitApplication),
                "{os}: Exit must run the shell's own close"
            );
            // The legend Windows already honours on the caption button — and
            // NOT a rebindable row, which would have to exist in
            // `lib/ui/keyboard-shortcuts.ts` and in every settings locale
            // bundle.
            assert_eq!(exit.shipped_accelerator, Some("Alt+F4"));
            assert_eq!(exit.row_id, None);
            assert_eq!(to_muda_accelerator("Alt+F4").unwrap(), "Alt+F4");
        }
    }

    /// macOS is untouched: Quit lives in the application menu, and the File row
    /// keeps the predefined role it has always had. There `terminate:` reaches
    /// the shell as `RunEvent::ExitRequested`, which the session-end teardown
    /// already handles.
    #[test]
    fn macos_keeps_the_predefined_quit_role_in_both_places() {
        let template = application_menu_template("macos");
        let app_quit = template
            .iter()
            .find(|section| section.label == "Codevalanche")
            .and_then(|section| section.items.iter().find(|item| item.id == "app-quit"))
            .expect("macOS keeps Quit in the application menu");
        assert_eq!(app_quit.predefined, Some(PredefinedRole::Quit));
        let file_exit = template
            .iter()
            .find(|section| section.label == "File")
            .and_then(|section| section.items.iter().find(|item| item.id == "menu-exit"))
            .expect("macOS keeps the File row");
        assert_eq!(file_exit.predefined, Some(PredefinedRole::Quit));
        assert_eq!(file_exit.action, MenuAction::Native);
    }

    #[test]
    fn macos_gains_the_application_menu_and_bring_all_to_front() {
        let template = application_menu_template("macos");
        assert_eq!(template[0].label, "Codevalanche");
        assert!(validate_application_menu_template(&template).is_ok());
        let window = template
            .iter()
            .find(|section| section.label == "Window")
            .unwrap();
        assert!(window
            .items
            .iter()
            .any(|item| item.label == "Bring All to Front"));
        // Windows must not grow a macOS-only row.
        let windows_window = application_menu_template("windows")
            .into_iter()
            .find(|section| section.label == "Window")
            .unwrap();
        assert!(!windows_window
            .items
            .iter()
            .any(|item| item.label == "Bring All to Front"));
    }

    #[test]
    fn a_persisted_override_wins_explicit_null_suppresses_and_missing_uses_shipped() {
        let mut accelerators = BTreeMap::new();
        accelerators.insert("menu-find".to_owned(), Some("CmdOrCtrl+Shift+F".to_owned()));
        accelerators.insert("menu-back".to_owned(), None);

        assert_eq!(
            resolve_menu_accelerator(&accelerators, Some("menu-find"), Some("CmdOrCtrl+F"))
                .unwrap(),
            "CmdOrCtrl+Shift+F"
        );
        assert_eq!(
            resolve_menu_accelerator(&accelerators, Some("menu-back"), Some("CmdOrCtrl+[")),
            None
        );
        assert_eq!(
            resolve_menu_accelerator(&accelerators, None, Some("CmdOrCtrl+M")).unwrap(),
            "CmdOrCtrl+M"
        );
        assert_eq!(resolve_menu_accelerator(&accelerators, None, None), None);
    }

    #[test]
    fn every_shipped_accelerator_survives_the_translation_into_mudas_spelling() {
        for section in application_menu_template("macos") {
            for spec in section.items {
                let Some(shipped) = spec.shipped_accelerator else {
                    continue;
                };
                assert!(
                    to_muda_accelerator(shipped).is_some(),
                    "{} ({shipped}) does not survive translation",
                    spec.label
                );
            }
        }
    }

    #[test]
    fn the_two_keys_electron_and_muda_spell_differently_are_translated() {
        assert_eq!(
            to_muda_accelerator("CmdOrCtrl+Return").unwrap(),
            "CmdOrCtrl+Enter"
        );
        assert_eq!(to_muda_accelerator("Alt+Esc").unwrap(), "Alt+Esc");
        assert_eq!(to_muda_accelerator("CmdOrCtrl+`").unwrap(), "CmdOrCtrl+`");
        assert_eq!(
            to_muda_accelerator("CmdOrCtrl+Shift+=").unwrap(),
            "CmdOrCtrl+Shift+="
        );
        assert_eq!(to_muda_accelerator("CmdOrCtrl+-").unwrap(), "CmdOrCtrl+-");
        assert_eq!(to_muda_accelerator("CmdOrCtrl+o").unwrap(), "CmdOrCtrl+O");
    }

    #[test]
    fn an_unspellable_chord_is_dropped_rather_than_handed_to_the_parser() {
        // A bare key would swallow the keystroke application-wide.
        assert_eq!(to_muda_accelerator("A"), None);
        // A function key is the documented exception.
        assert_eq!(to_muda_accelerator("F11").unwrap(), "F11");
        // Nothing a renderer invents becomes arbitrary menu text.
        assert_eq!(to_muda_accelerator("Meta+X"), None);
        assert_eq!(to_muda_accelerator("CmdOrCtrl+NotAKey"), None);
        assert_eq!(to_muda_accelerator("CmdOrCtrl+é"), None);
        assert_eq!(to_muda_accelerator(""), None);
    }

    #[test]
    fn menu_ids_route_to_the_action_the_renderer_already_handles() {
        assert_eq!(
            MenuActionRoute::from_menu_id("menu-new-chat"),
            MenuActionRoute::Renderer("new-chat")
        );
        assert_eq!(
            MenuActionRoute::from_menu_id("menu-toggle-side-panel"),
            MenuActionRoute::Renderer("toggle-side-panel")
        );
        assert_eq!(
            MenuActionRoute::from_menu_id("menu-devtools"),
            MenuActionRoute::Shell(ShellAction::ToggleDevTools)
        );
        assert_eq!(
            MenuActionRoute::from_menu_id("not-a-menu-id"),
            MenuActionRoute::Ignored
        );
    }

    #[test]
    fn menu_ids_are_unique_so_dispatch_cannot_be_ambiguous() {
        for platform in ["windows", "macos"] {
            let mut seen = std::collections::BTreeSet::new();
            for section in application_menu_template(platform) {
                for item in section.items {
                    assert!(seen.insert(item.id.to_owned()), "duplicate id {}", item.id);
                }
            }
        }
    }

    #[test]
    fn zoom_steps_and_clamps_the_way_the_roles_it_replaces_did() {
        let state = MenuState::default();
        let bigger = state.step_zoom(ShellAction::ZoomIn);
        assert!((bigger - 1.2).abs() < 1e-9);
        let back = state.step_zoom(ShellAction::ZoomOut);
        assert!((back - 1.0).abs() < 1e-9);
        assert_eq!(state.step_zoom(ShellAction::ActualSize), 1.0);

        for _ in 0..40 {
            state.step_zoom(ShellAction::ZoomIn);
        }
        assert_eq!(state.step_zoom(ShellAction::ZoomIn), ZOOM_MAX);
        for _ in 0..80 {
            state.step_zoom(ShellAction::ZoomOut);
        }
        assert_eq!(state.step_zoom(ShellAction::ZoomOut), ZOOM_MIN);
    }
}
