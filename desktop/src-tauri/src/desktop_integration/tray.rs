//! Item 21 (`trayIcon`): the notification-area icon.
//!
//! The menu has four rows — Open, New conversation, Quick Ask (only while that
//! feature is on), Quit — and a left click opens the Studio. Quit is the SAME
//! door as the caption X and File ▸ Exit: a close request on the Studio, so
//! the close gate still asks about running tasks and the ordinary teardown
//! runs. Nothing here keeps the process alive after the Studio closes: the
//! tray goes when the application does, as it always has.
//!
//! THE "AGENT WORKING" STATE. Read, not invented: the power authority already
//! holds the one activity snapshot of this launch — every live run in the
//! profile's Running list (renderer claims, any harness) plus the native
//! backend's own runs — and tells [`notify_agent_activity`] the count at each
//! of its reconciles, before it takes any lock of its own (on every publish,
//! on every native change, and every 15 s, which is also when an abandoned
//! lease expires). The tray only redraws when the
//! answer changes: no polling of its own, no cost while idle.

use std::sync::Mutex;

use tauri::image::Image;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

use super::words::{system_tray_words, TrayWords};

pub const TRAY_ID: &str = "codevalanche-tray";
pub const MENU_OPEN: &str = "codevalanche-tray-open";
pub const MENU_NEW_CONVERSATION: &str = "codevalanche-tray-new-conversation";
pub const MENU_QUICK_ASK: &str = "codevalanche-tray-quick-ask";
pub const MENU_QUIT: &str = "codevalanche-tray-quit";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    Open,
    NewConversation,
    QuickAsk,
    Quit,
}

/// The action a tray menu id names. Every other id (the application menu's,
/// on macOS) is not the tray's and is left alone.
pub fn tray_action(menu_id: &str) -> Option<TrayAction> {
    match menu_id {
        MENU_OPEN => Some(TrayAction::Open),
        MENU_NEW_CONVERSATION => Some(TrayAction::NewConversation),
        MENU_QUICK_ASK => Some(TrayAction::QuickAsk),
        MENU_QUIT => Some(TrayAction::Quit),
        _ => None,
    }
}

/// `Codevalanche`, or `Codevalanche — Agent working (2)`.
pub fn tooltip(words: &TrayWords, active_runs: usize) -> String {
    match active_runs {
        0 => "Codevalanche".to_owned(),
        1 => format!("Codevalanche \u{2014} {}", words.working),
        count => format!("Codevalanche \u{2014} {} ({count})", words.working),
    }
}

/// The working icon: the application icon with a filled dot in its lower
/// right corner, so the state reads at 16 px without relying on colour alone
/// (the dot has a dark ring that separates it from any icon colour).
///
/// `rgba` is `width * height * 4` bytes; anything else is returned unchanged.
pub fn badge_rgba(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut out = rgba.to_vec();
    let (w, h) = (width as usize, height as usize);
    if w == 0 || h == 0 || rgba.len() != w * h * 4 {
        return out;
    }
    let side = w.min(h) as f32;
    let radius = (side * 0.22).max(2.0);
    let ring = (side * 0.06).max(1.0);
    let cx = w as f32 - radius - ring;
    let cy = h as f32 - radius - ring;
    for y in 0..h {
        for x in 0..w {
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let distance = (dx * dx + dy * dy).sqrt();
            let colour: Option<[u8; 4]> = if distance <= radius {
                // The product's working green.
                Some([0x22, 0xC5, 0x5E, 0xFF])
            } else if distance <= radius + ring {
                Some([0x0B, 0x0F, 0x14, 0xFF])
            } else {
                None
            };
            if let Some(colour) = colour {
                let index = (y * w + x) * 4;
                out[index..index + 4].copy_from_slice(&colour);
            }
        }
    }
    out
}

/// The tray's state, managed on the app once the icon exists.
pub struct TrayActivity {
    words: &'static TrayWords,
    idle_icon: Option<Image<'static>>,
    working_icon: Option<Image<'static>>,
    /// The last count drawn; `None` before the first observation.
    shown: Mutex<Option<usize>>,
}

