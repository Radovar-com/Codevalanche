use crate::control::{NativeControl, OwnedInputCleanup};
use crate::input_ownership::{InputCode, InputOwnership, InputTransition};
use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, OnceLock};

use base64::Engine;
use codevalanche_computer_use_protocol::{
    AccessibilityState, Application, CapabilitySnapshot, ComputerUseAction, ComputerUseError,
    ComputerUseErrorCode, ComputerUsePlatform, ControlTier, MouseButton, PermissionStatus, Rect,
    Target,
};
use windows::core::{IUnknown, BOOL, BSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Com::{CoTaskMemFree, IBindCtx};
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, GetProcessTimes, OpenProcess,
    QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement, IUIAutomationInvokePattern,
    IUIAutomationTreeWalker, IUIAutomationValuePattern, UIA_InvokePatternId, UIA_ValuePatternId,
    UIA_NamePropertyId, UIA_ControlTypePropertyId, UIA_HasKeyboardFocusPropertyId,
    UIA_BoundingRectanglePropertyId, UIA_IsEnabledPropertyId,
};
use windows::Win32::UI::HiDpi::{
    GetAwarenessFromDpiAwarenessContext, GetDpiForWindow, GetThreadDpiAwarenessContext,
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    DPI_AWARENESS_PER_MONITOR_AWARE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyboardLayout, SendInput, VkKeyScanExW, HKL, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE,
    KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
    MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY,
};
use windows::Win32::UI::Shell::{
    BHID_EnumItems, FOLDERID_AppsFolder, IEnumShellItems, IShellItem, SHGetKnownFolderItem,
    KF_FLAG_DEFAULT, SIGDN, SIGDN_NORMALDISPLAY, SIGDN_PARENTRELATIVEPARSING,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, EnumChildWindows, EnumWindows, GetForegroundWindow, GetSystemMetrics, GetWindowLongPtrW,
    GetWindowRect, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindow, IsWindowVisible, PeekMessageW, SetForegroundWindow, ShowWindow, GWL_EXSTYLE, MSG,
    PM_NOREMOVE, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    SW_RESTORE, WS_EX_TOOLWINDOW,
};
use windows_capture::graphics_capture_api::GraphicsCaptureApi;

use crate::windows_screenshot::capture_window;
pub use crate::windows_screenshot::{
    model_screenshot_size, MODEL_SCREENSHOT_MAX_EDGE, MODEL_SCREENSHOT_MAX_PIXELS,
};
use crate::{BackendObservation, ComputerUseBackend};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// How many times the host looks for the approved window in the foreground
/// before it calls the handoff a mismatch. SetForegroundWindow returns before
/// the target thread has taken the foreground, and helper surfaces such as
/// TextInputHost.exe hold it for a few frames, so a single probe rejected
/// handoffs that were about to land.
pub const FOREGROUND_SETTLE_ATTEMPTS: usize = 8;
const FOREGROUND_SETTLE_INTERVAL_MS: u64 = 40;
/// How far a window may drift between the observation and the action before its
/// screenshot coordinates stop describing what the user can see.
const COORDINATE_DRIFT_TOLERANCE_PX: f64 = 1.0;
const MAX_ACCESSIBILITY_ELEMENTS: u32 = 240;
const MAX_ACCESSIBILITY_DEPTH: u32 = 18;

/// Make sure this thread owns a message queue. `AttachThreadInput` fails for a
/// thread that has never touched USER, and the host's dispatch thread is not
/// guaranteed to have done so before its first foreground handoff.
fn ensure_message_queue() {
    let mut message = MSG::default();
    // SAFETY: PeekMessageW receives a live MSG output buffer; PM_NOREMOVE leaves any message queued and no pointer escapes.
    unsafe {
        let _ = PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE);
    }
}

/// Bring `hwnd` to the front so that injected input reaches it, the way Windows
/// allows a background process to do it.
///
/// Windows refuses `SetForegroundWindow` from a process that does not own the
/// foreground (the "foreground lock"): the target's taskbar button flashes and
/// nothing moves. The host is a background grandchild of the desktop and the
/// user has just typed a prompt into Codevalanche, which is exactly the case
/// Windows refuses, so every click and keystroke failed with "another window
/// owns the foreground" while screenshots worked.
///
/// The documented way for a cooperating thread to take part in the foreground
/// thread's input state is `AttachThreadInput`: while this thread is attached
/// to the thread that owns the current foreground window, it shares that
/// thread's input state and may hand the foreground to the approved window.
/// The attachment is undone before returning. No key is synthesized (the
/// common "press Alt" trick opens the target's menu bar, and the typed text
/// would then drive menus), and nothing system-wide is changed.
///
/// Returns whether `hwnd` is the foreground window afterwards.
pub fn bring_window_to_front(hwnd: HWND) -> bool {
    // SAFETY: The HWND is validated with IsWindow before use. Thread IDs come from USER32; only successful attachments are detached on this thread before return.
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return false;
        }
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        if GetForegroundWindow() == hwnd {
            return true;
        }
        if SetForegroundWindow(hwnd).as_bool() && GetForegroundWindow() == hwnd {
            return true;
        }
        ensure_message_queue();
        let current = GetCurrentThreadId();
        let foreground = GetForegroundWindow();
        let foreground_thread = if foreground.is_invalid() {
            0
        } else {
            GetWindowThreadProcessId(foreground, None)
        };
        let target_thread = GetWindowThreadProcessId(hwnd, None);
        let mut attached: Vec<u32> = Vec::with_capacity(2);
        for thread in [foreground_thread, target_thread] {
            if thread != 0
                && thread != current
                && !attached.contains(&thread)
                && AttachThreadInput(current, thread, true).as_bool()
            {
                attached.push(thread);
            }
        }
        let _ = BringWindowToTop(hwnd);
        let brought = SetForegroundWindow(hwnd).as_bool();
        for thread in attached {
            let _ = AttachThreadInput(current, thread, false);
        }
        brought || GetForegroundWindow() == hwnd
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ForegroundIdentity {
    pub window_token: String,
    pub process_id: u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WindowCoordinateSpace {
    pub origin_x: f64,
    pub origin_y: f64,
    pub width: f64,
    pub height: f64,
    pub screenshot_width: u32,
    pub screenshot_height: u32,
}

impl WindowCoordinateSpace {
    #[expect(
        clippy::cast_possible_truncation,
        reason = "Round deliberately quantizes the Windows physical coordinate to its i32 pixel representation."
    )]
    pub fn model_to_screen(&self, x: f64, y: f64) -> Result<(i32, i32), ComputerUseError> {
        if !x.is_finite()
            || !y.is_finite()
            || self.screenshot_width == 0
            || self.screenshot_height == 0
            || x < 0.0
            || y < 0.0
            || x > f64::from(self.screenshot_width)
            || y > f64::from(self.screenshot_height)
        {
            return Err(invalid_input(
                "Computer Use coordinates are outside the observed window.",
            ));
        }
        let screen_x = self.origin_x + x * self.width / f64::from(self.screenshot_width);
        let screen_y = self.origin_y + y * self.height / f64::from(self.screenshot_height);
        Ok((screen_x.round() as i32, screen_y.round() as i32))
    }

    /// The inverse of `model_to_screen`, for describing where something the
    /// accessibility tree reports in screen pixels sits in the screenshot.
    /// Not clamped: an element partly outside the window keeps its true box.
    #[expect(
        clippy::cast_possible_truncation,
        reason = "Round deliberately quantizes accessibility bounds to screenshot pixels; off-window bounds remain signed."
    )]
    pub fn screen_to_model(&self, screen_x: f64, screen_y: f64) -> (i64, i64) {
        if self.width <= 0.0 || self.height <= 0.0 {
            return (0, 0);
        }
        let x = (screen_x - self.origin_x) * f64::from(self.screenshot_width) / self.width;
        let y = (screen_y - self.origin_y) * f64::from(self.screenshot_height) / self.height;
        (x.round() as i64, y.round() as i64)
    }

    /// Refuse to translate a coordinate through a frame the window has left.
    ///
    /// The observation id already proves the screenshot is the newest one, but
    /// nothing proved the window had not moved or resized since it was taken.
    /// Mapping through the stale origin puts the click at whatever now occupies
    /// those screen pixels - another window, the desktop, a different control.
    pub fn verify_still_current(&self, bounds: &Rect) -> Result<(), ComputerUseError> {
        let drifted = (bounds.x - self.origin_x).abs() > COORDINATE_DRIFT_TOLERANCE_PX
            || (bounds.y - self.origin_y).abs() > COORDINATE_DRIFT_TOLERANCE_PX
            || (bounds.width - self.width).abs() > COORDINATE_DRIFT_TOLERANCE_PX
            || (bounds.height - self.height).abs() > COORDINATE_DRIFT_TOLERANCE_PX;
        if !drifted {
            return Ok(());
        }
        Err(ComputerUseError::new(
            ComputerUseErrorCode::ObservationStale,
            "The window moved or resized after the screenshot, so Computer Use refused to act \
             on the old coordinates. Observe the window again.",
            true,
        ))
    }
}

