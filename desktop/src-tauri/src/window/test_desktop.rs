//! Test support: real windows on a desktop no one can see.
//!
//! The dialog and focus tests (Q69, Q81) need REAL windows — a real owner,
//! real activation, the real Windows file dialog — and must never put
//! anything in front of the person using the machine that runs them. A
//! private desktop does exactly that: it lives in the same window station and
//! shares the monitors and their geometry, but it is never the one on screen
//! and never receives input. A thread joins it with `SetThreadDesktop` before
//! it creates its first window, and every window it then creates lives there.

use std::ffi::c_void;
use std::thread::JoinHandle;

use windows_sys::Win32::Foundation::{HWND, LPARAM, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetClassNameW, GetWindowRect,
    GetWindowTextW, PeekMessageW, RegisterClassW, TranslateMessage, MSG, PM_REMOVE, WNDCLASSW,
};

use super::placement::ScreenRect;

const GENERIC_ALL: u32 = 0x1000_0000;
/// `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2`: the awareness the shell's
/// process runs with, so a test measures in the same physical pixels.
const PER_MONITOR_AWARE_V2: isize = -4;

#[link(name = "user32")]
extern "system" {
    fn CreateDesktopW(
        name: *const u16,
        device: *const u16,
        mode: *const c_void,
        flags: u32,
        access: u32,
        attributes: *const c_void,
    ) -> *mut c_void;
    fn CloseDesktop(desktop: *mut c_void) -> i32;
    fn SetThreadDesktop(desktop: *mut c_void) -> i32;
    fn EnumDesktopWindows(
        desktop: *mut c_void,
        callback: Option<unsafe extern "system" fn(HWND, LPARAM) -> i32>,
        data: LPARAM,
    ) -> i32;
    fn SetThreadDpiAwarenessContext(context: isize) -> isize;
}

#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(name: *const u16) -> *mut c_void;
}

pub fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// A desktop of its own for one test.
pub struct PrivateDesktop {
    handle: usize,
}

