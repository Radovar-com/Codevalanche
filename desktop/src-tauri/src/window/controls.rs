//! Variant B: custom-drawn window controls, and the shell half of them.
//!
//! OWNER DECISION, FINAL. The Studio draws its own titlebar. Electron got this by
//! asking Windows for `titleBarStyle: 'hidden'` plus a `titleBarOverlay`, which
//! keeps the NATIVE caption buttons floating over renderer-drawn chrome. Tauri
//! has no equivalent, so the buttons themselves become product-layer React and
//! the shell supplies the three operations behind them.
//!
//! THE PLATFORM SPLIT IS NOT SYMMETRIC, ON PURPOSE.
//!
//! * **Windows and Linux** — `decorations: false`. There is no system caption
//!   strip at all; the renderer draws the whole top bar, marks it as a drag
//!   region, and calls the three commands below.
//! * **macOS** — `decorations: true` with `TitleBarStyle::Overlay` and the
//!   traffic lights inset into the strip. The native controls stay, positioned
//!   over renderer chrome. **No custom drawing on macOS**: hand-drawn traffic
//!   lights are instantly wrong to a Mac user (wrong hover states, wrong
//!   full-screen behaviour, wrong accessibility) and Tauri gives us the real
//!   ones for free.
//!
//! ## WINDOWS 11 SNAP LAYOUTS — HONEST CAVEAT
//!
//! Hovering the native maximize button on Windows 11 opens the Snap Layouts
//! flyout. With `decorations: false` there IS no native maximize button, so
//! **that flyout does not appear.** This is a real regression against Electron's
//! `titleBarStyle: 'hidden'`, which keeps the native buttons and therefore keeps
//! the flyout.
//!
//! Restoring it is not a matter of configuration. It requires the window
//! procedure to answer `WM_NCHITTEST` with `HTMAXBUTTON` while the cursor is over
//! the renderer-drawn maximize button, so the shell would have to know that
//! button's rectangle and subclass the window. Tauri/tao expose no hook for
//! either. What still works, unchanged: `Win`+`Z`, `Win`+arrow snapping, dragging
//! to a screen edge, and double-clicking the drag region to maximize. What is
//! lost: the hover flyout only. Recorded here rather than discovered later.

use serde_json::{json, Value};
use crate::commands::shell_reply::{Ack, CaptionClose, CaptionMinimize, CaptionToggle, Flag, Maximized, Refused};
use crate::commands::authorities::account_auth::{raising_state_sink, StateSink};
use tauri::{Manager, Runtime, WebviewWindow};

use super::skeleton_controls::authorize_window_caption;

/// The three commands the renderer's titlebar calls. Enumerated in `build.rs`
/// and `permissions/desktop-host.toml` like every other command; they are shell
/// operations rather than DesktopHost contract methods, so the census does not
/// see them.
pub const WINDOW_CONTROL_COMMANDS: &[&str] =
    &["window_close", "window_minimize", "window_toggle_maximize"];

/// The attribute the renderer puts on the draggable strip.
///
/// Tauri's injected drag script already treats `A`, `BUTTON`, `INPUT`, `SELECT`,
/// `TEXTAREA`, `LABEL`, `SUMMARY`, `[contenteditable]`, `[tabindex]` and the
/// interactive ARIA roles as click targets that block dragging — so the control
/// buttons need no opt-out as long as they are real `<button>` elements.
pub const DRAG_REGION_ATTRIBUTE: &str = "data-tauri-drag-region";

/// The strip height the chrome reserves, matching Electron's title bar overlay.
pub const TITLE_BAR_HEIGHT: f64 = 36.0;

/// How the window is built on this platform.
#[derive(Debug, Clone, PartialEq)]
pub struct TitlebarPlan {
    /// Whether the system draws a frame and caption.
    pub decorations: bool,
    /// macOS only: native traffic lights floating over renderer chrome.
    pub macos_overlay: bool,
    /// Whether the renderer supplies minimize/maximize/close buttons.
    pub renderer_draws_controls: bool,
    /// The height the renderer reserves for the strip.
    pub strip_height: f64,
    /// Why this platform gets this shape, for the boot log.
    pub rationale: &'static str,
}