/// Declare the host per-monitor DPI aware before it reads a single window
/// rectangle.
///
/// A DPI-unaware process is lied to by Windows: GetWindowRect returns
/// virtualized 96-DPI coordinates, GetDpiForWindow answers 96 for every window,
/// and the capture pipeline still hands back physical pixels. On a display at
/// 125 percent scaling that combination reports scale_factor 1.0 for a
/// screenshot that is 1.25x the rectangle the host injects into, so the model's
/// coordinates and the injected click disagree. Calling this before the first
/// window query makes every rectangle physical and the reported scale factor
/// true. It is idempotent: a process whose awareness is already set (by a
/// manifest, or by an earlier call) fails the call harmlessly.
pub fn ensure_process_dpi_awareness() {
    // SAFETY: The supplied DPI awareness context is a documented constant and this API takes no borrowed buffers or owned handles.
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

/// Whether this process reads physical pixels. Verifiable from a test, which is
/// the only way this stays true after someone adds a manifest.
pub fn is_process_per_monitor_dpi_aware() -> bool {
    // SAFETY: Both DPI queries take only thread-local/context handles returned by USER32 and do not retain pointers.
    unsafe {
        GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext())
            == DPI_AWARENESS_PER_MONITOR_AWARE
    }
}

/// CU-W06 (M-CU::MON04) / CU-W07 (M-CU::UX05): check the coordinate frame
/// before anything changes on screen, and again at the effect boundary.
///
/// Pointer actions used to bring the window to the front first and only then
/// notice that it had moved or resized since the screenshot: the refusal was
/// right, but the person's foreground had already been taken. `resolve` maps
/// the model's points through the current frame (and fails when the frame is
/// stale); it runs before `foreground`, so a stale frame changes nothing, and
/// once more after it, so a window that moves while it is being raised is not
/// clicked at the old point either.
pub fn resolve_before_foreground<P, R, F>(
    mut resolve: R,
    foreground: F,
) -> Result<P, ComputerUseError>
where
    P: PartialEq,
    R: FnMut() -> Result<P, ComputerUseError>,
    F: FnOnce() -> Result<(), ComputerUseError>,
{
    let planned = resolve()?;
    foreground()?;
    let current = resolve()?;
    if current != planned {
        return Err(ComputerUseError::new(
            ComputerUseErrorCode::ObservationStale,
            "The window moved while Computer Use brought it to the front, so nothing was              clicked. Observe the window again.",
            true,
        ));
    }
    Ok(current)
}

/// Wait out an asynchronous foreground handoff before calling it a mismatch.
///
/// `probe` reports who owns the foreground on each attempt; it is the seam the
/// tests drive. A handoff that lands on any attempt succeeds immediately; one
/// that never lands is still a retryable foreground_mismatch, so the run stops
/// rather than typing into whatever stole the focus.
pub fn acquire_foreground_with_retry<F>(
    expected: &ForegroundIdentity,
    mut probe: F,
) -> Result<(), ComputerUseError>
where
    F: FnMut(usize) -> ForegroundIdentity,
{
    let mut last = None;
    for attempt in 0..FOREGROUND_SETTLE_ATTEMPTS {
        let observed = probe(attempt);
        if &observed == expected {
            return Ok(());
        }
        last = Some(observed);
        if attempt + 1 < FOREGROUND_SETTLE_ATTEMPTS {
            std::thread::sleep(std::time::Duration::from_millis(
                FOREGROUND_SETTLE_INTERVAL_MS,
            ));
        }
    }
    verify_foreground_target(
        expected,
        &last.unwrap_or_else(|| ForegroundIdentity {
            window_token: "unapproved-window".to_owned(),
            process_id: 0,
        }),
    )
}

pub fn verify_foreground_target(
    expected: &ForegroundIdentity,
    actual: &ForegroundIdentity,
) -> Result<(), ComputerUseError> {
    if expected == actual {
        return Ok(());
    }
    Err(ComputerUseError::new(
        ComputerUseErrorCode::ForegroundMismatch,
        "Computer Use refused input because another window owns the foreground.",
        true,
    ))
}

pub fn validate_windows_key_chord(chord: &str) -> Result<(), ComputerUseError> {
    // SAFETY: Thread ID zero requests the calling thread layout; the returned HKL is borrowed and used only for the translation call.
    prepare_windows_key_chord(&[chord.to_owned()], unsafe { GetKeyboardLayout(0) }).map(|_| ())
}

#[derive(Clone)]
struct NativeWindow {
    hwnd: HWND,
    process_id: u32,
    process_started_at: u64,
    executable_path: PathBuf,
    /// The app drawn in the window (the framed Store app, or the owner).
    content: WindowContent,
    target: Target,
}

#[derive(Clone)]
struct NativeApplication {
    executable_path: PathBuf,
}

pub struct WindowsBackend {
    control: NativeControl,
    automation: Option<IUIAutomation>,
    com_initialized: bool,
    next_id: u64,
    window_ids: HashMap<(usize, u32, u64), String>,
    windows: HashMap<String, NativeWindow>,
    applications: HashMap<String, NativeApplication>,
    elements: HashMap<(String, u32), IUIAutomationElement>,
    observation_spaces: HashMap<String, WindowCoordinateSpace>,
    /// CU-W05: executable content digests per running process instance.
    content_digests: HashMap<(PathBuf, u32, u64), Option<String>>,
}

