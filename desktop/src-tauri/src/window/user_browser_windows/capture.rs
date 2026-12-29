//! Capture only the owning visible guest and reauthorize publication.

use super::{current_source, window_is_minimized, ManagedWebView};
use std::cell::Cell;
use std::rc::Rc;
use std::sync::{Arc, atomic::{AtomicBool, AtomicU64, Ordering}};
use serde::Serialize;
use serde_json::{json, Value};
use webview2_com::{CapturePreviewCompletedHandler, Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG};
use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};
use windows::Win32::UI::Shell::SHCreateMemStream;
use wry::WebViewExtWindows;

/// Lot E — E5 (Q89): the most a capture may hand back before it is bounded.
/// A 4K panel at 200 % is well under this; anything larger is not a screen.
const MAX_CAPTURE_BYTES: usize = 64 * 1024 * 1024;

/// A closed tab publishes nothing: hidden for the on-screen rule, and a new
/// generation for a run's own (owned) tab, which is pictured hidden too.
pub(super) fn retire_capture_visibility(visible: &AtomicBool, generation: &AtomicU64) {
    visible.store(false, Ordering::Release);
    generation.fetch_add(1, Ordering::AcqRel);
}

struct CapturePublicationGate {
    visible: Arc<AtomicBool>,
    /// Owner, 12 Oct 2026: a run's own conversation's tab is pictured hidden too.
    owned: bool,
    generation: Arc<AtomicU64>,
    expected_generation: u64,
    parent_hwnd: Option<isize>,
    cancelled: Arc<AtomicBool>,
}

impl CapturePublicationGate {
    fn refusal(&self, source_changed: bool) -> Option<&'static str> {
        capture_publication_refusal(
            self.owned || self.visible.load(Ordering::Acquire),
            self.parent_hwnd.is_some_and(window_is_minimized),
            source_changed || self.generation.load(Ordering::Acquire) != self.expected_generation,
        )
    }

    fn publish(&self, answer: Value, callback: impl FnOnce(Value)) {
        if self.cancelled.load(Ordering::Acquire) { return; }
        if let Some(error) = self.refusal(false) {
            callback(json!({ "ok": false, "error": error }));
        } else {
            callback(answer);
        }
    }
}

fn capture_publication_refusal(visible: bool, minimized: bool, site_changed: bool) -> Option<&'static str> {
    if !visible { Some("user_browser_agent_tab_hidden") }
    else if minimized { Some("user_browser_agent_window_minimized") }
    else if site_changed { Some("user_browser_agent_site_changed") }
    else { None }
}

/// Lot E — E5 (Q89): a picture of what ONE tab shows on screen, for the agent.
///
/// `ICoreWebView2::CapturePreview` draws this WebView's own visible viewport:
/// never a window over it, never the Studio around it, never another tab. It is
/// reached only through `agent()`'s gates (this workspace's tab, on screen, on
/// the page the person allowed), and the page is checked once more when the
/// picture is ready and again before publication: a tab hidden, closed, minimized
/// or loading another document meanwhile
/// (`agent_generation`, raised on `ContentLoading`) or no longer showing
/// `expectedUrl` is refused and nothing leaves. The PNG is read out
/// on the UI thread (a copy of bytes) and bounded on a thread of its own.
pub(super) fn capture_visible_tab(
    managed: &ManagedWebView,
    tab_id: &str,
    expected_url: Option<String>,
    owned: bool,
    cancelled: Arc<AtomicBool>,
    callback: impl Fn(Value) + Send + 'static,
) -> Result<(), &'static str> {
    if !owned && !managed.visible.load(Ordering::Acquire) {
        return Err("user_browser_agent_tab_hidden");
    }
    // A minimized window paints nothing: a plain reason, not a 15 s timeout.
    if managed.parent_hwnd.is_some_and(window_is_minimized) {
        return Err("user_browser_agent_window_minimized");
    }
    let core = managed.webview.webview();
    // SAFETY: an empty in-memory stream; `None` only when out of memory.
    let stream = unsafe { SHCreateMemStream(None) }.ok_or("user_browser_agent_screenshot_failed")?;
    let reveal = if owned { reveal_offscreen(managed) } else { None };
    let generation = managed.agent_generation.load(Ordering::Acquire);
    let gate = CapturePublicationGate {
        visible: Arc::clone(&managed.visible),
        owned,
        generation: Arc::clone(&managed.agent_generation),
        expected_generation: generation,
        parent_hwnd: managed.parent_hwnd,
        cancelled: Arc::clone(&cancelled),
    };
    let written = stream.clone();
    let source = core.clone();
    let tab_id = tab_id.to_owned();
    let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
        drop(reveal); // The picture is taken: hidden and back in place first.
        if cancelled.load(Ordering::Acquire) {
            return Ok(());
        }
        if result.is_err() {
            callback(json!({ "ok": false, "error": "user_browser_agent_screenshot_failed" }));
            return Ok(());
        }
        let url = current_source(&source);
        let moved = expected_url
                .as_deref()
                .is_some_and(|expected| url.as_deref() != Some(expected));
        if let Some(error) = gate.refusal(moved) {
            callback(json!({ "ok": false, "error": error }));
            return Ok(());
        }
        match read_capture_stream(&written) {
            Ok(bytes) => {
                std::thread::spawn(move || {
                    let answer = screenshot_answer(&tab_id, url, &bytes);
                    gate.publish(answer, callback);
                });
            }
            Err(error) => callback(json!({ "ok": false, "error": error })),
        }
        Ok(())
    }));
    // SAFETY: called on the UI thread that owns this WebView; `agent` is only
    // ever run there (see `commands/authorities/user_browser.rs`).
    unsafe { core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler) }
        .map_err(|_| "user_browser_agent_screenshot_failed")
}