impl TrayActivity {
    /// Redraw only when the number of active runs changed.
    pub fn observe<R: Runtime>(&self, app: &AppHandle<R>, active_runs: usize) {
        {
            let mut shown = self.shown.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if *shown == Some(active_runs) {
                return;
            }
            *shown = Some(active_runs);
        }
        let Some(tray) = app.tray_by_id(TRAY_ID) else {
            return;
        };
        let _ = tray.set_tooltip(Some(tooltip(self.words, active_runs)));
        let icon = if active_runs > 0 { &self.working_icon } else { &self.idle_icon };
        if let Some(icon) = icon {
            let _ = tray.set_icon(Some(icon.clone()));
        }
    }
}

/// Create the tray icon, unless the signed feed switched `trayIcon` off.
///
/// Main thread (it is called from `setup`). Returns whether a tray exists.
pub fn install<R: Runtime>(app: &AppHandle<R>, user_data_path: &std::path::Path) -> bool {
    if super::feature_disabled(user_data_path, super::FEATURE_TRAY_ICON) {
        crate::logging::info("tray icon off: switched off by the signed feed", None);
        return false;
    }
    let words = system_tray_words();
    let quick_ask_on = cfg!(target_os = "windows")
        && !super::feature_disabled(user_data_path, super::FEATURE_GLOBAL_QUICK_ASK);
    let idle_icon = app.default_window_icon().map(|icon| icon.clone().to_owned());
    let working_icon = idle_icon.as_ref().map(|icon| {
        Image::new_owned(badge_rgba(icon.rgba(), icon.width(), icon.height()), icon.width(), icon.height())
    });

    let built = (|| -> tauri::Result<()> {
        let mut menu = MenuBuilder::new(app)
            .item(&MenuItemBuilder::with_id(MENU_OPEN, words.open).build(app)?)
            .item(&MenuItemBuilder::with_id(MENU_NEW_CONVERSATION, words.new_conversation).build(app)?);
        if quick_ask_on {
            menu = menu.item(&MenuItemBuilder::with_id(MENU_QUICK_ASK, words.quick_ask).build(app)?);
        }
        let menu = menu
            .item(&PredefinedMenuItem::separator(app)?)
            .item(&MenuItemBuilder::with_id(MENU_QUIT, words.quit).build(app)?)
            .build()?;
        let mut builder = TrayIconBuilder::with_id(TRAY_ID)
            .tooltip(tooltip(words, 0))
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(|app, event| {
                if let Some(action) = tray_action(event.id().as_ref()) {
                    run_tray_action(app, action);
                }
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    super::show_studio(tray.app_handle());
                }
            });
        if let Some(icon) = idle_icon.clone() {
            builder = builder.icon(icon);
        }
        builder.build(app)?;
        Ok(())
    })();
    if let Err(error) = built {
        // A shell without a tray is the shell it was before: log and go on.
        crate::shell_log!(Warn, "tray_icon_failed:{error}");
        return false;
    }
    app.manage(TrayActivity {
        words,
        idle_icon,
        working_icon,
        shown: Mutex::new(Some(0)),
    });
    crate::logging::info("tray icon ready", Some(serde_json::json!({ "quickAsk": quick_ask_on })));
    true
}

fn run_tray_action<R: Runtime>(app: &AppHandle<R>, action: TrayAction) {
    match action {
        TrayAction::Open => super::show_studio(app),
        TrayAction::NewConversation => {
            super::show_studio(app);
            super::studio_inbox::deliver(app, super::studio_inbox::InboxMessage::NewConversation);
        }
        TrayAction::QuickAsk => super::quick_ask::toggle(app),
        TrayAction::Quit => {
            // THE SAME DOOR AS THE CAPTION X (see `menu::dispatch`,
            // `ShellAction::ExitApplication`): a close request, so the close
            // gate and the ordinary teardown both run.
            if let Some(studio) = app.get_webview_window(crate::MAIN_STUDIO_LABEL) {
                super::show_studio(app);
                let _ = studio.close();
            } else {
                app.exit(0);
            }
        }
    }
}