impl WindowsBackend {
    pub fn new() -> Result<Self, ComputerUseError> {
        let mut entropy = [0u8; 32];
        getrandom::fill(&mut entropy)
            .map_err(|_| input_failed("Native control entropy unavailable."))?;
        let epoch = entropy.iter().map(|byte| format!("{byte:02x}")).collect();
        let control = NativeControl::new(epoch, try_release_owned_inputs_independent);
        crate::windows_input_monitor::register_control(control.clone())?;
        control.start_service()?;
        ensure_process_dpi_awareness();
        // SAFETY: COM is initialized on this dispatch thread before creating the typed UI Automation interface; successful construction records the matching CoUninitialize obligation.
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED)
                .ok()
                .map_err(|error| windows_error("COM initialization", error))?;
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None::<&IUnknown>, CLSCTX_INPROC_SERVER)
                    .map_err(|error| windows_error("UI Automation initialization", error))?;
            Ok(Self {
                control,
                automation: Some(automation),
                com_initialized: true,
                next_id: 1,
                window_ids: HashMap::new(),
                windows: HashMap::new(),
                applications: HashMap::new(),
                elements: HashMap::new(),
                observation_spaces: HashMap::new(),
                content_digests: HashMap::new(),
            })
        }
    }

    pub fn control_port(&self) -> NativeControl {
        self.control.clone()
    }
    fn check_control(&self) -> Result<(), ComputerUseError> {
        if self.control.permits_own_input() {
            crate::windows_input_monitor::ensure()?;
        }
        if self.control.permits_own_input() {
            Ok(())
        } else {
            Err(ComputerUseError::new(
                ComputerUseErrorCode::Interrupted,
                "Native input authority has been withdrawn.",
                false,
            ))
        }
    }

    fn refresh(&mut self) -> Result<Vec<Application>, ComputerUseError> {
        // Metadata/hello must not install hooks. The host publishes the
        // admission ticket before enumeration can block, then arms monitoring.
        if self.control.permits_own_input() {
            crate::windows_input_monitor::ensure()?;
        }
        let mut handles = Vec::<HWND>::new();
        // SAFETY: EnumWindows invokes the callback synchronously. The LPARAM points to this live, uniquely borrowed Vec for the entire enumeration.
        unsafe {
            EnumWindows(
                Some(collect_visible_window),
                LPARAM((&mut handles as *mut Vec<HWND>) as isize),
            )
            .map_err(|error| windows_error("window enumeration", error))?;
        }
        let mut grouped = BTreeMap::<String, Application>::new();
        let mut refreshed_windows = HashMap::new();
        let mut refreshed_apps = HashMap::new();
        let mut live_content_keys = std::collections::HashSet::new();
        for hwnd in handles {
            let Some(candidate) = inspect_window(hwnd) else {
                continue;
            };
            // CU-24n: the app a person sees (the framed Store app inside an
            // ApplicationFrameHost window) is the app the policy and the
            // identity describe.
            let app_path = candidate.content.executable_path.clone();
            let digest = digest_path(&app_path);
            // CU-W05: the content digest is read once per running process
            // (a new process from a replaced binary is hashed afresh).
            let content_key = (
                app_path.clone(),
                candidate.content.process_id,
                candidate.content.process_started_at,
            );
            let content_digest = match self.content_digests.get(&content_key) {
                Some(known) => known.clone(),
                None => {
                    let computed = crate::application_identity::file_content_digest(&app_path)
                    .ok();
                    self.content_digests
                        .insert(content_key.clone(), computed.clone());
                    computed
                }
            };
            live_content_keys.insert(content_key);
            let executable_name = app_path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("application")
                .to_owned();
            let app_id = format!("app-{}", &digest[..20]);
            let key = (
                hwnd.0 as usize,
                candidate.process_id,
                candidate.process_started_at,
            );
            let target_id = self
                .window_ids
                .entry(key)
                .or_insert_with(|| {
                    let id = format!("window-{}", self.next_id);
                    self.next_id += 1;
                    id
                })
                .clone();
            let target = Target {
                id: target_id.clone(),
                app_id: app_id.clone(),
                title: candidate.title,
                bounds: candidate.bounds,
                scale_factor: candidate.scale_factor,
                control_tier: classify_application(&executable_name),
            };
            refreshed_windows.insert(
                target_id,
                NativeWindow {
                    hwnd,
                    process_id: candidate.process_id,
                    process_started_at: candidate.process_started_at,
                    executable_path: candidate.executable_path.clone(),
                    content: candidate.content.clone(),
                    target: target.clone(),
                },
            );
            refreshed_apps.insert(
                app_id.clone(),
                NativeApplication {
                    executable_path: app_path,
                },
            );
            grouped
                .entry(app_id.clone())
                .and_modify(|application| application.windows.push(target.clone()))
                .or_insert_with(|| Application {
                    id: app_id,
                    identity: crate::application_identity::windows_application_identity(
                        &executable_name,
                        digest,
                        content_digest.as_deref(),
                    ),
                    display_name: executable_name,
                    is_running: true,
                    windows: vec![target],
                });
        }
        self.windows = refreshed_windows;
        self.applications = refreshed_apps;
        self.content_digests
            .retain(|key, _| live_content_keys.contains(key));
        Ok(grouped.into_values().collect())
    }

    fn native_window(&self, target: &Target) -> Result<NativeWindow, ComputerUseError> {
        let native = self
            .windows
            .get(&target.id)
            .cloned()
            .ok_or_else(target_changed)?;
        // SAFETY: IsWindow accepts a possibly stale HWND without dereferencing caller memory; failure is handled before any further window query.
        unsafe {
            if !IsWindow(Some(native.hwnd)).as_bool() {
                return Err(target_changed());
            }
        }
        let observed = inspect_window(native.hwnd).ok_or_else(target_changed)?;
        if observed.process_id != native.process_id
            || observed.process_started_at != native.process_started_at
            || observed.executable_path != native.executable_path
            || observed.content != native.content
        {
            return Err(target_changed());
        }
        Ok(native)
    }

    fn foreground(&self, native: &NativeWindow) -> Result<(), ComputerUseError> {
        self.check_control()?;
        let expected = ForegroundIdentity {
            window_token: native.target.id.clone(),
            process_id: native.process_id,
        };
        // SAFETY: The closure uses live HWND values only as USER32 identifiers and a writable local PID output; no pointers escape the synchronous queries.
        acquire_foreground_with_retry(&expected, |attempt| unsafe {
            // Ask again on every attempt: the first request can be swallowed
            // while another window is still finishing its own activation.
            if self.check_control().is_ok() {
                let _ = bring_window_to_front(native.hwnd);
            }
            let _ = attempt;
            let foreground = GetForegroundWindow();
            let mut process_id = 0u32;
            GetWindowThreadProcessId(foreground, Some(&mut process_id));
            let window_token = self
                .windows
                .values()
                .find(|window| window.hwnd == foreground)
                .map(|window| window.target.id.clone())
                .unwrap_or_else(|| "unapproved-window".to_owned());
            ForegroundIdentity {
                window_token,
                process_id,
            }
        })
        .map_err(|error| {
            if error.code != ComputerUseErrorCode::ForegroundMismatch {
                return error;
            }
            // One plain sentence the agent can pass on as it is: what did not
            // happen, and the one thing the person can do about it.
            let window = native
                .target
                .title
                .as_deref()
                .filter(|title| !title.trim().is_empty())
                .map(|title| format!("the \"{title}\" window"))
                .unwrap_or_else(|| "the approved window".to_owned());
            ComputerUseError::new(
                ComputerUseErrorCode::ForegroundMismatch,
                format!(
                    "Windows did not let Codevalanche bring {window} to the front, so nothing was \
                     clicked or typed. Ask the user to click that window once, then try again."
                ),
                true,
            )
        })
    }

    fn ensure_keyboard_input_target(&self, native: &NativeWindow) -> Result<(), ComputerUseError> {
        let automation = self.automation.as_ref().ok_or_else(target_changed)?;
        // SAFETY: The retained UI Automation interface is alive for this call, which returns an owned element.
        let focused = unsafe { automation.GetFocusedElement() }
            .map_err(|error| windows_error("keyboard focus verification", error))?;
        ensure_non_password_element(&focused)?;
        // SAFETY: The owned focused element is alive for this scalar property query; failure is handled.
        let process_id = unsafe { focused.CurrentProcessId() }
            .map_err(|error| windows_error("keyboard focus identity", error))?;
        self.check_control()?;
        // A Store app's focused control belongs to the framed app's process,
        // not to the frame that owns the top-level window.
        let focused_process = process_id as u32;
        // SAFETY: GetForegroundWindow takes no arguments and returns an opaque HWND compared by value.
        if unsafe { GetForegroundWindow() } != native.hwnd {
            return Err(target_changed());
        }
        let owned_by_window = focused_process == native.process_id
            || focused_process == native.content.process_id;
        // CU5-26n: a web view (WebView2: Codevalanche itself, new Outlook,
        // Teams, WhatsApp) draws its page in a child process, so the focused
        // field belongs to msedgewebview2.exe and not to the app. Typing was
        // refused there while clicks worked. Such a field still lives inside
        // the approved window: its nearest native window has that window as
        // its root, as a click's target does (`ensure_pointer_target`).
        if !keyboard_focus_is_inside_window(owned_by_window, || {
            focused_root_window(automation, &focused).map(|root| root == native.hwnd)
        }) {
            return Err(target_changed());
        }
        Ok(())
    }

    #[expect(
        clippy::cast_possible_truncation,
        reason = "Windows RECT dimensions are physical pixel counts; round deliberately quantizes them to the u32 screenshot extent."
    )]
    fn coordinate_space(
        &self,
        native: &NativeWindow,
    ) -> Result<WindowCoordinateSpace, ComputerUseError> {
        let bounds = current_bounds(native.hwnd)?;
        if let Some(space) = self.observation_spaces.get(&native.target.id) {
            space.verify_still_current(&bounds)?;
            return Ok(*space);
        }
        Ok(WindowCoordinateSpace {
            origin_x: bounds.x,
            origin_y: bounds.y,
            width: bounds.width,
            height: bounds.height,
            screenshot_width: bounds.width.max(1.0).round() as u32,
            screenshot_height: bounds.height.max(1.0).round() as u32,
        })
    }

    fn observe_accessibility(
        &mut self,
        native: &NativeWindow,
        space: &WindowCoordinateSpace,
    ) -> Result<AccessibilityState, ComputerUseError> {
        self.elements
            .retain(|(target_id, _), _| target_id != &native.target.id);
        let automation = self.automation.as_ref().cloned().ok_or_else(|| {
            ComputerUseError::new(
                ComputerUseErrorCode::Unavailable,
                "Windows UI Automation has already shut down.",
                false,
            )
        })?;
        // Cache five properties with each bounded walker call. Never ask a
        // provider to materialize an entire unbounded subtree or reuse an
        // old observation. Password, focus and identity gates stay live.
        let cache = observation_cache(&automation).ok();
        // SAFETY: The UIA interface and cache live throughout the call and
        // the approved opaque HWND is only passed to UIA.
        let root = unsafe {
            cache.as_ref()
                .and_then(|c| automation.ElementFromHandleBuildCache(native.hwnd, c).ok())
                .map_or_else(|| automation.ElementFromHandle(native.hwnd), Ok)
        }
            .map_err(|error| windows_error("UI Automation window observation", error))?;
        // SAFETY: The retained UI Automation interface is alive for this COM property call, which returns an owned typed walker.
        let walker = unsafe { automation.RawViewWalker() }
            .map_err(|error| windows_error("UI Automation tree walker", error))?;
        let mut lines = Vec::new();
        let mut focused = None;
        let mut next_index = 1u32;
        self.walk_element(
            &native.target.id,
            &walker,
            cache.as_ref(),
            root,
            0,
            space,
            &mut next_index,
            &mut lines,
            &mut focused,
        );
        Ok(AccessibilityState {
            tree: lines.join("\n"),
            focused_element: focused,
            selected_text: None,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_element(
        &mut self,
        target_id: &str,
        walker: &IUIAutomationTreeWalker,
        cache: Option<&IUIAutomationCacheRequest>,
        element: IUIAutomationElement,
        depth: u32,
        space: &WindowCoordinateSpace,
        next_index: &mut u32,
        lines: &mut Vec<String>,
        focused: &mut Option<String>,
    ) {
        if *next_index > MAX_ACCESSIBILITY_ELEMENTS || depth > MAX_ACCESSIBILITY_DEPTH {
            return;
        }
        let index = *next_index;
        *next_index += 1;
        // SAFETY: The retained UIA element is alive for the property call; the returned BSTR is owned by the binding and copied before release.
        let name = unsafe { element.CachedName().or_else(|_| element.CurrentName()) }
            .map(|value| sanitize_text(&value.to_string(), 240))
            .unwrap_or_default();
        // SAFETY: The retained UIA element is alive for this scalar property query; failure is handled.
        let control_type = unsafe { element.CachedControlType().or_else(|_| element.CurrentControlType()) }
            .map(|value| value.0)
            .unwrap_or_default();
        // SAFETY: The retained UIA element is alive for this scalar property query; failure is handled.
        let enabled = unsafe { element.CachedIsEnabled().or_else(|_| element.CurrentIsEnabled()) }
            .map(|value| value.as_bool())
            .unwrap_or(false);
        // SAFETY: The retained UIA element is alive for this scalar property query; failure is handled.
        let has_focus = unsafe { element.CachedHasKeyboardFocus().or_else(|_| element.CurrentHasKeyboardFocus()) }
            .map(|value| value.as_bool())
            .unwrap_or(false);
        // SAFETY: The retained UIA element is alive for this bounds query; the binding owns its return storage.
        let bounds = unsafe { element.CachedBoundingRectangle().or_else(|_| element.CurrentBoundingRectangle()) }.ok();
        // Boxes are in SCREENSHOT pixels, the same space every click takes.
        // They used to be raw screen pixels, which a model cannot click
        // without knowing where the window sits and how much the screenshot
        // was shrunk.
        let bounds_text = bounds
            .filter(|rect| rect.right > rect.left && rect.bottom > rect.top)
            .map(|rect| {
                let (left, top) = space.screen_to_model(f64::from(rect.left), f64::from(rect.top));
                let (right, bottom) =
                    space.screen_to_model(f64::from(rect.right), f64::from(rect.bottom));
                format!(" box={left},{top},{right},{bottom}")
            })
            .unwrap_or_default();
        let line = format!(
            "{}control={} name={:?} enabled={}{} [index={}]",
            "  ".repeat(depth as usize),
            control_type,
            name,
            enabled,
            bounds_text,
            index,
        );
        if has_focus {
            *focused = Some(line.trim().to_owned());
        }
        lines.push(line);
        self.elements
            .insert((target_id.to_owned(), index), element.clone());
        // SAFETY: Both typed COM interfaces are retained during this synchronous tree query; the returned child interface is owned.
        if depth == MAX_ACCESSIBILITY_DEPTH || *next_index > MAX_ACCESSIBILITY_ELEMENTS {
            return;
        }
        let mut child = unsafe {
            match cache {
                Some(c) => walker.GetFirstChildElementBuildCache(&element, c)
                    .or_else(|_| walker.GetFirstChildElement(&element)),
                None => walker.GetFirstChildElement(&element),
            }
        }.ok();
        while let Some(current) = child {
            self.walk_element(
                target_id,
                walker,
                cache,
                current.clone(),
                depth + 1,
                space,
                next_index,
                lines,
                focused,
            );
            if *next_index > MAX_ACCESSIBILITY_ELEMENTS {
                break;
            }
            // SAFETY: Walker and current child are retained during this synchronous sibling query; the returned sibling interface is owned.
            child = unsafe {
                match cache {
                    Some(c) => walker.GetNextSiblingElementBuildCache(&current, c)
                        .or_else(|_| walker.GetNextSiblingElement(&current)),
                    None => walker.GetNextSiblingElement(&current),
                }
            }.ok();
        }
    }

    fn invoke_element(&self, target_id: &str, index: u32) -> Result<(), ComputerUseError> {
        let element = self
            .elements
            .get(&(target_id.to_owned(), index))
            .ok_or_else(|| stale_element(index))?;
        let pattern: IUIAutomationInvokePattern =
            // SAFETY: The retained element is queried for the typed Invoke pattern using its matching UIA pattern identifier.
            unsafe { element.GetCurrentPatternAs(UIA_InvokePatternId) }
                .map_err(|error| windows_error("UI Automation invoke pattern", error))?;
        self.check_control()?;
        // SAFETY: The owned typed Invoke interface remains alive throughout this synchronous COM call.
        unsafe { pattern.Invoke() }.map_err(|error| windows_error("UI Automation invoke", error))
    }

    fn set_element_value(
        &self,
        target_id: &str,
        index: u32,
        value: &str,
    ) -> Result<(), ComputerUseError> {
        let element = self
            .elements
            .get(&(target_id.to_owned(), index))
            .ok_or_else(|| stale_element(index))?;
        set_automation_element_value(element, value, || self.check_control())
    }
}

fn observation_cache(automation: &IUIAutomation) -> windows::core::Result<IUIAutomationCacheRequest> {
    // SAFETY: All interfaces stay owned on this COM thread. Only known UIA
    // property identifiers are requested, with the default scope (element).
    unsafe {
        let cache = automation.CreateCacheRequest()?;
        for property in [
            UIA_NamePropertyId,
            UIA_ControlTypePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_HasKeyboardFocusPropertyId,
            UIA_BoundingRectanglePropertyId,
        ] {
            cache.AddProperty(property)?;
        }
        Ok(cache)
    }
}

impl Drop for WindowsBackend {
    fn drop(&mut self) {
        if self.com_initialized {
            self.elements.clear();
            self.automation.take();
            // SAFETY: The automation interface is dropped first and com_initialized records a successful CoInitializeEx on this dispatch thread.
            unsafe { CoUninitialize() };
            self.com_initialized = false;
        }
    }
}

impl ComputerUseBackend for WindowsBackend {
    fn capabilities(&self) -> Result<CapabilitySnapshot, ComputerUseError> {
        // Probed, not declared: these used to be four constant `true`s, so the
        // Settings dots were green even where capture could never work.
        let capture = GraphicsCaptureApi::is_supported().unwrap_or(false);
        let accessibility = self.automation.is_some();
        // SAFETY: The INPUT discriminant is checked before reading the matching union field; every INPUT was initialized by the event constructors.
        let input = unsafe {
            GetSystemMetrics(SM_CXVIRTUALSCREEN) > 1 && GetSystemMetrics(SM_CYVIRTUALSCREEN) > 1
        };
        Ok(CapabilitySnapshot {
            platform: ComputerUsePlatform::Windows,
            capture,
            accessibility,
            input,
            global_escape: input,
            screen_recording_permission: PermissionStatus::NotRequired,
            accessibility_permission: if accessibility {
                PermissionStatus::Granted
            } else {
                PermissionStatus::Unknown
            },
        })
    }

    fn list_apps(&mut self) -> Result<Vec<Application>, ComputerUseError> {
        self.refresh()
    }

    fn list_windows(&mut self, app_id: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        let apps = self.refresh()?;
        Ok(apps
            .into_iter()
            .filter(|app| app_id.is_none_or(|id| id == app.id))
            .flat_map(|app| app.windows)
            .collect())
    }

    fn launch_app(&mut self, app_id: &str) -> Result<(), ComputerUseError> {
        let application = self.applications.get(app_id).ok_or_else(target_changed)?;
        // Lot G — G3 (SEC-05): the same table `open_app` and the tiers use.
        let executable_name = application
            .executable_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("application");
        if !crate::app_policy::may_open_executable(executable_name, executable_name) {
            return Err(blocked_launch(executable_name));
        }
        self.check_control()?;
        Command::new(&application.executable_path)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|error| {
                ComputerUseError::new(
                    ComputerUseErrorCode::InputFailed,
                    format!("Computer Use could not launch the approved application: {error}"),
                    false,
                )
            })
    }

    fn open_app(&mut self, name: &str) -> Result<String, ComputerUseError> {
        self.check_control()?;
        if is_blocked_launch_name(name) {
            return Err(blocked_launch(name));
        }
        let entries = list_start_menu_apps()?;
        let entry = resolve_start_menu_app(&entries, name)?;
        if is_blocked_launch_name(&entry.display_name) {
            return Err(blocked_launch(&entry.display_name));
        }
        // Explorer resolves an AppsFolder entry for a Store app and a desktop
        // app alike, which a direct exe spawn cannot (Windows 11 Notepad is a
        // Store app with no stable exe path). Nothing is passed but the entry.
        let explorer = std::env::var_os("SystemRoot")
            .or_else(|| std::env::var_os("SYSTEMROOT"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("C:\\Windows"))
            .join("explorer.exe");
        self.check_control()?;
        Command::new(explorer)
            .arg(format!("shell:AppsFolder\\{}", entry.parsing_name))
            .spawn()
            .map(|_| entry.display_name.clone())
            .map_err(|error| {
                ComputerUseError::new(
                    ComputerUseErrorCode::InputFailed,
                    format!("Windows could not open {}: {error}", entry.display_name),
                    false,
                )
            })
    }

    #[expect(
        clippy::cast_possible_truncation,
        reason = "The size hint is a positive integral Windows RECT extent. Actual frame dimensions are checked below."
    )]
    fn observe(&mut self, target: &Target) -> Result<BackendObservation, ComputerUseError> {
        self.check_control()?;
        let native = self.native_window(target)?;
        crate::windows_screenshot::ensure_capture_not_private(native.hwnd)?;
        let bounds = current_bounds(native.hwnd)?;
        let (width, height) = model_screenshot_size(
            bounds.width.max(1.0) as u32, bounds.height.max(1.0) as u32,
        );
        let mut space = WindowCoordinateSpace {
            origin_x: bounds.x,
            origin_y: bounds.y,
            width: bounds.width,
            height: bounds.height,
            screenshot_width: width,
            screenshot_height: height,
        };
        // Keep UI Automation and its element references on the dispatch
        // thread. Only the opaque Windows handle crosses to the one-frame
        // capture worker. It is always joined before the observation returns.
        let handle = native.hwnd.0 as usize;
        let (captured, mut accessibility) = std::thread::scope(|scope| {
            let frame = std::thread::Builder::new()
                .spawn_scoped(scope, move || capture_window(HWND(handle as *mut _)))
                .map_err(|_| ComputerUseError::new(
                    ComputerUseErrorCode::CaptureFailed, "Could not start window capture.", true,
                ))?;
            let controls = self.observe_accessibility(&native, &space);
            let image = frame.join().map_err(|_| ComputerUseError::new(
                ComputerUseErrorCode::CaptureFailed, "Window capture did not complete.", true,
            ))??;
            Ok::<_, ComputerUseError>((image, controls?))
        })?;
        self.check_control()?;
        // A newly activated web accessibility provider can initially expose
        // only its document. Retry once after capture, never on a timer.
        let cold_document = !self.observation_spaces.contains_key(&target.id)
            && accessibility.tree.lines().any(|l| l.trim_start().starts_with("control=50030 ") && l.contains(" box="))
            && !accessibility.tree.lines().any(|l| l.trim_start().starts_with("control=50004 ") && l.contains(" box="));
        if cold_document || (width, height) != (captured.width, captured.height) {
            space.screenshot_width = captured.width;
            space.screenshot_height = captured.height;
            accessibility = self.observe_accessibility(&native, &space)?;
        }
        self.check_control()?;
        self.native_window(target)?;
        space.verify_still_current(&current_bounds(native.hwnd)?)?;
        crate::windows_screenshot::ensure_capture_not_private(native.hwnd)?;
        self.observation_spaces.insert(target.id.clone(), space);
        Ok(BackendObservation {
            captured_at_ms: current_time_millis(),
            screenshot: Some(codevalanche_computer_use_protocol::Screenshot {
                id: format!("windows-shot-{}", current_time_millis()),
                mime_type: "image/png".to_owned(),
                data_base64: base64::engine::general_purpose::STANDARD.encode(captured.png),
                width: captured.width,
                height: captured.height,
                origin_x: bounds.x,
                origin_y: bounds.y,
                scale_factor: native.target.scale_factor,
            }),
            accessibility: Some(accessibility),
        })
    }

    fn preflight_text(&self, target: &Target, text: &str) -> Result<(), ComputerUseError> {
        if text.contains(['\n', '\r']) {
            let native = self.native_window(target)?;
            check_typed_line_breaks(&native.content.executable_path, text)?;
        }
        Ok(())
    }

    fn preflight_set_value(
        &self,
        target: &Target,
        element_index: u32,
        value: &str,
    ) -> Result<(), ComputerUseError> {
        let native = self.native_window(target)?;
        if !is_notepad(&native.content.executable_path) {
            return Ok(());
        }
        let element = self
            .elements
            .get(&(target.id.clone(), element_index))
            .ok_or_else(|| stale_element(element_index))?;
        // SAFETY: The retained UIA element is alive for this scalar property query; failure is handled.
        let document = unsafe { element.CurrentControlType() }.is_ok_and(|kind| kind.0 == 50030);
        // SAFETY: The retained element is queried for the typed Value pattern using its matching UIA pattern identifier.
        let current = unsafe { element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
            // SAFETY: The owned typed Value interface remains alive throughout this synchronous property read.
            .and_then(|pattern| unsafe { pattern.CurrentValue() })
            .map(|text| text.to_string())
            .map_err(|error| windows_error("UI Automation current value", error))?;
        check_notepad_replacement(&native.content.executable_path, document, &current, value)
    }

    fn preflight_keys(&self, target: &Target, keys: &[String]) -> Result<(), ComputerUseError> {
        let native = self.native_window(target)?;
        let (_, layout) = target_keyboard_layout(&native)?;
        prepare_windows_key_chord(keys, layout).map(|_| ())
    }

    fn act(&mut self, target: &Target, action: &ComputerUseAction) -> Result<(), ComputerUseError> {
        self.check_control()?;
        let native = self.native_window(target)?;
        enforce_control_tier(target.control_tier, action)?;
        match action {
            ComputerUseAction::Invoke { element_index } => {
                self.invoke_element(&target.id, *element_index)
            }
            ComputerUseAction::SetValue {
                element_index,
                value,
            } => {
                // Recheck right before the write: the batch preflight ran
                // before any earlier step of this call.
                self.preflight_set_value(target, *element_index, value)?;
                self.set_element_value(&target.id, *element_index, value)
            }
            ComputerUseAction::Click {
                x,
                y,
                button,
                count,
            } => {
                let (screen_x, screen_y) = resolve_before_foreground(
                    || self.coordinate_space(&native)?.model_to_screen(*x, *y),
                    || self.foreground(&native),
                )?;
                ensure_pointer_target(native.hwnd, (screen_x, screen_y))?;
                self.check_control()?;
                send_click(screen_x, screen_y, *button, *count)
            }
            ComputerUseAction::Type { text } => {
                check_typed_line_breaks(&native.content.executable_path, text)?;
                self.foreground(&native)?;
                self.ensure_keyboard_input_target(&native)?;
                send_unicode_text(text)
            }
            ComputerUseAction::Press { keys } => {
                // Refuse a system shortcut before the window is even brought
                // forward: a refused chord should change nothing on screen.
                let (thread_id, layout) = target_keyboard_layout(&native)?;
                let parsed = prepare_windows_key_chord(keys, layout)?;
                self.foreground(&native)?;
                // SAFETY: The thread ID is reused only for a scalar layout query; the borrowed HKL is compared without dereferencing it.
                if unsafe { GetKeyboardLayout(thread_id) } != layout {
                    return Err(ComputerUseError::new(
                        ComputerUseErrorCode::ObservationStale,
                        "The target keyboard layout changed before input.",
                        true,
                    ));
                }
                self.ensure_keyboard_input_target(&native)?;
                send_key_chord(&parsed)
            }
            ComputerUseAction::Scroll {
                x,
                y,
                delta_x,
                delta_y,
            } => {
                let (screen_x, screen_y) = resolve_before_foreground(
                    || self.coordinate_space(&native)?.model_to_screen(*x, *y),
                    || self.foreground(&native),
                )?;
                ensure_pointer_target(native.hwnd, (screen_x, screen_y))?;
                self.check_control()?;
                send_scroll(screen_x, screen_y, *delta_x, *delta_y)
            }
            ComputerUseAction::Drag {
                from_x,
                from_y,
                to_x,
                to_y,
            } => {
                let (start, end) = resolve_before_foreground(
                    || {
                        let space = self.coordinate_space(&native)?;
                        Ok((
                            space.model_to_screen(*from_x, *from_y)?,
                            space.model_to_screen(*to_x, *to_y)?,
                        ))
                    },
                    || self.foreground(&native),
                )?;
                ensure_pointer_target(native.hwnd, start)?;
                ensure_pointer_target(native.hwnd, end)?;
                self.check_control()?;
                send_drag(native.hwnd, start, end)
            }
        }
    }

    fn release_inputs(&mut self) {
        let _ = release_owned_inputs();
    }

    fn try_release_inputs(&mut self) -> Result<(), ComputerUseError> {
        release_owned_inputs()
    }

    fn emergency_stop_requested(&self) -> bool {
        let snapshot = self.control.snapshot();
        self.control
            .physical_escape_pending(snapshot.authority_epoch)
    }

    fn human_input_epoch(&self) -> Option<u64> {
        crate::windows_input_monitor::ensure()
            .ok()
            .and_then(|monitor| monitor.human_epoch())
    }
}

struct WindowCandidate {
    /// The process that owns the top-level window (ApplicationFrameHost.exe
    /// for a Store app). Foreground checks compare against this one.
    process_id: u32,
    process_started_at: u64,
    executable_path: PathBuf,
    /// The app the person sees in the window: the framed Store app
    /// (CalculatorApp.exe, SystemSettings.exe) when the window is a Store
    /// app frame, otherwise the owner itself. Policy, identity and keyboard
    /// focus checks use this one.
    content: WindowContent,
    title: Option<String>,
    bounds: Rect,
    scale_factor: f64,
}

#[derive(Clone, PartialEq, Eq)]
struct WindowContent {
    process_id: u32,
    process_started_at: u64,
    executable_path: PathBuf,
}

/// The executable of a running process and when it started.
fn process_image(process_id: u32) -> Option<(PathBuf, u64)> {
    // SAFETY: The output pointers refer to live local buffers with their actual capacities; the handle is closed before returning.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id).ok()?;
        let result = (|| {
            let mut path_buffer = vec![0u16; 32_768];
            let mut path_len = u32::try_from(path_buffer.len()).ok()?;
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(path_buffer.as_mut_ptr()),
                &mut path_len,
            )
            .ok()?;
            path_buffer.truncate(path_len as usize);
            let mut creation = FILETIME::default();
            let mut exit = FILETIME::default();
            let mut kernel = FILETIME::default();
            let mut user = FILETIME::default();
            GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user).ok()?;
            Some((
                PathBuf::from(OsString::from_wide(&path_buffer)),
                (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime),
            ))
        })();
        let _ = CloseHandle(handle);
        result
    }
}