/// Owner, 12 Oct 2026: how a run's own tab is pictured while its conversation
/// is not on screen. A hidden WebView2 (`IsVisible` false) composes no frames
/// and `CapturePreview` answers with the next frame: on real WebView2 the first
/// capture of a tab loaded hidden never answered (15 s timeout, every run), and
/// later ones only when DOM work happened to schedule a frame (0.6-1.2 s). So
/// for the capture the tab is revealed where no one sees it: its container
/// moves past the right edge of the Studio's client area (clipped by the
/// parent), shows without activation and composes; once the picture is taken
/// it is hidden and put back. No `VisibilityChanged` leaves: on screen nothing
/// changed. Overlapping captures of one tab share one reveal.
#[derive(Default)]
pub(super) struct OffscreenReveal {
    depth: Cell<usize>,
    /// Where the Studio had the container, and where the reveal put it.
    home: Cell<Option<((i32, i32), (i32, i32))>>,
}

/// Ends one capture's reveal when dropped; the last one restores the tab.
struct RevealGuard {
    reveal: Rc<OffscreenReveal>,
    controller: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
    visible: Arc<AtomicBool>,
}

pub(super) fn container_of(controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller) -> Option<windows_sys::Win32::Foundation::HWND> {
    let mut container = windows::Win32::Foundation::HWND::default();
    // SAFETY: an out-pointer to a local; a closed controller answers an error.
    unsafe { controller.ParentWindow(&mut container) }.ok()?;
    (!container.0.is_null()).then_some(container.0 as windows_sys::Win32::Foundation::HWND)
}

/// The container's top-left in its parent's client coordinates.
fn origin_in_parent(container: windows_sys::Win32::Foundation::HWND) -> Option<(i32, i32)> {
    use windows_sys::Win32::{Foundation::{POINT, RECT}, Graphics::Gdi::MapWindowPoints, UI::WindowsAndMessaging::{GetParent, GetWindowRect}};
    let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    // SAFETY: plain queries on a live child window; out-pointers to locals.
    unsafe {
        if GetWindowRect(container, &mut rect) == 0 { return None; }
        MapWindowPoints(std::ptr::null_mut(), GetParent(container), (&mut rect as *mut RECT).cast::<POINT>(), 2);
    }
    Some((rect.left, rect.top))
}

fn reveal_offscreen(managed: &ManagedWebView) -> Option<RevealGuard> {
    use windows_sys::Win32::{Foundation::RECT, UI::WindowsAndMessaging::{GetClientRect, GetParent, SetWindowPos, ShowWindow, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SW_SHOWNA}};
    if managed.visible.load(Ordering::Acquire) { return None; }
    let controller = managed.webview.controller();
    let container = container_of(&controller)?;
    let reveal = Rc::clone(&managed.reveal);
    if reveal.depth.get() == 0 {
        let home = origin_in_parent(container)?;
        let mut client = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        // SAFETY: the container's parent is the Studio window; out-pointer to a local.
        unsafe { GetClientRect(GetParent(container), &mut client) };
        let offscreen = (client.right.max(0) + 64, home.1);
        // SAFETY: synchronous moves and shows of our own child window, on its UI thread.
        unsafe { SetWindowPos(container, std::ptr::null_mut(), offscreen.0, offscreen.1, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE) };
        reveal.home.set(Some((home, offscreen)));
    }
    reveal.depth.set(reveal.depth.get() + 1);
    // From here on, dropping the guard restores the tab, a failure included.
    let guard = RevealGuard { reveal, controller, visible: Arc::clone(&managed.visible) };
    // SAFETY: as above; `SW_SHOWNA` never takes the focus from the person.
    unsafe { ShowWindow(container, SW_SHOWNA) };
    // SAFETY: the controller of this tab, on its UI thread.
    unsafe { guard.controller.SetIsVisible(true) }.ok()?;
    Some(guard)
}

