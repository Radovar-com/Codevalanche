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
/// How long the last browser may take to close on a busy computer. Nothing is on screen yet,
/// so a start that still fails says why (`fatal_message`).
const THE_LAST_BROWSER_CLOSES_WITHIN: Duration = Duration::from_secs(15);
/// The browser itself is asked each time: the window opens at most this long after it closed.
const ASKED_AGAIN_AFTER: Duration = Duration::from_millis(500);

/// Creates the window: at once, or as soon as the last browser has closed.
/// Any other failure, and one that lasts, is returned. `since_start` tells how long this has
/// taken, the attempts included. `wait` returns false if the engine failed
/// during the pause. The failure path then owns the only message.
pub fn once_the_last_browser_has_gone<T, E: Display>(
    mut create: impl FnMut() -> Result<T, E>,
    wait: impl Fn(Duration) -> bool,
    since_start: impl Fn() -> Duration,
) -> Result<T, E> {
    let mut asked = 1;
    loop {
        let answer = create();
        let closing = answer.as_ref().err().map(ToString::to_string).filter(|error| error.contains(BROWSER_STILL_CLOSING));
        let waited = since_start();
        let facts = || Some(serde_json::json!({ "asked": asked, "waitedMs": waited.as_millis() as u64, "error": closing }));
        if closing.is_none() || waited >= THE_LAST_BROWSER_CLOSES_WITHIN {
            if asked > 1 {
                crate::logging::warn("window stopped waiting for the last browser", facts());
            }
            return answer;
        }
        if asked == 1 {
            crate::logging::warn("window waits for the last browser to close", facts());
        }
        if !wait(ASKED_AGAIN_AFTER) {
            crate::logging::warn("window stopped waiting after boot failure", facts());
            return answer;
        }
        asked += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const BUSY: &str = "failed to create webview: WebView2 error: WindowsError(Error { code: HRESULT(0x800700AA), message: \"The requested resource is in use.\" })";

    /// A start while the browser answers `error` until `closed`, each attempt taking `attempt`:
    /// the answer, how often it was asked, and the time it took.
    fn start(error: &'static str, closed: Duration, attempt: Duration) -> (Result<(), &'static str>, usize, Duration) {
        let (asked, now) = (Cell::new(0), Cell::new(Duration::ZERO));
        let answer = once_the_last_browser_has_gone(
            || {
                asked.set(asked.get() + 1);
                let answer = if now.get() >= closed { Ok(()) } else { Err(error) };
                now.set(now.get() + attempt);
                answer
            },
            |pause| { now.set(now.get() + pause); true },
            || now.get(),
        );
        (answer, asked.get(), now.get())
    }
    const AT_ONCE: Duration = Duration::ZERO;

    #[test]
    fn a_start_while_the_last_browser_closes_waits_for_it() {
        assert_eq!(start(BUSY, AT_ONCE, AT_ONCE), (Ok(()), 1, AT_ONCE), "an ordinary start waits for nothing");
        for seconds in [1, 5, 12] {
            let closed = Duration::from_secs(seconds);
            assert_eq!(start(BUSY, closed, AT_ONCE), (Ok(()), 2 * seconds as usize + 1, closed));
        }
    }

    #[test]
    fn a_failed_boot_stops_retrying_before_the_window_opens_beside_the_message() {
        let asked = Cell::new(0);
        let answer = once_the_last_browser_has_gone(
            || {
                asked.set(asked.get() + 1);
                if asked.get() == 1 { Err(BUSY) } else { Ok(()) }
            },
            |_| false, // The engine failed during the wait.
            || Duration::ZERO,
        );
        assert_eq!(answer, Err(BUSY));
        assert_eq!(asked.get(), 1);
    }

    #[test]
    fn one_that_never_closes_and_any_other_failure_are_told() {
        assert_eq!(start(BUSY, Duration::MAX, AT_ONCE), (Err(BUSY), 31, THE_LAST_BROWSER_CLOSES_WITHIN));
        // Slow attempts count too: the person is told in time.
        let (answer, _, took) = start(BUSY, Duration::MAX, Duration::from_secs(4));
        assert!(answer.is_err() && took < Duration::from_secs(20), "{took:?}");
        let missing = "WebView2 error: WindowsError(Error { code: HRESULT(0x80070002) })";
        assert_eq!(start(missing, Duration::MAX, AT_ONCE), (Err(missing), 1, AT_ONCE));
    }
}
