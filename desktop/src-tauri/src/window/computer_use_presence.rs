//! CU-PRESENCE-26n: what the person sees on the desktop while an agent
//! controls the computer (Maintainer, 26 Nov 2026: "nu se vede acel glow contur pe
//! marginea ecranului și nu apare nici mesaj de stop").
//!
//! Like Claude and Codex: a light along the edges of every screen, and a small
//! pill at the top of the main screen with Esc and a Stop button. Before, the
//! only Stop was inside Codevalanche (the Activity summary and the mini-window
//! a person had to open), so with Codevalanche behind another window nothing
//! showed that an agent was moving the mouse.
//!
//! The windows follow the Computer Use authority: shown while a session starts
//! or runs, hidden at once when it stops, yields to an approval card or the
//! state is unknown. The light takes no clicks and screenshots leave it out,
//! so the agent neither clicks it nor sees it in what it observes.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use codevalanche_desktop_domain_api::computer_use::{AppliedState, AuthorityListener, AuthoritySnapshot};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const GLOW_LABEL_PREFIX: &str = "computer-use-glow-";
pub const BAR_LABEL: &str = "computer-use-bar";
const GLOW_ROUTE: &str = "/studio/computer-use-glow";
const BAR_ROUTE: &str = "/studio/computer-use-bar";
/// The pill's window, in logical pixels: the widest pill (its label is capped
/// at 440 px in ui-library.css) plus room for its shadow.
const BAR_WIDTH: f64 = 720.0;
const BAR_HEIGHT: f64 = 56.0;

type Switch = Arc<dyn Fn(bool) + Send + Sync>;

/// The windows' switch, installed by the running app. The runtime reaches only
/// this, so code that merely builds the runtime (the unit tests) never links
/// the window code.
static SWITCH: OnceLock<Switch> = OnceLock::new();
static SHOWN: AtomicBool = AtomicBool::new(false);

/// Called once the shell knows its app and the origin its pages load from.
pub fn install(app: AppHandle, origin: String) {
    let _ = SWITCH.set(Arc::new(move |visible| {
        let (handle, origin) = (app.clone(), origin.clone());
        let _ = app.run_on_main_thread(move || {
            if visible {
                show(&handle, &origin);
            } else {
                hide(&handle);
            }
        });
    }));
}

/// Whether an agent holds the computer right now.
pub fn in_control(snapshot: &AuthoritySnapshot) -> bool {
    matches!(snapshot.applied_state, AppliedState::Starting | AppliedState::Active)
}

/// The Computer Use runtime calls this with every authority change.
pub fn listener() -> AuthorityListener {
    Arc::new(|snapshot| set_visible(in_control(&snapshot)))
}

/// Shows or hides the presence, once per change.
fn set_visible(visible: bool) {
    if SHOWN.swap(visible, Ordering::AcqRel) == visible {
        return;
    }
    if let Some(switch) = SWITCH.get() {
        switch(visible);
    }
}

fn show(app: &AppHandle, origin: &str) {
    let monitors = app.available_monitors().unwrap_or_default();
    for (index, monitor) in monitors.iter().enumerate() {
        let label = format!("{GLOW_LABEL_PREFIX}{index}");
        let Some(window) = app
            .get_webview_window(&label)
            .or_else(|| presence_window(app, &label, origin, GLOW_ROUTE))
        else {
            continue;
        };
        let _ = window.set_position(*monitor.position());
        let _ = window.set_size(*monitor.size());
        // The light never takes a click: the agent's clicks and the person's
        // reach the window under it.
        let _ = window.set_ignore_cursor_events(true);
        exclude_from_capture(&window);
        let _ = window.show();
    }
    let primary = app.primary_monitor().ok().flatten().or_else(|| monitors.first().cloned());
    if let (Some(monitor), Some(window)) = (
        primary,
        app.get_webview_window(BAR_LABEL)
            .or_else(|| presence_window(app, BAR_LABEL, origin, BAR_ROUTE)),
    ) {
        let (position, size) = bar_placement(*monitor.position(), *monitor.size(), monitor.scale_factor());
        let _ = window.set_size(size);
        let _ = window.set_position(position);
        let _ = window.show();
    }
}

fn hide(app: &AppHandle) {
    for window in presence_windows(app) {
        let _ = window.hide();
    }
}

/// Destroys the presence windows when the Studio closes (see
/// `destroy_auxiliary_windows`): they must not keep the process alive.
pub fn destroy_all(app: &AppHandle) {
    SHOWN.store(false, Ordering::Release);
    for window in presence_windows(app) {
        let _ = window.destroy();
    }
}

fn presence_windows(app: &AppHandle) -> Vec<WebviewWindow> {
    app.webview_windows()
        .into_iter()
        .filter(|(label, _)| is_presence_label(label))
        .map(|(_, window)| window)
        .collect()
}

pub fn is_presence_label(label: &str) -> bool {
    label == BAR_LABEL || label.starts_with(GLOW_LABEL_PREFIX)
}