/// Whether this executable is the frame Windows puts around every Store app.
pub(crate) fn is_store_app_frame(executable_path: &std::path::Path) -> bool {
    executable_path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("ApplicationFrameHost.exe"))
}

/// # Safety
/// Called only by EnumChildWindows with the live state pointer passed by `framed_process_id`.
unsafe extern "system" fn find_framed_process(hwnd: HWND, lparam: LPARAM) -> BOOL {
    // SAFETY: EnumChildWindows passes back the pointer to the caller's live (frame pid, found pid) pair and calls back synchronously.
    let state = unsafe { &mut *(lparam.0 as *mut (u32, u32)) };
    let mut process_id = 0u32;
    // SAFETY: EnumChildWindows supplies the HWND; the PID output is a live local.
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut process_id)) };
    if process_id != 0 && process_id != state.0 {
        state.1 = process_id;
        return false.into();
    }
    true.into()
}

/// The process of the Store app drawn inside an ApplicationFrameHost window:
/// the one child window that belongs to another process (its CoreWindow).
/// None while Windows has the app suspended or minimized and the child is
/// detached; the frame then stays Denied, as before.
fn framed_process_id(frame: HWND, frame_process_id: u32) -> Option<u32> {
    let mut state = (frame_process_id, 0u32);
    // SAFETY: The callback only reads HWNDs and writes the live local pair whose pointer it receives; enumeration is synchronous.
    unsafe {
        let _ = EnumChildWindows(
            Some(frame),
            Some(find_framed_process),
            LPARAM((&mut state as *mut (u32, u32)) as isize),
        );
    }
    (state.1 != 0).then_some(state.1)
}