/// Receives the active run count at every reconcile of the power authority.
pub type ActivityObserver = std::sync::Arc<dyn Fn(usize) + Send + Sync>;

static AGENT_ACTIVITY_OBSERVER: std::sync::OnceLock<ActivityObserver> = std::sync::OnceLock::new();

/// Install the one observer (the first wins: there is one tray per process).
pub fn set_agent_activity_observer(observer: ActivityObserver) {
    let _ = AGENT_ACTIVITY_OBSERVER.set(observer);
}

/// Called by the power authority. Without an observer (no tray, the feature
/// switched off, a unit test) this does nothing at all.
pub fn notify_agent_activity(active_runs: usize) {
    if let Some(observer) = AGENT_ACTIVITY_OBSERVER.get() {
        observer(active_runs);
    }
}

/// The power authority's activity callback, as the tray hears it.
///
/// It arrives on whatever thread reconciled (a command worker, the native
/// activity thread). The redraw is POSTED to the main thread and never waited
/// for: a tray call made off the main thread blocks until the main thread
/// answers, and the power authority must not wait on the UI.
pub fn activity_observer<R: Runtime>(app: AppHandle<R>) -> ActivityObserver {
    std::sync::Arc::new(move |active_runs| {
        if app.try_state::<TrayActivity>().is_none() {
            return;
        }
        let main = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(tray) = main.try_state::<TrayActivity>() {
                tray.observe(&main, active_runs);
            }
        });
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proxy::stopped_page::PageLanguage;

    #[test]
    fn only_the_tray_menu_ids_are_the_trays() {
        assert_eq!(tray_action(MENU_OPEN), Some(TrayAction::Open));
        assert_eq!(tray_action(MENU_NEW_CONVERSATION), Some(TrayAction::NewConversation));
        assert_eq!(tray_action(MENU_QUICK_ASK), Some(TrayAction::QuickAsk));
        assert_eq!(tray_action(MENU_QUIT), Some(TrayAction::Quit));
        assert_eq!(tray_action("file-new-chat"), None);
        assert_eq!(tray_action(""), None);
        // The application menu's own router ignores every tray id, so a tray
        // click can never also run an application-menu action.
        for id in [MENU_OPEN, MENU_NEW_CONVERSATION, MENU_QUICK_ASK, MENU_QUIT] {
            assert!(matches!(
                crate::menu::MenuActionRoute::from_menu_id(id),
                crate::menu::MenuActionRoute::Ignored
            ));
        }
    }

    #[test]
    fn the_tooltip_says_when_an_agent_is_working() {
        let words = crate::desktop_integration::words::tray_words(PageLanguage::English);
        assert_eq!(tooltip(words, 0), "Codevalanche");
        assert_eq!(tooltip(words, 1), "Codevalanche \u{2014} Agent working");
        assert_eq!(tooltip(words, 3), "Codevalanche \u{2014} Agent working (3)");
        let romanian = crate::desktop_integration::words::tray_words(PageLanguage::Romanian);
        assert_eq!(tooltip(romanian, 2), "Codevalanche \u{2014} Agentul lucrează (2)");
    }

    #[test]
    fn the_working_badge_marks_the_lower_right_corner_only() {
        let (w, h) = (32u32, 32u32);
        let base = vec![0x40u8; (w * h * 4) as usize];
        let badged = badge_rgba(&base, w, h);
        assert_eq!(badged.len(), base.len());
        let pixel = |x: u32, y: u32| {
            let i = ((y * w + x) * 4) as usize;
            [badged[i], badged[i + 1], badged[i + 2], badged[i + 3]]
        };
        // Top-left is untouched; the badge centre is the working green.
        assert_eq!(pixel(1, 1), [0x40, 0x40, 0x40, 0x40]);
        assert_eq!(pixel(w - 9, h - 9), [0x22, 0xC5, 0x5E, 0xFF]);
        assert_ne!(badged, base);
    }

    #[test]
    fn a_malformed_icon_is_returned_unchanged() {
        assert_eq!(badge_rgba(&[1, 2, 3], 4, 4), vec![1, 2, 3]);
        assert_eq!(badge_rgba(&[], 0, 0), Vec::<u8>::new());
    }
}