pub fn titlebar_plan(platform: &str) -> TitlebarPlan {
    match platform {
        "macos" => TitlebarPlan {
            decorations: true,
            macos_overlay: true,
            renderer_draws_controls: false,
            strip_height: TITLE_BAR_HEIGHT,
            rationale: "native traffic lights over renderer chrome",
        },
        _ => TitlebarPlan {
            decorations: false,
            macos_overlay: false,
            renderer_draws_controls: true,
            strip_height: TITLE_BAR_HEIGHT,
            rationale: "renderer-drawn controls; no native caption strip",
        },
    }
}

/// Resolve the window a control acts on.
///
/// Always the Studio window by label, never `window` as passed in. A control
/// invoked from anywhere else has already failed `authorize_studio_caller`; this
/// makes the target explicit so a future second window cannot inherit the
/// buttons by accident.
fn studio_window<R: Runtime>(window: &WebviewWindow<R>) -> Option<WebviewWindow<R>> {
    window
        .app_handle()
        .get_webview_window(crate::MAIN_STUDIO_LABEL)
}

#[tauri::command]
pub fn window_minimize(window: WebviewWindow) -> Value {
    if let Err(error) = authorize_window_caption(&window) {
        return CaptionMinimize::send(Refused::new(error));
    }
    let Some(studio) = studio_window(&window) else {
        return CaptionMinimize::send(Refused::new("window_unavailable"));
    };
    match studio.minimize() {
        Ok(()) => CaptionMinimize::send(Ack { ok: Flag }),
        Err(_) => CaptionMinimize::send(Refused::new("window_minimize_failed")),
    }
}

/// One command rather than separate maximize/unmaximize.
///
/// The button is a toggle, and asking the renderer to track which state the
/// window is in would make the chrome and the window disagree the first time the
/// user double-clicked the drag region or hit `Win`+`Up` — neither of which goes
/// through the renderer at all.
#[tauri::command]
pub fn window_toggle_maximize(window: WebviewWindow) -> Value {
    if let Err(error) = authorize_window_caption(&window) {
        return CaptionToggle::send(Refused::new(error));
    }
    let Some(studio) = studio_window(&window) else {
        return CaptionToggle::send(Refused::new("window_unavailable"));
    };
    let maximized = studio.is_maximized().unwrap_or(false);
    let outcome = if maximized {
        studio.unmaximize()
    } else {
        studio.maximize()
    };
    match outcome {
        Ok(()) => CaptionToggle::send(Maximized { ok: Flag, maximized: !maximized }),
        Err(_) => CaptionToggle::send(Refused::new("window_maximize_failed")),
    }
}

#[tauri::command]
pub fn window_close(window: WebviewWindow) -> Value {
    if let Err(error) = authorize_window_caption(&window) {
        return CaptionClose::send(Refused::new(error));
    }
    let Some(studio) = studio_window(&window) else {
        return CaptionClose::send(Refused::new("window_unavailable"));
    };
    // `close` runs the close-requested path, so the runtime teardown in
    // `on_window_event` still happens; `destroy` would skip it and leave the
    // sidecar's Job object to the process exit.
    match studio.close() {
        Ok(()) => CaptionClose::send(Ack { ok: Flag }),
        Err(_) => CaptionClose::send(Refused::new("window_close_failed")),
    }
}

/// What a second launch (a click on the shortcut or the Start menu while
/// Codevalanche runs) does to the Studio window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecondLaunchRaise {
    /// Brought back: restored if minimized, shown if hidden, focused.
    Raise,
    /// Left hidden: the person already closed it and its durable cleanup is
    /// running; the process ends when that cleanup completes.
    LeaveClosing,
}

