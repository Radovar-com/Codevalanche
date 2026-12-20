//! The page's own processes die without the app dying (28 Nov 2026).
//!
//! The window is drawn by WebView2 in processes of its own: the one that renders the Studio
//! page, the GPU one, a few helpers. When one of them ends (out of memory, a crash, Windows
//! ending it) the shell keeps running, so nothing so far said it had happened: the person saw a
//! blank or frozen window and the logs showed a healthy app. WebView2 tells its host through
//! `ProcessFailed`; this module listens and leaves a box (`crash_box`) with which process it was
//! and why, beside the last lines of the logs.
//!
//! When the renderer itself ends, the page is loaded again by itself, bounded by
//! `page_recovery` (one reload per death, at most two in ten minutes). Past the bound the shell
//! stops reloading and says so in the log; the stopped page that would tell the person is not
//! shown yet (a new visible element, held until Maintainer sees it).
//!
//! WHILE THE STUDIO IS NOT LOADED YET (3 Dec 2026). A reload is a navigation to the document
//! the window is on, and during the boot that is the skeleton, whose one-shot gate
//! (`StudioSkeletonGate`) is already spent: the reload was refused and the window stayed blank.
//! When the renderer died during the hand-off navigation to the Studio, nothing ever navigated
//! again, and the 120 s load watchdog ended the launch as "startup failed". So a renderer that
//! dies before the Studio document is on screen is answered with the Studio itself
//! ([`AfterRendererLoss`]): at once when the runtime already answers, otherwise when it does.
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2Controller, ICoreWebView2Environment11,
        ICoreWebView2ProcessFailedEventArgs2, ICoreWebView2_2, COREWEBVIEW2_PROCESS_FAILED_KIND,
        COREWEBVIEW2_PROCESS_FAILED_REASON,
    },
    take_pwstr, ProcessFailedEventHandler,
};
use windows_core::{Interface, PCWSTR, PWSTR};

use super::{StudioFatalGate, StudioHandoff};

#[path = "page_recovery.rs"]
mod page_recovery;

/// What the Studio window does after its renderer died and a recovery is allowed.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum AfterRendererLoss {
    /// The Studio (proxy origin) was on screen: load it again.
    Reload,
    /// The Studio was not on screen yet and the runtime answers: go to it.
    Navigate(tauri::Url),
    /// The runtime does not answer yet: its `bind` navigates when it does.
    AwaitRuntime,
    /// The fatal document: the teardown that put it there ends the process.
    Leave,
}

impl StudioHandoff {
    /// The answer to a renderer that died while the window was on `current`. Never a reload of
    /// a shell document: their gates admit each one once, so that reload would be refused.
    pub(crate) fn after_renderer_loss(&self, current: Option<&tauri::Url>) -> AfterRendererLoss {
        if current.is_some_and(|url| self.allows_proxy_origin(url)) {
            return AfterRendererLoss::Reload;
        }
        if current.is_some_and(StudioFatalGate::is_fatal) {
            return AfterRendererLoss::Leave;
        }
        // The first frame went with its renderer: the Studio comes in straight from here, so
        // `bind` no longer waits for a skeleton that cannot paint again.
        self.mark_painted();
        let destination = self.destination.lock().ok().and_then(|slot| slot.clone());
        match destination {
            Some(destination) => {
                // A navigation issued before the death may never have committed; this one
                // replaces it, and `bind` (already run) issues no other.
                self.navigated.store(true, Ordering::Release);
                AfterRendererLoss::Navigate(destination)
            }
            None => AfterRendererLoss::AwaitRuntime,
        }
    }
}

/// The document the core shows now, `None` when it cannot say.
fn current_source(core: &ICoreWebView2) -> Option<tauri::Url> {
    let mut source = PWSTR::null();
    // SAFETY: Called on the core's UI thread; the getter writes a COM-owned string, freed by take_pwstr.
    let result = unsafe { core.Source(&mut source) };
    let source = take_pwstr(source);
    result.ok()?;
    tauri::Url::parse(&source).ok()
}