/// # Safety
/// Called only by EnumWindows with the live Vec pointer passed by refresh.
unsafe extern "system" fn collect_visible_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
    // SAFETY: EnumWindows receives a pointer to the caller's live Vec and invokes callbacks synchronously and serially; this is its only mutable borrow during enumeration.
    let handles = unsafe { &mut *(lparam.0 as *mut Vec<HWND>) };
    // SAFETY: EnumWindows supplies the HWND; visibility queries accept stale window identifiers and retain no pointers.
    if unsafe { IsWindowVisible(hwnd).as_bool() }
        // SAFETY: EnumWindows supplies the HWND; this length query writes no caller memory and retains no pointers.
        && unsafe { GetWindowTextLengthW(hwnd) } > 0
        // SAFETY: EnumWindows supplies the HWND and GWL_EXSTYLE is a documented scalar property index.
        && unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } & WS_EX_TOOLWINDOW.0 as isize == 0
    {
        handles.push(hwnd);
    }
    true.into()
}

fn inspect_window(hwnd: HWND) -> Option<WindowCandidate> {
    // SAFETY: All output pointers refer to live local buffers with their actual capacities; process handles are opened and closed inside `process_image`.
    unsafe {
        let mut process_id = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut process_id));
        if process_id == 0 {
            return None;
        }
        let result = (|| {
            let (executable_path, process_started_at) = process_image(process_id)?;
            // CU-24n: a Store app (Calculator, Settings) lives inside a frame
            // owned by ApplicationFrameHost.exe. Judge the window by the app
            // it frames, so Calculator is Full and Settings stays Denied.
            let content = is_store_app_frame(&executable_path)
                .then(|| framed_process_id(hwnd, process_id))
                .flatten()
                .and_then(|framed| {
                    process_image(framed).map(|(path, started)| WindowContent {
                        process_id: framed,
                        process_started_at: started,
                        executable_path: path,
                    })
                })
                .unwrap_or_else(|| WindowContent {
                    process_id,
                    process_started_at,
                    executable_path: executable_path.clone(),
                });
            let length = GetWindowTextLengthW(hwnd);
            let mut title_buffer = vec![0u16; (length.max(0) + 1) as usize];
            let copied = GetWindowTextW(hwnd, &mut title_buffer);
            let title = (copied > 0)
                .then(|| {
                    sanitize_text(
                        &String::from_utf16_lossy(
                            title_buffer.get(..usize::try_from(copied).ok()?)?,
                        ),
                        240,
                    )
                    .into()
                })
                .flatten();
            let bounds = current_bounds(hwnd).ok()?;
            if bounds.width <= 1.0 || bounds.height <= 1.0 {
                return None;
            }
            let dpi = GetDpiForWindow(hwnd);
            Some(WindowCandidate {
                process_id,
                process_started_at,
                executable_path,
                content,
                title,
                bounds,
                scale_factor: if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 },
            })
        })();
        result
    }
}