/// THE DECISION, pure so it is pinned without a window.
///
/// A Close hides the Studio first and keeps the process alive until the
/// durable cleanup has stopped every authority (`close_shutdown`), measured
/// at 13 s and more. A second launch inside that time is handed to this
/// dying instance. Raising the window then shows a Studio whose authorities
/// are being torn down, and the process ends under the person a moment
/// later. `reveal_studio` already refuses a late first paint for the same
/// reason; a second launch must not do what the first paint may not.
pub fn second_launch_raise(close: Option<&super::close_shutdown::CloseShutdown>) -> SecondLaunchRaise {
    // `has_started` is true from the cleanup's start until it completes (the
    // process then ends) or fails (the process stays and the Studio is shown
    // again), which is exactly the time the window must stay hidden.
    if close.is_some_and(|close| close.has_started()) {
        SecondLaunchRaise::LeaveClosing
    } else {
        SecondLaunchRaise::Raise
    }
}

/// True while the window exists. Windows can apply show/focus after this
/// worker returns. Only a destroyed window warrants the windowless exit.
pub fn restore_studio_after_failed_close<R: Runtime>(app: &tauri::AppHandle<R>) -> bool {
    restore_existing_studio(app.get_webview_window(crate::MAIN_STUDIO_LABEL), |studio| {
        let _ = studio.unminimize();
        match studio.show() {
            Ok(()) => { let _ = studio.set_focus(); }
            Err(error) => crate::logging::warn("studio restore request failed", Some(json!({ "error": error.to_string() }))),
        }
    })
}

fn restore_existing_studio<T>(window: Option<T>, show: impl FnOnce(T)) -> bool {
    let Some(window) = window else { return false };
    show(window);
    true
}

/// No window survived to retry from (the Studio was destroyed). `has_started`
/// is already false, so this ExitRequested runs the bounded session-end
/// teardown and leaves the process.
pub fn exit_without_studio<R: Runtime>(app: &tauri::AppHandle<R>) {
    crate::logging::warn("studio close cleanup failed without a window; exiting", None);
    app.exit(0);
}

/// `sink`, bringing the app back to the front when the browser half of a
/// sign-in ends. A Studio that is closing stays closing.
pub fn raising_after_sign_in<R: Runtime>(app: &tauri::AppHandle<R>, sink: StateSink) -> StateSink {
    let app = app.clone();
    raising_state_sink(sink, std::sync::Arc::new(move || {
        let close = app.try_state::<super::close_shutdown::CloseShutdown>();
        if second_launch_raise(close.as_deref()) == SecondLaunchRaise::Raise {
            crate::desktop_integration::show_studio(&app);
        }
    }))
}

/// A process whose start failed has nothing to raise: the launch opens the app once it is gone.
fn after_failed_start(failed: bool, otherwise: SecondLaunchRaise) -> SecondLaunchRaise {
    if failed { SecondLaunchRaise::LeaveClosing } else { otherwise }
}

