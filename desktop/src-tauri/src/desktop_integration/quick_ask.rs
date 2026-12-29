//! Item 22 (`globalQuickAsk`): the Quick Ask box.
//!
//! A small borderless, always-on-top window over whatever the person is doing,
//! showing the Studio's own page `/studio/quick-ask` from the proxy origin
//! (the Computer Use mini-window is the precedent: a second top-level webview
//! on the same origin, no capability, no host command).
//!
//! THE BOX HOLDS NO AUTHORITY. It has no Tauri capability, so it can call no
//! host command at all. It talks to the shell by NAVIGATING, and the shell
//! cancels every such navigation before it leaves the process:
//!
//! * `/studio/quick-ask/send?text=…` — hide the box, bring the Studio forward
//!   and hand it the text through the Studio inbox, where the Studio sends it
//!   as a new conversation in the project it has open, through the very
//!   composer path a typed message takes (same harness, model and approvals).
//! * `/studio/quick-ask/close` — hide the box.
//!
//! Every other navigation of this window is refused: the box cannot become a
//! browser, and a link inside it cannot take it anywhere. The text never
//! reaches a server, a history list or a log through that URL — the request
//! is never made.

use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

use super::studio_inbox::{deliver, InboxMessage};

pub const QUICK_ASK_LABEL: &str = "quick-ask";
pub const QUICK_ASK_PATH: &str = "/studio/quick-ask";
pub const QUICK_ASK_SEND_PATH: &str = "/studio/quick-ask/send";
pub const QUICK_ASK_CLOSE_PATH: &str = "/studio/quick-ask/close";
/// Longer than any prompt a box this size is for; the Studio has no lower cap.
pub const MAX_TEXT_CHARS: usize = 100_000;
/// The event the page listens for when the box is shown again.
pub const SHOWN_EVENT: &str = "codevalanche-quick-ask-shown";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuickAskNavigation {
    Allow,
    Close,
    Send(String),
    Refuse,
}

/// What a navigation of the Quick Ask window means.
pub fn classify_navigation(url: &tauri::Url, origin: &str) -> QuickAskNavigation {
    if url.origin().ascii_serialization() != origin.trim_end_matches('/') {
        return QuickAskNavigation::Refuse;
    }
    match url.path() {
        QUICK_ASK_PATH => QuickAskNavigation::Allow,
        QUICK_ASK_CLOSE_PATH => QuickAskNavigation::Close,
        QUICK_ASK_SEND_PATH => {
            let mut texts = url.query_pairs().filter(|(name, _)| name == "text").map(|(_, value)| value.into_owned());
            let (Some(text), None) = (texts.next(), texts.next()) else {
                return QuickAskNavigation::Refuse;
            };
            if text.trim().is_empty() || text.chars().count() > MAX_TEXT_CHARS {
                return QuickAskNavigation::Refuse;
            }
            QuickAskNavigation::Send(text)
        }
        _ => QuickAskNavigation::Refuse,
    }
}

pub(crate) fn shown_script() -> String {
    format!("window.dispatchEvent(new CustomEvent('{SHOWN_EVENT}'))")
}