impl Drop for RevealGuard {
    fn drop(&mut self) {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowPos, ShowWindow, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE};
        let depth = self.reveal.depth.get().saturating_sub(1);
        self.reveal.depth.set(depth);
        if depth > 0 { return; }
        let Some((home, offscreen)) = self.reveal.home.take() else { return };
        // A closed tab's controller answers an error: nothing left to restore.
        let Some(container) = container_of(&self.controller) else { return };
        if !self.visible.load(Ordering::Acquire) {
            // SAFETY: this tab's controller and container, on its UI thread.
            unsafe {
                let _ = self.controller.SetIsVisible(false);
                ShowWindow(container, SW_HIDE);
            }
        }
        // Back in place, unless the Studio moved it meanwhile.
        if origin_in_parent(container) == Some(offscreen) {
            // SAFETY: a synchronous move of our own child window.
            unsafe { SetWindowPos(container, std::ptr::null_mut(), home.0, home.1, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE) };
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSize {
    pub tab_id: String,
    pub url: Option<String>,
    pub width: u32,
    pub height: u32,
    pub bytes: usize,
    pub scaled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabFrame {
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Serialize)]
pub struct TabCapture {
    pub ok: bool,
    pub result: TabSize,
    pub screenshot: TabFrame,
}

/// The answer the agent gets for one capture: the bounded PNG and its size.
fn screenshot_answer(tab_id: &str, url: Option<String>, capture: &[u8]) -> Value {
    use base64::Engine as _;
    match super::super::user_browser_screenshot::bound_screenshot_png(
        capture,
        super::super::user_browser_screenshot::SCREENSHOT_MAX_EDGE,
        super::super::user_browser_screenshot::SCREENSHOT_MAX_BYTES,
    ) {
        Ok(shot) => json!(TabCapture {
            ok: true,
            result: TabSize {
                tab_id: tab_id.to_owned(),
                url,
                width: shot.width,
                height: shot.height,
                bytes: shot.png.len(),
                scaled: shot.scaled(),
            },
            screenshot: TabFrame {
                mime_type: "image/png".into(),
                data_base64: base64::engine::general_purpose::STANDARD.encode(&shot.png),
            },
        }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

fn read_capture_stream(stream: &IStream) -> Result<Vec<u8>, &'static str> {
    // SAFETY: our own stream; back to its start to read what the capture wrote.
    unsafe { stream.Seek(0, STREAM_SEEK_SET, None) }.map_err(|_| "user_browser_agent_screenshot_failed")?;
    let mut bytes = Vec::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let mut read = 0u32;
        // SAFETY: `buffer` outlives the call and its length is the count passed.
        let status = unsafe { stream.Read(buffer.as_mut_ptr().cast(), buffer.len() as u32, Some(&mut read)) };
        if status.is_err() {
            return Err("user_browser_agent_screenshot_failed");
        }
        if read == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..read as usize]);
        if bytes.len() > MAX_CAPTURE_BYTES {
            return Err("user_browser_agent_screenshot_too_large");
        }
    }
    if bytes.is_empty() {
        return Err("user_browser_agent_screenshot_failed");
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn capture_publication_rechecks_visibility_and_minimized_window() {
        assert_eq!(capture_publication_refusal(true, false, false), None);
        assert_eq!(capture_publication_refusal(true, false, true), Some("user_browser_agent_site_changed"));
        assert_eq!(capture_publication_refusal(false, false, false), Some("user_browser_agent_tab_hidden"));
        assert_eq!(capture_publication_refusal(true, true, false), Some("user_browser_agent_window_minimized"));
    }

    #[test]
    fn capture_worker_drops_pixels_when_hidden_navigated_or_cancelled_before_publication() {
        let visible = Arc::new(AtomicBool::new(true));
        let generation = Arc::new(AtomicU64::new(0));
        let cancelled = Arc::new(AtomicBool::new(false));
        let gate = CapturePublicationGate {
            visible: Arc::clone(&visible), owned: false, generation: Arc::clone(&generation),
            expected_generation: 0, parent_hwnd: None, cancelled: Arc::clone(&cancelled),
        };
        assert_eq!(gate.refusal(false), None);
        let pixels = json!({ "ok": true, "screenshot": { "dataBase64": "private pixels" } });
        // The UI callback authorized reading; encoding finished on a worker,
        // but the person hid the tab before that worker published its bytes.
        visible.store(false, Ordering::Release);
        let mut published = None;
        gate.publish(pixels.clone(), |value| published = Some(value));
        assert_eq!(published, Some(json!({ "ok": false, "error": "user_browser_agent_tab_hidden" })));
        visible.store(true, Ordering::Release);
        generation.fetch_add(1, Ordering::AcqRel);
        gate.publish(pixels.clone(), |value| published = Some(value));
        assert_eq!(published, Some(json!({ "ok": false, "error": "user_browser_agent_site_changed" })));
        cancelled.store(true, Ordering::Release);
        published = None;
        gate.publish(pixels, |value| published = Some(value));
        assert_eq!(published, None);
    }

    #[test]
    fn capture_closing_a_tab_retires_an_already_authorized_publication() {
        let visible = Arc::new(AtomicBool::new(true));
        let generation = Arc::new(AtomicU64::new(0));
        let gate = CapturePublicationGate {
            visible: Arc::clone(&visible), owned: false, generation: Arc::clone(&generation),
            expected_generation: 0, parent_hwnd: None, cancelled: Arc::new(AtomicBool::new(false)),
        };
        assert_eq!(gate.refusal(false), None);
        retire_capture_visibility(&visible, &generation);
        let mut published = None;
        gate.publish(json!({ "ok": true, "screenshot": { "dataBase64": "retired pixels" } }), |value| published = Some(value));
        assert_eq!(published, Some(json!({ "ok": false, "error": "user_browser_agent_tab_hidden" })));
        // Owner, 12 Oct 2026: a run's own hidden tab is pictured; closing it still retires the picture.
        let (hidden, owned_generation) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicU64::new(0)));
        let owned = CapturePublicationGate {
            visible: Arc::clone(&hidden), owned: true, generation: Arc::clone(&owned_generation),
            expected_generation: 0, parent_hwnd: None, cancelled: Arc::new(AtomicBool::new(false)),
        };
        assert_eq!(owned.refusal(false), None, "a run's own hidden tab is pictured");
        retire_capture_visibility(&hidden, &owned_generation);
        owned.publish(json!({ "ok": true, "screenshot": { "dataBase64": "retired pixels" } }), |value| published = Some(value));
        assert_eq!(published, Some(json!({ "ok": false, "error": "user_browser_agent_site_changed" })));
    }