/// The single-instance hand-over's window half (`lib.rs`).
pub fn raise_studio_for_second_launch<R: Runtime>(app: &tauri::AppHandle<R>) -> SecondLaunchRaise {
    let close = app.try_state::<super::close_shutdown::CloseShutdown>();
    let decision = after_failed_start(super::reopen_after_close::is_start_failed(), second_launch_raise(close.as_deref()));
    match decision {
        SecondLaunchRaise::Raise => {
            if let Some(window) = app.get_webview_window(crate::MAIN_STUDIO_LABEL) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        SecondLaunchRaise::LeaveClosing => {
            super::reopen_after_close::request();
            crate::logging::info("second launch arrived while the studio is closing; it opens again once the close completes", None)
        }
    }
    decision
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caption_answers_preserve_absent_fields() {
        assert_eq!(CaptionMinimize::send(Ack { ok: Flag }), json!({"ok":true}));
        for maximized in [false, true] {
            assert_eq!(CaptionToggle::send(Maximized { ok: Flag, maximized }), json!({"ok":true,"maximized":maximized}));
        }
        assert_eq!(CaptionClose::send(Refused::new("window_unavailable")), json!({"ok":false,"error":"window_unavailable"}));
    }

    #[test]
    fn a_launch_beside_a_failed_start_is_kept_for_after_it() {
        assert_eq!(after_failed_start(true, SecondLaunchRaise::Raise), SecondLaunchRaise::LeaveClosing);
        assert_eq!(after_failed_start(false, SecondLaunchRaise::Raise), SecondLaunchRaise::Raise);
        assert_eq!(after_failed_start(false, SecondLaunchRaise::LeaveClosing), SecondLaunchRaise::LeaveClosing);
    }

    #[test]
    fn delayed_show_after_failed_cleanup_keeps_the_existing_window_alive() {
        let mut pending_show = None;
        assert!(restore_existing_studio(Some(17), |window| pending_show = Some(window)));
        assert_eq!(pending_show, Some(17));
        assert!(!restore_existing_studio(None::<u8>, |_| panic!("window was destroyed")));
    }

    /// A second launch during a running Close cleanup leaves the hidden Studio
    /// hidden; before the Close, and after a cleanup that failed (the process
    /// stays and the window is shown again), it raises the window as always.
    #[test]
    fn a_second_launch_never_raises_a_studio_whose_close_cleanup_is_running() {
        use crate::window::close_shutdown::{CloseShutdown, RequestOutcome};
        use std::sync::mpsc;

        assert_eq!(second_launch_raise(None), SecondLaunchRaise::Raise, "no close state: raise");
        let close = CloseShutdown::default();
        assert_eq!(second_launch_raise(Some(&close)), SecondLaunchRaise::Raise, "running normally");

        let (release, released) = mpsc::channel::<Result<(), String>>();
        let (failed_tx, failed_rx) = mpsc::channel::<()>();
        let outcome = close
            .request_close(
                || Ok(()),
                || false,
                move || released.recv().unwrap_or(Ok(())),
                || {},
                move || {
                    let _ = failed_tx.send(());
                    // The window came back: the process stays.
                    true
                },
                || {},
            )
            .expect("the close starts");
        assert_eq!(outcome, RequestOutcome::Started);
        assert_eq!(
            second_launch_raise(Some(&close)),
            SecondLaunchRaise::LeaveClosing,
            "the cleanup is running: the hidden Studio is not brought back to die"
        );

        release.send(Err("cleanup failed".into())).expect("the worker waits");
        failed_rx
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the failed cleanup reports");
        assert_eq!(
            second_launch_raise(Some(&close)),
            SecondLaunchRaise::Raise,
            "a failed cleanup keeps the process: the window comes back"
        );
    }

    #[test]
    fn windows_drops_the_native_caption_and_macos_keeps_it() {
        let windows = titlebar_plan("windows");
        assert!(!windows.decorations);
        assert!(!windows.macos_overlay);
        assert!(windows.renderer_draws_controls);

        let macos = titlebar_plan("macos");
        assert!(macos.decorations, "Overlay requires decorations: true");
        assert!(macos.macos_overlay);
        assert!(
            !macos.renderer_draws_controls,
            "hand-drawn traffic lights are wrong on macOS"
        );

        // Linux follows Windows rather than silently becoming a third shape.
        assert_eq!(titlebar_plan("linux"), titlebar_plan("windows"));
    }

    #[test]
    fn both_platforms_reserve_the_same_strip_the_electron_overlay_asked_for() {
        assert_eq!(titlebar_plan("windows").strip_height, TITLE_BAR_HEIGHT);
        assert_eq!(titlebar_plan("macos").strip_height, TITLE_BAR_HEIGHT);
        assert_eq!(
            TITLE_BAR_HEIGHT as u32,
            crate::window::TITLE_BAR_HEIGHT,
            "the shell and the chrome must reserve the same height"
        );
    }

    #[test]
    fn the_three_controls_are_named_once_and_sorted() {
        assert_eq!(WINDOW_CONTROL_COMMANDS.len(), 3);
        let mut sorted = WINDOW_CONTROL_COMMANDS.to_vec();
        sorted.sort_unstable();
        assert_eq!(sorted, WINDOW_CONTROL_COMMANDS);
    }
}