/// `COREWEBVIEW2_PROCESS_FAILED_KIND`, by its number.
pub(crate) fn kind_name(kind: i32) -> &'static str {
    match kind {
        0 => "browser_process_exited",
        1 => "render_process_exited",
        2 => "render_process_unresponsive",
        3 => "frame_render_process_exited",
        4 => "utility_process_exited",
        5 => "sandbox_helper_process_exited",
        6 => "gpu_process_exited",
        7 => "ppapi_plugin_process_exited",
        8 => "ppapi_broker_process_exited",
        _ => "unknown_process_exited",
    }
}

/// `COREWEBVIEW2_PROCESS_FAILED_REASON`, by its number.
pub(crate) fn reason_name(reason: i32) -> &'static str {
    match reason {
        1 => "unresponsive",
        2 => "terminated",
        3 => "crashed",
        4 => "launch_failed",
        5 => "out_of_memory",
        6 => "profile_deleted",
        _ => "unexpected",
    }
}

fn minidump_directory(core: &ICoreWebView2) -> Option<PathBuf> {
    let core = core.cast::<ICoreWebView2_2>().ok()?;
    let mut directory = PWSTR::null();
    // SAFETY: The core is on its UI thread and the getter writes a COM-owned string.
    let result = unsafe {
        core.Environment()
            .ok()?
            .cast::<ICoreWebView2Environment11>()
            .ok()?
            .FailureReportFolderPath(&mut directory)
    };
    let directory = PathBuf::from(take_pwstr(directory));
    result.ok()?;
    directory.is_absolute().then_some(directory)
}

/// Installs the listener on the main Studio webview. `false`: it could not be installed, and a
/// page process that dies is not recorded (the window itself is never failed over it).
pub fn watch_studio_page_processes<R: tauri::Runtime>(
    controller: &ICoreWebView2Controller, handoff: Arc<StudioHandoff>, observer: tauri::AppHandle<R>,
) -> bool {
    use tauri::Manager;
    // SAFETY: Called from with_webview on the controller's UI thread; the borrowed COM interface stays live.
    let Ok(core) = (unsafe { controller.CoreWebView2() }) else {
        return false;
    };
    let mut token = 0i64;
    let dump_directory = minidump_directory(&core);
    let reloader = core.clone();
    let mut history = page_recovery::ReloadHistory::default();
    // SAFETY: The live Studio core is used on its UI thread. WebView2 retains the owned
    // handler; token and callback output locals are writable for each call.
    let installed = unsafe {
        core.add_ProcessFailed(
            &ProcessFailedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                args.ProcessFailedKind(&mut kind)?;
                let closing = observer.try_state::<super::close_shutdown::CloseShutdown>()
                    .is_some_and(|state| state.has_started());
                let admitted = observer.try_state::<super::page_watchdog::StudioPageWatchdog>()
                    .map_or(!closing && kind.0 != 2, |watch| watch.admit_process_event(kind_name(kind.0), std::time::Instant::now(), closing));
                if !admitted { return Ok(()); }
                // The reason and the exit code come with a newer WebView2; without it the kind
                // alone is recorded.
                let mut reason = None;
                let mut exit_code = None;
                if let Ok(more) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                    let mut value = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
                    if more.Reason(&mut value).is_ok() {
                        reason = Some(reason_name(value.0));
                    }
                    let mut code = 0i32;
                    if more.ExitCode(&mut code).is_ok() {
                        exit_code = Some(code);
                    }
                }
                crate::logging::warn(
                    if kind.0 == 2 { "a page process stopped responding" } else { "a page process ended" },
                    Some(serde_json::json!({ "kind": kind_name(kind.0), "reason": reason, "exitCode": exit_code })),
                );
                crate::server_error_journal::crash_box::note_page_process_failed(
                    kind_name(kind.0), reason, exit_code, dump_directory.as_deref(),
                );
                // Only the renderer leaves the window blank; the GPU and helper processes are
                // restarted by WebView2 itself and stay recorded only.
                if kind_name(kind.0) == "render_process_exited" {
                    match history.on_renderer_gone(std::time::Instant::now()) {
                        page_recovery::Recovery::Reload => match handoff.after_renderer_loss(current_source(&reloader).as_ref()) {
                            AfterRendererLoss::Reload => {
                                // Inside the add_ProcessFailed unsafe block: the handler runs on the window's UI thread.
                                let reloaded = reloader.Reload().is_ok();
                                crate::logging::info("page reloaded after its process ended", Some(serde_json::json!({ "ok": reloaded })));
                            }
                            AfterRendererLoss::Navigate(destination) => {
                                let wide: Vec<u16> = destination.as_str().encode_utf16().chain(std::iter::once(0)).collect();
                                // `wide` is NUL-terminated and outlives the call; same UI thread as above.
                                let navigated = reloader.Navigate(PCWSTR(wide.as_ptr())).is_ok();
                                crate::logging::info("page sent to the Studio after its process ended during the start", Some(serde_json::json!({ "ok": navigated })));
                            }
                            AfterRendererLoss::AwaitRuntime => {
                                crate::logging::info("page process ended during the start; the Studio loads when the runtime answers", None);
                            }
                            AfterRendererLoss::Leave => {}
                        },
                        page_recovery::Recovery::ShowStopped => {
                            crate::logging::warn("page not reloaded: its process ended again within the reload window", None);
                        }
                    }
                }
                Ok(())
            })),
            &mut token,
        )
    };
    installed.is_ok()
}