/// Open the box, or put it away when it is already in front.
///
/// Main thread. Before the Studio has a runtime there is no page to show, so
/// the Studio window itself comes forward instead.
pub fn toggle<R: Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<crate::commands::ShellState>() else {
        super::show_studio(app);
        return;
    };
    if super::feature_disabled(&state.user_data_path, super::FEATURE_GLOBAL_QUICK_ASK) {
        return;
    }
    if let Some(window) = app.get_webview_window(QUICK_ASK_LABEL) {
        let in_front = window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false);
        if in_front {
            let _ = window.hide();
        } else {
            let _ = window.center();
            let _ = window.show();
            let _ = window.set_focus();
            let _ = window.eval(shown_script());
        }
        return;
    }
    let origin = state.allowed_origin.clone();
    let Ok(url) = tauri::Url::parse(&format!("{}{QUICK_ASK_PATH}", origin.trim_end_matches('/'))) else {
        return;
    };
    let navigation_app = app.clone();
    let navigation_origin = origin.clone();
    let builder = WebviewWindowBuilder::new(app, QUICK_ASK_LABEL, WebviewUrl::External(url));
    // THE STUDIO'S OWN BROWSER STORE, deliberately. The proxy admits a page
    // only with the client cookie the Studio's bootstrap set in that store
    // (`proxy::ClientCapability`), and the page reads the Studio's theme and
    // language from it. Same store, same environment options as the Studio
    // (no extensions), so WebView2 shares one browser process between them.
    #[cfg(windows)]
    let builder = builder.data_directory(crate::window::webview_data_directory(
        &state.user_data_path,
        crate::MAIN_STUDIO_LABEL,
    ));
    let built = builder
        .browser_extensions_enabled(false)
        .initialization_script(crate::default_theme::initialization_script())
        .title("Codevalanche")
        .inner_size(680.0, 172.0)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .center()
        .focused(true)
        .on_navigation(move |url| match classify_navigation(url, &navigation_origin) {
            QuickAskNavigation::Allow => true,
            QuickAskNavigation::Close => {
                let app = navigation_app.clone();
                let _ = navigation_app.run_on_main_thread(move || hide(&app));
                false
            }
            QuickAskNavigation::Send(text) => {
                let app = navigation_app.clone();
                let _ = navigation_app.run_on_main_thread(move || {
                    hide(&app);
                    super::show_studio(&app);
                    deliver(&app, InboxMessage::QuickAsk { text });
                });
                false
            }
            QuickAskNavigation::Refuse => false,
        })
        .build();
    match built {
        Ok(window) => {
            // Same browser store as the Studio, so the same rule: no autofill of the words typed here (drum-25).
            #[cfg(windows)]
            let _ = window.with_webview(|webview| {
                crate::window::studio_autofill::forget_studio_autofill(&webview.controller());
            });
            // Like a launcher: clicking elsewhere puts it away.
            let blur_app = app.clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::Focused(false) = event {
                    hide(&blur_app);
                }
            });
            crate::logging::info("quick ask opened", None);
        }
        Err(error) => crate::shell_log!(Warn, "quick_ask_open_failed:{error}"),
    }
}

fn hide<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(QUICK_ASK_LABEL) {
        let _ = window.hide();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "http://127.4.5.6:41000";

    fn classify(value: &str) -> QuickAskNavigation {
        classify_navigation(&tauri::Url::parse(value).unwrap(), ORIGIN)
    }

    #[test]
    fn only_the_page_itself_loads() {
        assert_eq!(classify("http://127.4.5.6:41000/studio/quick-ask"), QuickAskNavigation::Allow);
        assert_eq!(classify("http://127.4.5.6:41000/studio/quick-ask?x=1"), QuickAskNavigation::Allow);
        assert_eq!(classify("http://127.4.5.6:41000/studio"), QuickAskNavigation::Refuse);
        assert_eq!(classify("http://127.4.5.6:41000/api/anything"), QuickAskNavigation::Refuse);
        assert_eq!(classify("https://example.com/studio/quick-ask"), QuickAskNavigation::Refuse);
        assert_eq!(classify("http://127.4.5.6:41001/studio/quick-ask"), QuickAskNavigation::Refuse);
    }

    #[test]
    fn send_carries_the_text_exactly() {
        assert_eq!(
            classify("http://127.4.5.6:41000/studio/quick-ask/send?text=%20%20fix%20the%20bug%0Aplease"),
            QuickAskNavigation::Send("  fix the bug\nplease".into())
        );
        assert_eq!(classify("http://127.4.5.6:41000/studio/quick-ask/close"), QuickAskNavigation::Close);
    }

    #[test]
    fn a_malformed_send_is_refused() {
        assert_eq!(classify("http://127.4.5.6:41000/studio/quick-ask/send"), QuickAskNavigation::Refuse);
        assert_eq!(classify("http://127.4.5.6:41000/studio/quick-ask/send?text=%20%0A"), QuickAskNavigation::Refuse);
        assert_eq!(classify("http://127.4.5.6:41000/studio/quick-ask/send?text=a&text=b"), QuickAskNavigation::Refuse);
        let long = "a".repeat(MAX_TEXT_CHARS + 1);
        assert_eq!(
            classify(&format!("http://127.4.5.6:41000/studio/quick-ask/send?text={long}")),
            QuickAskNavigation::Refuse
        );
        assert_eq!(classify("http://evil.test/studio/quick-ask/send?text=hi"), QuickAskNavigation::Refuse);
    }
}
