//! What only some platforms ask of the Studio window's builder.
use std::{fmt::Display, path::Path, time::Duration};
use tauri::{Runtime, WebviewWindowBuilder};

/// macOS keeps its real traffic lights, inset into the renderer's strip.
///
/// `TitleBarStyle::Overlay` requires `decorations: true`, which is why the plan
/// for macOS says so; the position centres the lights in the 36px strip the
/// chrome reserves. Not a `cfg` inside the builder chain because
/// `title_bar_style` and `traffic_light_position` do not exist as methods off
/// macOS — the whole call has to disappear, not just its argument.
#[cfg(target_os = "macos")]
pub(super) fn with_macos_titlebar_overlay<'a, R: Runtime, M: tauri::Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    const TRAFFIC_LIGHT_INSET_X: f64 = 19.0;
    let inset_y = (super::controls::TITLE_BAR_HEIGHT - 16.0) / 2.0;
    builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .traffic_light_position(tauri::LogicalPosition::new(TRAFFIC_LIGHT_INSET_X, inset_y))
}

#[cfg(not(target_os = "macos"))]
pub(super) fn with_macos_titlebar_overlay<'a, R: Runtime, M: tauri::Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    builder
}

/// Pin the browser engine's own storage where the platform supports it.
///
/// `data_directory` is a Windows/Linux control. macOS uses a store identity
/// instead, which is Agent D's decision (spike finding #5), so this is a no-op
/// there rather than a silently different arrangement.
#[cfg(not(target_os = "macos"))]
pub(super) fn with_browser_data_directory<'a, R: Runtime, M: tauri::Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    user_data_path: &Path,
    label: &str,
) -> WebviewWindowBuilder<'a, R, M> {
    builder.data_directory(super::webview_data_directory(user_data_path, label))
}

#[cfg(target_os = "macos")]
pub(super) fn with_browser_data_directory<'a, R: Runtime, M: tauri::Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    _user_data_path: &Path,
    _label: &str,
) -> WebviewWindowBuilder<'a, R, M> {
    builder
}

/// `ERROR_BUSY`, as WebView2 answers while the browser of the app before this
/// one is still closing over the same folder.
const BROWSER_STILL_CLOSING: &str = "0x800700AA";
/// Under four seconds in all: nothing is on screen yet.
const WAITS_FOR_THE_LAST_BROWSER: [Duration; 4] =
    [Duration::from_millis(250), Duration::from_millis(500), Duration::from_secs(1), Duration::from_secs(2)];

/// Creates the window, and again a few times while the last browser closes.
/// Any other failure, and one that lasts, is returned at once.
pub fn once_the_last_browser_has_gone<T, E: Display>(
    mut create: impl FnMut() -> Result<T, E>,
    wait: impl Fn(Duration),
) -> Result<T, E> {
    for pause in WAITS_FOR_THE_LAST_BROWSER {
        match create() {
            Err(error) if error.to_string().contains(BROWSER_STILL_CLOSING) => {
                crate::logging::warn("window waits for the last browser to close", Some(serde_json::json!({ "error": error.to_string() })));
                wait(pause);
            }
            settled => return settled,
        }
    }
    create()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    const BUSY: &str = "failed to create webview: WebView2 error: WindowsError(Error { code: HRESULT(0x800700AA), message: \"The requested resource is in use.\" })";

    /// The answer after `failures` of `error`, how often it was asked, and the waits.
    fn start(error: &'static str, failures: usize) -> (Result<(), &'static str>, usize, Vec<Duration>) {
        let (asked, waits) = (Cell::new(0), RefCell::new(vec![]));
        let answer = once_the_last_browser_has_gone(
            || {
                asked.set(asked.get() + 1);
                if asked.get() > failures { Ok(()) } else { Err(error) }
            },
            |pause| waits.borrow_mut().push(pause),
        );
        (answer, asked.get(), waits.into_inner())
    }

    #[test]
    fn a_start_while_the_last_browser_closes_waits_for_it() {
        assert_eq!(start(BUSY, 0), (Ok(()), 1, vec![]));
        assert_eq!(start(BUSY, 2), (Ok(()), 3, WAITS_FOR_THE_LAST_BROWSER[..2].to_vec()));
    }

    #[test]
    fn one_that_never_closes_and_any_other_failure_are_told() {
        assert_eq!(start(BUSY, 99), (Err(BUSY), 5, WAITS_FOR_THE_LAST_BROWSER.to_vec()));
        let missing = "WebView2 error: WindowsError(Error { code: HRESULT(0x80070002) })";
        assert_eq!(start(missing, 1), (Err(missing), 1, vec![]));
    }
}