#[cfg(test)]
mod tests {
    use super::{kind_name, reason_name, AfterRendererLoss};
    use crate::window::{shell_document_url, StudioHandoff, StudioSkeletonGate, STUDIO_FATAL_DOCUMENT, STUDIO_SKELETON_DOCUMENT};

    const ORIGIN: &str = "http://127.0.0.1:47011";

    fn studio() -> tauri::Url {
        tauri::Url::parse(&format!("{ORIGIN}/studio")).unwrap()
    }

    #[test]
    fn a_renderer_that_dies_before_the_studio_is_on_screen_is_sent_to_the_studio_not_reloaded() {
        let skeleton = shell_document_url(STUDIO_SKELETON_DOCUMENT).unwrap();
        // Why a reload is no answer here: it is a navigation to the skeleton, whose gate is spent.
        let gate = StudioSkeletonGate::default();
        assert!(gate.allows_first_paint(&skeleton), "the first frame");
        assert!(!gate.allows_first_paint(&skeleton), "a reload of the skeleton is refused");

        // The skeleton painted, the runtime answered, the hand-off navigation was issued, and the
        // renderer died before the Studio committed: the window still shows the skeleton.
        let handoff = StudioHandoff::default();
        handoff.mark_painted();
        assert_eq!(handoff.bind(ORIGIN, studio()), Some(studio()));
        assert_eq!(handoff.after_renderer_loss(Some(&skeleton)), AfterRendererLoss::Navigate(studio()));

        // The renderer died before the skeleton ever painted, and the runtime is not up yet:
        // when it answers, `bind` navigates instead of waiting for a paint that cannot come.
        let early = StudioHandoff::default();
        assert_eq!(early.after_renderer_loss(None), AfterRendererLoss::AwaitRuntime);
        assert_eq!(early.bind(ORIGIN, studio()), Some(studio()));
        assert_eq!(early.pending_navigation(), None, "exactly one navigation");
    }

    #[test]
    fn a_renderer_that_dies_under_the_studio_or_the_fatal_document_keeps_the_old_answers() {
        let handoff = StudioHandoff::default();
        handoff.mark_painted();
        let _ = handoff.bind(ORIGIN, studio());
        assert_eq!(handoff.after_renderer_loss(Some(&studio())), AfterRendererLoss::Reload);
        let fatal = shell_document_url(STUDIO_FATAL_DOCUMENT).unwrap();
        assert_eq!(handoff.after_renderer_loss(Some(&fatal)), AfterRendererLoss::Leave);
    }

    #[test]
    fn a_page_process_failure_is_named_by_what_webview2_says() {
        assert_eq!(kind_name(1), "render_process_exited", "the process that draws the Studio page");
        assert_eq!(kind_name(2), "render_process_unresponsive");
        assert_eq!(kind_name(6), "gpu_process_exited");
        assert_eq!(kind_name(0), "browser_process_exited");
        assert_eq!(kind_name(42), "unknown_process_exited", "a kind a later WebView2 adds is still recorded");
        assert_eq!(reason_name(5), "out_of_memory");
        assert_eq!(reason_name(3), "crashed");
        assert_eq!(reason_name(2), "terminated");
        assert_eq!(reason_name(0), "unexpected");
        assert_eq!(reason_name(42), "unexpected");
    }
}