    /// The shell's own screenshot answer is one the adapter lets through, and a
    /// capture that is not a PNG is refused in words the agent can read.
    #[test]
    fn the_shells_screenshot_answer_passes_the_adapters_check() {
        let mut capture = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut capture, 1200, 800);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().expect("header");
            writer.write_image_data(&vec![200u8; 1200 * 800 * 4]).expect("data");
            writer.finish().expect("finish");
        }
        let answer = screenshot_answer("tab-a", Some("http://127.0.0.1:3401/".to_owned()), &capture);
        assert_eq!(answer["ok"], true);
        assert_eq!(answer["result"]["tabId"], "tab-a");
        assert_eq!(answer["result"]["url"], "http://127.0.0.1:3401/");
        assert_eq!((answer["result"]["width"].as_u64(), answer["result"]["height"].as_u64()), (Some(1200), Some(800)));
        assert_eq!(answer["result"]["scaled"], false);
        assert_eq!(answer["screenshot"]["mimeType"], "image/png");
        assert!(answer["screenshot"]["dataBase64"].as_str().is_some_and(|data| data.starts_with("iVBORw0KGgo")));
        assert_eq!(crate::commands::user_browser::validate_response("userBrowser.agent", &answer), Ok(()));
        assert_eq!(
            screenshot_answer("tab-a", None, b"not a picture"),
            json!({ "ok": false, "error": "user_browser_agent_screenshot_failed" })
        );
    }

}