/// The rectangle the user can actually see, which is the rectangle the capture
/// pipeline returns.
///
/// GetWindowRect includes the invisible resize border DWM keeps around a
/// window: measured on a maximized window on a 200 percent display, the window
/// rect is 3866x2090 at (3827, -13) while the captured frame is 3840x2064.
/// Stretching that frame across the window rect put the model's (0, 0) at
/// screen (3827, -13) - thirteen physical pixels up and to the left of the
/// first pixel the model was shown, and the same drift the other way at the
/// right edge, which is enough to miss a close button or a scrollbar. The DWM
/// extended frame bounds are exactly the captured rectangle, so the mapping
/// becomes the identity it always claimed to be. Windows without DWM frames
/// fall back to the window rect.
fn current_bounds(hwnd: HWND) -> Result<Rect, ComputerUseError> {
    let mut rect = RECT::default();
    // SAFETY: The RECT output is initialized, writable and correctly sized; DWM writes at most size_of::<RECT>() bytes and keeps no pointer.
    let extended = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            std::ptr::from_mut(&mut rect).cast(),
            u32::try_from(std::mem::size_of::<RECT>()).unwrap_or(16),
        )
    };
    if extended.is_err() || rect.right <= rect.left || rect.bottom <= rect.top {
        rect = RECT::default();
        // SAFETY: The initialized RECT is writable for the synchronous USER32 call; the binding supplies the exact RECT layout.
        unsafe { GetWindowRect(hwnd, &mut rect) }
            .map_err(|error| windows_error("window bounds", error))?;
    }
    Ok(Rect {
        x: f64::from(rect.left),
        y: f64::from(rect.top),
        width: f64::from(rect.right - rect.left),
        height: f64::from(rect.bottom - rect.top),
    })
}

/// The built-in tier of an application, by the category it belongs to - the
/// same categories Claude Code uses. Lot G — G3 (SEC-05): answered by the one
/// table in `app_policy.rs`, the same one that decides what an agent may open.
fn classify_application(executable_name: &str) -> ControlTier {
    crate::app_policy::tier_for_executable(executable_name)
}

/// What each tier lets through, checked on every action (not only when the
/// session starts). Click only means left clicks, scrolling and the matching
/// accessibility "invoke"; typing, key presses, right or middle clicks and
/// dragging are refused, the same line Claude Code draws for terminals and
/// editors.
fn enforce_control_tier(
    tier: ControlTier,
    action: &ComputerUseAction,
) -> Result<(), ComputerUseError> {
    let allowed = match tier {
        ControlTier::Full => true,
        ControlTier::ClickOnly => matches!(
            action,
            ComputerUseAction::Click {
                button: MouseButton::Left,
                ..
            } | ComputerUseAction::Scroll { .. }
                | ComputerUseAction::Invoke { .. }
        ),
        ControlTier::ViewOnly | ControlTier::Denied => false,
    };
    if allowed {
        return Ok(());
    }
    let message = match tier {
        ControlTier::ClickOnly => {
            "This app is click-only for Computer Use (terminals and code editors): left clicks \
             and scrolling work, but typing, key presses, right-clicks and dragging do not. Use \
             your own shell or file tools for that instead."
        }
        ControlTier::ViewOnly => {
            "This app is view-only for Computer Use (browsers and trading apps): you can take \
             screenshots of it, but not click or type in it. Use the built-in browser tools for \
             web pages instead."
        }
        _ => "Codevalanche does not let an agent control this app.",
    };
    Err(ComputerUseError::new(
        ComputerUseErrorCode::TargetDenied,
        message,
        false,
    ))
}

/// One entry of the Start menu's app list (the shell's AppsFolder).
#[derive(Clone, Debug, PartialEq)]
struct StartMenuApp {
    display_name: String,
    parsing_name: String,
}