impl PrivateDesktop {
    pub fn create(label: &str) -> Self {
        let name = wide(&format!(
            "codevalanche-test-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        // SAFETY: a plain call with a NUL-terminated name and no attributes.
        let handle = unsafe {
            CreateDesktopW(
                name.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                GENERIC_ALL,
                std::ptr::null(),
            )
        };
        assert!(
            !handle.is_null(),
            "could not create a private desktop for the window test (error {})",
            std::io::Error::last_os_error()
        );
        Self {
            handle: handle as usize,
        }
    }

    /// Run `body` on a new thread that lives on this desktop, per-monitor DPI
    /// aware like the shell.
    pub fn spawn<T: Send + 'static>(&self, body: impl FnOnce() -> T + Send + 'static) -> JoinHandle<T> {
        let desktop = self.handle;
        std::thread::spawn(move || {
            // SAFETY: a fresh thread with no window and no hook yet, which is
            // the one state `SetThreadDesktop` accepts.
            let joined = unsafe { SetThreadDesktop(desktop as *mut c_void) };
            assert_ne!(joined, 0, "the test thread could not join its private desktop");
            // SAFETY: plain call; a failure only leaves the default awareness.
            unsafe {
                SetThreadDpiAwarenessContext(PER_MONITOR_AWARE_V2);
            }
            body()
        })
    }

    /// The desktop's handle as a value another test thread can carry; it stays
    /// valid until this `PrivateDesktop` drops, after the threads are joined.
    pub fn handle_value(&self) -> usize {
        self.handle
    }
}

/// Every top-level window on the desktop `handle_value` names, as handle values.
pub fn windows_on(desktop: usize) -> Vec<isize> {
    unsafe extern "system" fn collect(window: HWND, data: LPARAM) -> i32 {
        // SAFETY: `data` is the `Vec` below, alive for the whole call.
        let found = unsafe { &mut *(data as *mut Vec<isize>) };
        found.push(window as isize);
        1
    }
    let mut found: Vec<isize> = Vec::new();
    // SAFETY: the callback only pushes into `found`, which outlives it.
    unsafe {
        EnumDesktopWindows(
            desktop as *mut c_void,
            Some(collect),
            &mut found as *mut Vec<isize> as LPARAM,
        );
    }
    found
}

impl Drop for PrivateDesktop {
    fn drop(&mut self) {
        // Fails while a thread still sits on it; the process exit closes it
        // then. Nothing to report either way.
        // SAFETY: The desktop handle came from CreateDesktopW and is closed once by its sole owner.
        unsafe {
            CloseDesktop(self.handle as *mut c_void);
        }
    }
}

/// A window class whose procedure is `DefWindowProcW`: plain windows that
/// activate, take focus and move exactly as Windows does by default.
pub fn plain_class(name: &str) -> Vec<u16> {
    let class_name = wide(name);
    let class = WNDCLASSW {
        style: 0,
        lpfnWndProc: Some(DefWindowProcW),
        cbClsExtra: 0,
        cbWndExtra: 0,
        // SAFETY: the module handle of this test binary.
        hInstance: unsafe { GetModuleHandleW(std::ptr::null()) },
        hIcon: std::ptr::null_mut(),
        hCursor: std::ptr::null_mut(),
        hbrBackground: std::ptr::null_mut(),
        lpszMenuName: std::ptr::null(),
        lpszClassName: class_name.as_ptr(),
    };
    // SAFETY: a fully initialized class; "already registered" is fine.
    unsafe {
        RegisterClassW(&class);
    }
    class_name
}

pub fn create_window(class: &[u16], title: &str, style: u32, rect: ScreenRect, owner_or_parent: HWND) -> HWND {
    let title = wide(title);
    // SAFETY: NUL-terminated strings that outlive the call.
    let window = unsafe {
        CreateWindowExW(
            0,
            class.as_ptr(),
            title.as_ptr(),
            style,
            rect.left,
            rect.top,
            rect.width(),
            rect.height(),
            owner_or_parent,
            std::ptr::null_mut(),
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        )
    };
    assert!(!window.is_null(), "CreateWindowExW failed: {}", std::io::Error::last_os_error());
    window
}

pub fn window_rect(window: HWND) -> ScreenRect {
    let mut rect: RECT = RECT::default();
    // SAFETY: an out-pointer to a local.
    unsafe {
        GetWindowRect(window, &mut rect);
    }
    ScreenRect::new(rect.left, rect.top, rect.right, rect.bottom)
}

/// The work area of the monitor `window` is on.
pub fn work_area_of(window: HWND) -> ScreenRect {
    let mut info: MONITORINFO = MONITORINFO::default();
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    // SAFETY: plain calls with an initialized out-structure.
    unsafe {
        GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &mut info);
    }
    ScreenRect::new(info.rcWork.left, info.rcWork.top, info.rcWork.right, info.rcWork.bottom)
}

/// Deliver everything queued for this thread, the way a message loop would
/// between two user actions.
///
/// Bounded by a deadline: under the full concurrent suite the queue can be
/// refilled as fast as it drains (11 Oct 2026: the D1 centring test spun one
/// core for 49 minutes in 5 of ~29 concurrent runs, never alone), and a helper
/// that never returns hides the assertion that would say why.
pub fn pump() {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let mut message: MSG = MSG::default();
    // SAFETY: the standard loop over this thread's own queue.
    unsafe {
        while PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
            TranslateMessage(&message);
            DispatchMessageW(&message);
            if std::time::Instant::now() >= deadline {
                break;
            }
        }
    }
}

pub fn class_name(window: HWND) -> String {
    let mut buffer = [0u16; 128];
    // SAFETY: the buffer and its length.
    let length = unsafe { GetClassNameW(window, buffer.as_mut_ptr(), buffer.len() as i32) };
    String::from_utf16_lossy(&buffer[..length.max(0) as usize])
}

pub fn window_text(window: HWND) -> String {
    let mut buffer = [0u16; 256];
    // SAFETY: the buffer and its length.
    let length = unsafe { GetWindowTextW(window, buffer.as_mut_ptr(), buffer.len() as i32) };
    String::from_utf16_lossy(&buffer[..length.max(0) as usize])
}