/// Every Computer Use window opens through here: it shows one of the Studio's own pages.
///
/// The proxy admits a page only with the client cookie the Studio's bootstrap
/// set in the Studio's browser store, so a window with a store of its own shows
/// the words `proxy_client_unauthorized` instead of its page. Same store, same
/// environment options as the Studio, like Quick Ask. The window holds that
/// cookie, so it never leaves its page.
pub(crate) fn with_studio_browser_store<'a, R: tauri::Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    user_data_path: &std::path::Path,
    page: tauri::Url,
) -> WebviewWindowBuilder<'a, R, M> {
    super::with_browser_data_directory(builder, user_data_path, crate::MAIN_STUDIO_LABEL)
        .browser_extensions_enabled(super::STUDIO_CHROME.browser_extensions)
        .on_navigation(move |to| stays_on(&page, to))
}

fn stays_on(page: &tauri::Url, to: &tauri::Url) -> bool {
    to.origin() == page.origin() && to.path() == page.path()
}

fn presence_window(app: &AppHandle, label: &str, origin: &str, route: &str) -> Option<WebviewWindow> {
    let url = tauri::Url::parse(&format!("{origin}{route}")).ok()?;
    let state = app.try_state::<crate::commands::ShellState>()?;
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(url.clone()));
    with_studio_browser_store(builder, &state.user_data_path, url)
        .initialization_script(crate::default_theme::initialization_script())
        .title("Codevalanche Computer Use")
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .visible(false)
        .build()
        .ok()
}

/// The pill's window: centred at the top of the screen, a few pixels down.
pub fn bar_placement(
    monitor_position: PhysicalPosition<i32>,
    monitor_size: PhysicalSize<u32>,
    scale: f64,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    let width = ((BAR_WIDTH * scale).round() as u32).min(monitor_size.width);
    let height = (BAR_HEIGHT * scale).round() as u32;
    let x = monitor_position.x + ((monitor_size.width - width) / 2) as i32;
    let y = monitor_position.y + (6.0 * scale).round() as i32;
    (PhysicalPosition::new(x, y), PhysicalSize::new(width, height))
}

/// Screenshots, the agent's included, leave the light out.
#[cfg(target_os = "windows")]
fn exclude_from_capture(window: &WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE};
    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    // SAFETY: a live window of this process; the call only sets a display flag.
    unsafe {
        SetWindowDisplayAffinity(hwnd.0 as windows_sys::Win32::Foundation::HWND, WDA_EXCLUDEFROMCAPTURE);
    }
}

#[cfg(not(target_os = "windows"))]
fn exclude_from_capture(_window: &WebviewWindow) {}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(applied_state: AppliedState) -> AuthoritySnapshot {
        AuthoritySnapshot {
            instance_id: "test".into(),
            authority_epoch: 1,
            seq: 1,
            preference_enabled: Some(true),
            applied_state,
            pending_admissions: 0,
            pending_approvals: 0,
            in_flight_effects: 0,
            stop_error: None,
        }
    }

    #[test]
    fn the_presence_shows_only_while_an_agent_holds_the_computer() {
        assert!(in_control(&snapshot(AppliedState::Starting)));
        assert!(in_control(&snapshot(AppliedState::Active)));
        for state in [AppliedState::Yielded, AppliedState::Stopping, AppliedState::Stopped, AppliedState::Unknown] {
            assert!(!in_control(&snapshot(state)), "{state:?}");
        }
    }

    #[test]
    fn the_bar_sits_centred_at_the_top_of_its_screen() {
        let (position, size) = bar_placement(PhysicalPosition::new(1920, 0), PhysicalSize::new(3840, 2160), 2.0);
        assert_eq!(size, PhysicalSize::new(1440, 112));
        assert_eq!(position, PhysicalPosition::new(1920 + (3840 - 1440) / 2, 12));
        // A screen narrower than the pill never pushes it off the left edge.
        let (position, size) = bar_placement(PhysicalPosition::new(-800, 0), PhysicalSize::new(400, 600), 1.0);
        assert_eq!(size.width, 400);
        assert_eq!(position.x, -800);
    }

    #[test]
    fn a_window_that_holds_the_studio_cookie_never_leaves_its_page() {
        let url = |text: &str| tauri::Url::parse(text).expect(text);
        let page = url("http://127.1.2.3:20001/studio/computer-use-bar");
        assert!(stays_on(&page, &page));
        for elsewhere in [
            "http://127.1.2.3:20001/studio",
            "http://127.1.2.3:20002/studio/computer-use-bar",
            "http://127.0.0.1:20001/studio/computer-use-bar",
            "https://example.com/studio/computer-use-bar",
        ] {
            assert!(!stays_on(&page, &url(elsewhere)), "{elsewhere}");
        }
    }

    #[test]
    fn presence_windows_are_recognised_by_label() {
        assert!(is_presence_label("computer-use-bar"));
        assert!(is_presence_label("computer-use-glow-0"));
        assert!(is_presence_label("computer-use-glow-3"));
        assert!(!is_presence_label("computer-use-pip"));
        assert!(!is_presence_label("main-studio"));
    }
}