/// Every app the Start menu lists, running or not, by display name and the
/// shell's own id for it. Read-only.
fn list_start_menu_apps() -> Result<Vec<StartMenuApp>, ComputerUseError> {
    // SAFETY: COM was initialized by WindowsBackend. Typed Shell interfaces own their references; Next receives a live one-element buffer and matching fetched-count output.
    unsafe {
        let folder: IShellItem = SHGetKnownFolderItem(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None)
            .map_err(|error| windows_error("reading the Start menu app list", error))?;
        let items: IEnumShellItems = folder
            .BindToHandler(None::<&IBindCtx>, &BHID_EnumItems)
            .map_err(|error| windows_error("reading the Start menu app list", error))?;
        let mut entries = Vec::new();
        loop {
            let mut batch = [None];
            let mut fetched = 0u32;
            if items
                .Next(&mut batch, Some(&mut fetched as *mut u32))
                .is_err()
                || fetched == 0
            {
                break;
            }
            let [item] = &mut batch;
            let Some(item) = item.take() else { break };
            let (Some(display_name), Some(parsing_name)) = (
                shell_item_name(&item, SIGDN_NORMALDISPLAY),
                shell_item_name(&item, SIGDN_PARENTRELATIVEPARSING),
            ) else {
                continue;
            };
            if !display_name.trim().is_empty() && !parsing_name.trim().is_empty() {
                entries.push(StartMenuApp {
                    display_name: sanitize_text(&display_name, 240),
                    parsing_name,
                });
            }
            if entries.len() >= 4096 {
                break;
            }
        }
        Ok(entries)
    }
}

fn shell_item_name(item: &IShellItem, kind: SIGDN) -> Option<String> {
    // SAFETY: The retained Shell item and documented SIGDN are valid for this synchronous call; success returns a CoTaskMem-owned UTF-16 string.
    let raw = unsafe { item.GetDisplayName(kind) }.ok()?;
    // SAFETY: GetDisplayName returned a non-null, NUL-terminated UTF-16 allocation, which remains alive until CoTaskMemFree below.
    let text = unsafe { raw.to_string() }.ok();
    // SAFETY: This pointer is the exact allocation returned by GetDisplayName and is freed once after its contents have been copied.
    unsafe { CoTaskMemFree(Some(raw.0 as *const core::ffi::c_void)) };
    text
}

/// Pick the Start menu entry `name` means: an exact name first, then a single
/// entry that starts with it, then a single entry that contains it. Several
/// matches are refused with the candidates named, so the agent asks rather
/// than guesses.
fn resolve_start_menu_app<'a>(
    entries: &'a [StartMenuApp],
    name: &str,
) -> Result<&'a StartMenuApp, ComputerUseError> {
    let wanted = name.trim().to_lowercase();
    let lower = |entry: &StartMenuApp| entry.display_name.to_lowercase();
    if let Some(entry) = entries.iter().find(|entry| lower(entry) == wanted) {
        return Ok(entry);
    }
    for matches in [
        entries
            .iter()
            .filter(|entry| lower(entry).starts_with(&wanted))
            .collect::<Vec<_>>(),
        entries
            .iter()
            .filter(|entry| lower(entry).contains(&wanted))
            .collect::<Vec<_>>(),
    ] {
        match matches.as_slice() {
            [] => continue,
            [entry] => return Ok(entry),
            _ => {
                let names = matches
                    .iter()
                    .take(6)
                    .map(|entry| entry.display_name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                return Err(ComputerUseError::new(
                    ComputerUseErrorCode::TargetNotFound,
                    format!("More than one app matches \"{name}\": {names}. Use the exact name."),
                    false,
                ));
            }
        }
    }
    Err(ComputerUseError::new(
        ComputerUseErrorCode::TargetNotFound,
        format!("No app called \"{name}\" is in the Start menu."),
        false,
    ))
}

/// Apps an agent is never asked to open, by the name a person would use. Lot
/// G — G3 (SEC-05): the same table as the tiers; a running copy's executable
/// is checked by `launch_app` against it too.
fn is_blocked_launch_name(name: &str) -> bool {
    !crate::app_policy::may_open_by_name(name)
}

fn blocked_launch(name: &str) -> ComputerUseError {
    crate::app_policy::refused_launch(name)
}

#[path = "windows_gestures.rs"]
mod windows_gestures;
use windows_gestures::*;

fn send_inputs(inputs: &[INPUT]) -> Result<(), ComputerUseError> {
    if inputs.is_empty() {
        return Ok(());
    }
    let monitor = crate::windows_input_monitor::ensure()?;
    let mut ledger = INPUT_OWNERSHIP
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| input_failed("Input ownership is unavailable."))?;
    let mut tagged = inputs.to_vec();
    for input in &mut tagged {
        if input.r#type == INPUT_KEYBOARD {
            input.Anonymous.ki.dwExtraInfo = monitor.tag();
        }
        if input.r#type == INPUT_MOUSE {
            input.Anonymous.mi.dwExtraInfo = monitor.tag();
        }
    }
    monitor.begin_batch();
    let human = monitor.reconciled_view();
    if !crate::windows_input_monitor::input_authority_active()
        && inputs
            .iter()
            .any(|input| !matches!(input_transition(input), Ok(InputTransition::Up(_))))
    {
        return Err(ComputerUseError::new(
            ComputerUseErrorCode::Interrupted,
            "Native input generation was fenced before injection.",
            false,
        ));
    }
    if human.any_human_held()
        && inputs
            .iter()
            .any(|input| !matches!(input_transition(input), Ok(InputTransition::Up(_))))
    {
        return Err(ComputerUseError::new(
            if human.uncertain() {
                ComputerUseErrorCode::Unavailable
            } else {
                ComputerUseErrorCode::Interrupted
            },
            if human.uncertain() {
                "Human input state cannot be verified on the current input desktop."
            } else {
                "The person's held gesture has priority over agent input."
            },
            false,
        ));
    }
    send_inputs_with(
        &mut ledger,
        &tagged,
        |code| human.human_held(code),
        |event| monitor.was_filtered(event),
        // SAFETY: Every event has an initialized matching INPUT union member; the slice lives for SendInput and cbSize is the exact INPUT ABI size.
        |events| unsafe {
            SendInput(
                events,
                i32::try_from(std::mem::size_of::<INPUT>()).unwrap_or(0),
            )
        },
    )
}

static INPUT_OWNERSHIP: OnceLock<Mutex<InputOwnership>> = OnceLock::new();

fn send_inputs_with(
    ledger: &mut InputOwnership,
    inputs: &[INPUT],
    human_held: impl Fn(InputCode) -> bool,
    filtered: impl Fn(InputTransition) -> bool,
    send: impl FnOnce(&[INPUT]) -> u32,
) -> Result<(), ComputerUseError> {
    let transitions = inputs
        .iter()
        .map(input_transition)
        .collect::<Result<Vec<_>, _>>()?;
    ledger.validate(&transitions, human_held)?;
    if inputs.is_empty() {
        return Ok(());
    }
    let accepted = send(inputs) as usize;
    ledger.record_accepted(&transitions, accepted.min(inputs.len()), &filtered);
    if accepted != inputs.len() || transitions.iter().copied().any(filtered) {
        return Err(input_failed(format!("Windows accepted {accepted} of {} input events; {} owned inputs still require reconciliation.", inputs.len(), ledger.pending_count())));
    }
    Ok(())
}

fn input_transition(input: &INPUT) -> Result<InputTransition, ComputerUseError> {
    // SAFETY: Each union read follows its INPUT type discriminant; constructors initialize that matching union member.
    unsafe {
        if input.r#type == INPUT_KEYBOARD {
            let key = input.Anonymous.ki;
            let code = if key.dwFlags.contains(KEYEVENTF_UNICODE) {
                InputCode::Unicode(key.wScan)
            } else if key.dwFlags.contains(KEYEVENTF_EXTENDEDKEY) {
                InputCode::ExtendedKey(key.wVk.0)
            } else {
                InputCode::Key(key.wVk.0)
            };
            return Ok(if key.dwFlags.contains(KEYEVENTF_KEYUP) {
                InputTransition::Up(code)
            } else {
                InputTransition::Down(code)
            });
        }
        if input.r#type == INPUT_MOUSE {
            let flags = input.Anonymous.mi.dwFlags;
            let transitions = [
                (
                    MOUSEEVENTF_LEFTDOWN,
                    InputTransition::Down(InputCode::Button(1)),
                ),
                (
                    MOUSEEVENTF_LEFTUP,
                    InputTransition::Up(InputCode::Button(1)),
                ),
                (
                    MOUSEEVENTF_RIGHTDOWN,
                    InputTransition::Down(InputCode::Button(2)),
                ),
                (
                    MOUSEEVENTF_RIGHTUP,
                    InputTransition::Up(InputCode::Button(2)),
                ),
                (
                    MOUSEEVENTF_MIDDLEDOWN,
                    InputTransition::Down(InputCode::Button(3)),
                ),
                (
                    MOUSEEVENTF_MIDDLEUP,
                    InputTransition::Up(InputCode::Button(3)),
                ),
            ];
            let matches: Vec<_> = transitions
                .into_iter()
                .filter(|(flag, _)| flags.contains(*flag))
                .collect();
            return match matches.as_slice() {
                [] => Ok(InputTransition::None),
                [(_, event)] => Ok(*event),
                _ => Err(invalid_input("Ambiguous mouse transition.")),
            };
        }
    }
    Err(invalid_input("Unsupported native input event."))
}

fn release_event(code: InputCode) -> INPUT {
    match code {
        InputCode::Key(code) => keyboard_input(VIRTUAL_KEY(code), 0, KEYEVENTF_KEYUP),
        InputCode::ExtendedKey(code) => keyboard_input(
            VIRTUAL_KEY(code),
            0,
            KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP,
        ),
        InputCode::Unicode(unit) => {
            keyboard_input(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)
        }
        InputCode::Button(button) => mouse_button_input(
            match button {
                1 => MouseButton::Left,
                2 => MouseButton::Right,
                _ => MouseButton::Middle,
            },
            false,
        ),
    }
}

fn release_input_events() -> Vec<INPUT> {
    let Ok(ledger) = INPUT_OWNERSHIP.get_or_init(Default::default).lock() else {
        return vec![];
    };
    let monitor = crate::windows_input_monitor::existing();
    let human = monitor.as_ref().map(|monitor| monitor.reconciled_view());
    ledger
        .cleanup_plan(|code| {
            human
                .as_ref()
                .is_none_or(|monitor| monitor.human_held(code))
        })
        .into_iter()
        .map(release_event)
        .collect()
}

pub(crate) fn release_owned_inputs() -> Result<(), ComputerUseError> {
    send_inputs(&release_input_events())?;
    let ledger = INPUT_OWNERSHIP
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| input_failed("Input ownership is unavailable."))?;
    if ledger.pending_count() != 0 {
        return Err(input_failed("Agent-owned input remains quarantined while the person's gesture is held or cleanup is unconfirmed."));
    }
    Ok(())
}

// The independent lane must never wait for a worker holding the ledger inside
// SendInput. Its receipt stays unknown until a later reconciliation succeeds.
fn try_release_owned_inputs_independent() -> OwnedInputCleanup {
    let Some(monitor) = crate::windows_input_monitor::existing() else {
        return INPUT_OWNERSHIP
            .get()
            .map_or(OwnedInputCleanup::Complete, |ledger| {
                ledger
                    .try_lock()
                    .map_or(OwnedInputCleanup::Unavailable, |ledger| {
                        if ledger.pending_count() == 0 {
                            OwnedInputCleanup::Complete
                        } else {
                            OwnedInputCleanup::Unavailable
                        }
                    })
            });
    };
    let human = monitor.reconciled_view();
    try_cleanup_owned_with(
        INPUT_OWNERSHIP.get_or_init(Default::default),
        |code| human.human_held(code),
        |event| monitor.was_filtered(event),
        |events| {
            let mut tagged = events.to_vec();
            for input in &mut tagged {
                if input.r#type == INPUT_KEYBOARD {
                    input.Anonymous.ki.dwExtraInfo = monitor.tag();
                }
                if input.r#type == INPUT_MOUSE {
                    input.Anonymous.mi.dwExtraInfo = monitor.tag();
                }
            }
            monitor.begin_batch();
            // SAFETY: The tagged vector holds initialized INPUT values throughout SendInput; cbSize matches the INPUT ABI and Windows copies the events synchronously.
            unsafe {
                SendInput(
                    &tagged,
                    i32::try_from(std::mem::size_of::<INPUT>()).unwrap_or(0),
                )
            }
        },
    )
}
fn try_cleanup_owned_with(
    ledger: &Mutex<InputOwnership>,
    human_held: impl Fn(InputCode) -> bool,
    filtered: impl Fn(InputTransition) -> bool,
    send: impl FnOnce(&[INPUT]) -> u32,
) -> OwnedInputCleanup {
    let mut ledger = match ledger.try_lock() {
        Ok(ledger) => ledger,
        Err(std::sync::TryLockError::WouldBlock) => return OwnedInputCleanup::Pending,
        Err(_) => return OwnedInputCleanup::Unavailable,
    };
    if ledger.pending_count() == 0 {
        return OwnedInputCleanup::Complete;
    }
    let events: Vec<_> = ledger
        .cleanup_plan(&human_held)
        .into_iter()
        .map(release_event)
        .collect();
    if events.is_empty() {
        return OwnedInputCleanup::Pending;
    }
    if send_inputs_with(&mut ledger, &events, human_held, filtered, send).is_ok()
        && ledger.pending_count() == 0
    {
        OwnedInputCleanup::Complete
    } else {
        OwnedInputCleanup::Pending
    }
}

/// The path binding only (CU-W05): not a check of the executable's content.
fn digest_path(path: &std::path::Path) -> String {
    crate::application_identity::windows_path_digest(path)
}

fn sanitize_text(value: &str, max_chars: usize) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

fn stale_element(index: u32) -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::ObservationStale,
        format!("Accessibility element index {index} is stale."),
        true,
    )
}

fn target_changed() -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::TargetChanged,
        "The approved Windows application target changed.",
        true,
    )
}

fn invalid_input(message: impl Into<String>) -> ComputerUseError {
    ComputerUseError::new(ComputerUseErrorCode::RequestInvalid, message, false)
}

fn input_failed(message: impl Into<String>) -> ComputerUseError {
    ComputerUseError::new(ComputerUseErrorCode::InputFailed, message, false)
}

fn windows_error(context: &str, error: windows::core::Error) -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::InputFailed,
        format!("{context} failed: {error}"),
        false,
    )
}

fn current_time_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

#[cfg(test)]
#[path = "windows_tests.rs"]
mod tests;

fn ensure_non_password_element(element: &IUIAutomationElement) -> Result<(), ComputerUseError> {
    // SAFETY: The borrowed element is alive for this scalar property query; failure counts as a password.
    if unsafe { element.CurrentIsPassword() }.map_or(true, |value| value.as_bool()) {
        return Err(ComputerUseError::new(
            ComputerUseErrorCode::TargetDenied,
            "Computer Use refuses password input or an unverifiable password state.",
            false,
        ));
    }
    Ok(())
}

fn set_automation_element_value(
    element: &IUIAutomationElement,
    value: &str,
    check_control: impl FnOnce() -> Result<(), ComputerUseError>,
) -> Result<(), ComputerUseError> {
    ensure_non_password_element(element)?;
    let pattern: IUIAutomationValuePattern =
            // SAFETY: The borrowed element is queried for the typed Value pattern using its matching UIA pattern identifier.
        unsafe { element.GetCurrentPatternAs(UIA_ValuePatternId) }
            .map_err(|error| windows_error("UI Automation value pattern", error))?;
    check_control()?;
    // SAFETY: The owned Value interface and temporary BSTR both live through the synchronous SetValue call.
    unsafe { pattern.SetValue(&BSTR::from(value)) }
        .map_err(|error| windows_error("UI Automation set value", error))
}

/// CU5-26n: keyboard focus counts as inside the approved window when the
/// focused control belongs to the window's process, or, for a control drawn by
/// a child process (a web view), when its nearest native window has the
/// approved window as its root. The second question is asked only when needed.
pub(crate) fn keyboard_focus_is_inside_window(
    owned_by_window: bool,
    root_is_window: impl FnOnce() -> Option<bool>,
) -> bool {
    owned_by_window || root_is_window() == Some(true)
}

/// The top-level window that holds a UI Automation element: the root of the
/// nearest native window found walking up from it (web page elements have no
/// window of their own; their host control does).
fn focused_root_window(automation: &IUIAutomation, focused: &IUIAutomationElement) -> Option<HWND> {
    use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GA_ROOT};
    // SAFETY: The retained UI Automation interface is alive for this call, which returns an owned walker.
    let walker = unsafe { automation.RawViewWalker() }.ok()?;
    let mut element = focused.clone();
    for _ in 0..64 {
        // SAFETY: The owned element is alive for this scalar property query; failure ends the walk.
        let handle = unsafe { element.CurrentNativeWindowHandle() }.ok()?;
        if !handle.is_invalid() {
            // SAFETY: GetAncestor accepts a possibly stale HWND identifier and retains no pointers.
            let root = unsafe { GetAncestor(handle, GA_ROOT) };
            return (!root.is_invalid()).then_some(root);
        }
        // SAFETY: The walker and element are alive; the call returns an owned parent or fails at the root.
        element = unsafe { walker.GetParentElement(&element) }.ok()?;
    }
    None
}

fn ensure_pointer_target(hwnd: HWND, point: (i32, i32)) -> Result<(), ComputerUseError> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, WindowFromPoint, GA_ROOT};
    // SAFETY: WindowFromPoint takes a by-value POINT and returns an opaque HWND.
    let hit = unsafe {
        WindowFromPoint(POINT {
            x: point.0,
            y: point.1,
        })
    };
    // SAFETY: GetAncestor accepts a possibly stale HWND identifier and retains no pointers.
    if hit.is_invalid() || unsafe { GetAncestor(hit, GA_ROOT) } != hwnd {
        return Err(target_changed());
    }
    Ok(())
}
