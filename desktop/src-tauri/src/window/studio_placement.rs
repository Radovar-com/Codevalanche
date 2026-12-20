//! The Studio window's placement, measured and applied through Win32 (Q65,
//! installed 0.2.7820, 25 Sep 2026).
//!
//! ## What the person saw
//!
//! The window was maximized; after "Restart to update" it came back at a
//! default size and position, not maximized. Nothing remembered it: the
//! window was built with a fixed 1440x960 and no position, and no code saved
//! where it was.
//!
//! ## What happens now
//!
//! * **Saved on every placement change** — the end of a drag or resize, a
//!   maximize, a restore, a snap, a minimize — by a subclass on the Studio
//!   window ([`remember`]), plus once more when the application exits
//!   ([`save_now`]; the update restart ends through the application exit, not
//!   through the window closing). Only a change is written, so a session in
//!   which the window never moves writes nothing.
//! * **Restored before the window is first shown** ([`restore`]): the saved
//!   bounds are applied while the window is still hidden, placed with
//!   [`plan_restore`] (on its own monitor if that monitor is still connected,
//!   otherwise centred on the primary; never off screen). A window saved
//!   maximized is revealed maximized ([`reveal`]) in the same step that shows
//!   it, so there is no frame of the smaller window first.
//!
//! Coordinates are physical screen pixels throughout; the process is per-
//! monitor DPI aware before any window exists (tao does that at start-up).
//!
//! ## Why the reveal is done here and not with tao's `set_maximized`
//!
//! tao applies MAXIMIZED with `ShowWindow(SW_MAXIMIZE)`, which SHOWS the
//! window, and then hides it again if it is not meant to be visible yet — a
//! blank maximized rectangle before the first document has painted, exactly
//! what `visible_before_first_paint: false` exists to forbid. So the saved
//! state is revealed by one `ShowWindow(SW_SHOWMAXIMIZED)` at first paint, and
//! the caller then lets tao show the window as it always has, which brings
//! tao's own visible flag in line (its maximized flag already follows
//! `WM_SIZE`). The order matters: a tao that believed the window hidden would
//! hide it again at its next style change.

use std::cell::{Cell, RefCell};

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, MonitorFromPoint, MonitorFromRect, HDC, HMONITOR,
    MONITORINFO, MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY,
};
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetWindowPlacement, GetWindowRect, IsIconic, IsWindowVisible, IsZoomed, SetWindowPos,
    ShowWindow, MONITORINFOF_PRIMARY, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SW_SHOWMAXIMIZED,
    WINDOWPLACEMENT, WM_ENTERSIZEMOVE, WM_EXITSIZEMOVE, WM_MOVE, WM_NCDESTROY, WM_SIZE,
    WPF_RESTORETOMAXIMIZED,
};

use super::placement::{
    plan_restore, Monitor, RestorePlan, SavedMonitor, SavedPlacement, ScreenRect,
    WindowStateStore, PLACEMENT_VERSION,
};

/// Distinguishes this subclass from the others on the Studio window.
const PLACEMENT_SUBCLASS_ID: usize = 0x0D16_5A7E;

fn screen_rect(rect: &RECT) -> ScreenRect {
    ScreenRect::new(rect.left, rect.top, rect.right, rect.bottom)
}

fn monitor_info(handle: HMONITOR) -> Option<Monitor> {
    if handle.is_null() {
        return None;
    }
    let mut info: MONITORINFO = MONITORINFO::default();
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    // SAFETY: an initialized out-structure for a monitor handle Windows gave us.
    if unsafe { GetMonitorInfoW(handle, &mut info) } == 0 {
        return None;
    }
    Some(Monitor {
        bounds: screen_rect(&info.rcMonitor),
        work: screen_rect(&info.rcWork),
        primary: info.dwFlags & MONITORINFOF_PRIMARY != 0,
    })
}

/// Every monitor connected now.
pub fn monitors() -> Vec<Monitor> {
    unsafe extern "system" fn collect(handle: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> i32 {
        // SAFETY: `data` is the `Vec` below, alive for the whole enumeration.
        let found = unsafe { &mut *(data as *mut Vec<Monitor>) };
        if let Some(monitor) = monitor_info(handle) {
            found.push(monitor);
        }
        1
    }
    let mut found: Vec<Monitor> = Vec::new();
    // SAFETY: the callback only pushes into `found`, which outlives the call.
    unsafe {
        EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(collect),
            &mut found as *mut Vec<Monitor> as LPARAM,
        );
    }
    found
}

/// `WINDOWPLACEMENT` keeps a window's restored bounds in WORKSPACE
/// coordinates — screen coordinates shifted by the primary monitor's work
/// area — so a taskbar docked at the top or left would otherwise move the
/// window by the taskbar's size at every launch.
fn workspace_to_screen(rect: ScreenRect) -> ScreenRect {
    // SAFETY: plain call; the primary monitor always exists while a window does.
    let primary = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) };
    match monitor_info(primary) {
        Some(monitor) => rect.moved_to(
            rect.left + monitor.work.left - monitor.bounds.left,
            rect.top + monitor.work.top - monitor.bounds.top,
        ),
        None => rect,
    }
}

fn monitor_of(rect: ScreenRect) -> Option<SavedMonitor> {
    let raw = RECT {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
    };
    // SAFETY: plain call with a local rectangle.
    let handle = unsafe { MonitorFromRect(&raw, MONITOR_DEFAULTTONEAREST) };
    monitor_info(handle).map(|monitor| SavedMonitor {
        bounds: monitor.bounds,
        work: monitor.work,
    })
}

/// Where `window` is now, as it would be saved.
///
/// Maximized, or minimized from maximized: the restored bounds Windows keeps
/// for it. Otherwise the bounds it has on screen — which, for a window snapped
/// to half the screen, is the snapped half, where the person will expect it.
///
/// # Safety
/// `window` must name a window (a destroyed one reads as `None`).
pub unsafe fn read(window: HWND) -> Option<SavedPlacement> {
    let mut placement: WINDOWPLACEMENT = WINDOWPLACEMENT::default();
    placement.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
    // SAFETY: The caller supplies the window handle; placement is writable and its length
    // matches WINDOWPLACEMENT.
    if unsafe { GetWindowPlacement(window, &mut placement) } == 0 {
        return None;
    }
    // SAFETY: Queries the caller-provided window by value; an invalid handle returns false.
    let minimized = unsafe { IsIconic(window) } != 0;
    // SAFETY: Queries the caller-provided window by value without transferring ownership.
    let zoomed = unsafe { IsZoomed(window) } != 0;
    let maximized = zoomed || (minimized && placement.flags & WPF_RESTORETOMAXIMIZED != 0);
    let normal = if minimized || zoomed {
        workspace_to_screen(screen_rect(&placement.rcNormalPosition))
    } else {
        let mut rect: RECT = RECT::default();
        // SAFETY: rect is a writable local RECT and the caller-provided window is
        // queried without retaining pointers.
        if unsafe { GetWindowRect(window, &mut rect) } == 0 {
            return None;
        }
        screen_rect(&rect)
    };
    if normal.is_empty() {
        return None;
    }
    Some(SavedPlacement {
        version: PLACEMENT_VERSION,
        maximized,
        monitor: monitor_of(normal),
        normal,
    })
}

/// Put the hidden `window` at `rect`.
///
/// Two moves on purpose: on a monitor with another scale the first move tells
/// the window its new DPI and it resizes itself for that monitor; the second
/// then sets exactly the saved size on the monitor it is now on.
///
/// # Safety
/// `window` must be a window of the calling thread.
pub unsafe fn apply_normal(window: HWND, rect: ScreenRect) {
    // SAFETY: The caller requires a window of this thread; both synchronous moves use only value arguments.
    unsafe {
        SetWindowPos(
            window,
            std::ptr::null_mut(),
            rect.left,
            rect.top,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
        SetWindowPos(
            window,
            std::ptr::null_mut(),
            rect.left,
            rect.top,
            rect.width(),
            rect.height(),
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
}

/// Show `window` maximized in one step, over the restored bounds it already
/// has. The caller shows it through its toolkit afterwards (see the module
/// notes).
///
/// # Safety
/// `window` must be a window of the calling thread.
pub unsafe fn reveal(window: HWND) {
    // SAFETY: The caller guarantees a window owned by this thread; ShowWindow retains no Rust references.
    unsafe {
        ShowWindow(window, SW_SHOWMAXIMIZED);
    }
}

/// Load the saved placement and apply its bounds to the still-hidden
/// `window`. Returns the plan (so the first reveal can maximize) and what the
/// placement will read as once it is revealed (so the first save after launch
/// writes nothing when nothing changed). `None`: nothing usable was saved and
/// the window keeps today's default.
///
/// # Safety
/// `window` must be a hidden window of the calling thread.
pub unsafe fn restore(window: HWND, store: &WindowStateStore) -> Option<(RestorePlan, SavedPlacement)> {
    let saved = store.load()?;
    let plan = plan_restore(&saved, &monitors())?;
    // SAFETY: The caller guarantees a hidden window of this thread; plan_restore supplies validated bounds.
    unsafe {
        apply_normal(window, plan.normal);
    }
    let expected = SavedPlacement {
        version: PLACEMENT_VERSION,
        maximized: plan.maximized,
        normal: plan.normal,
        monitor: monitor_of(plan.normal),
    };
    Some((plan, expected))
}

/// Save where `window` is now, if it is on screen. For the application exit.
///
/// # Safety
/// `window` must name a window (a destroyed one saves nothing).
pub unsafe fn save_now(window: HWND, store: &WindowStateStore) -> bool {
    // SAFETY: Queries the caller-provided handle by value; a destroyed window is reported invisible.
    if unsafe { IsWindowVisible(window) } == 0 {
        return false;
    }
    // SAFETY: The handle has the same window-query contract required by this function; read
    // retains no borrowed storage.
    match unsafe { read(window) } {
        Some(placement) => store.save(&placement).is_ok(),
        None => false,
    }
}

struct Keeper {
    store: WindowStateStore,
    last: RefCell<Option<SavedPlacement>>,
    sizing: Cell<bool>,
}

impl Keeper {
    fn save_if_changed(&self, window: HWND) {
        // Hidden: still being set up at launch, or already going away.
        // SAFETY: This method runs in the window's subclass on its owning UI thread; the
        // visibility query retains no pointers.
        if unsafe { IsWindowVisible(window) } == 0 {
            return;
        }
        // SAFETY: The subclass supplies its own window handle on the UI thread; read
        // uses local output buffers.
        let Some(now) = (unsafe { read(window) }) else {
            return;
        };
        if self.last.borrow().as_ref() == Some(&now) {
            return;
        }
        match self.store.save(&now) {
            Ok(()) => {
                *self.last.borrow_mut() = Some(now);
            }
            Err(error) => crate::logging::warn(
                "window placement not saved",
                Some(serde_json::json!({ "error": error.to_string() })),
            ),
        }
    }
}

/// Save `window`'s placement whenever it changes, until it is destroyed.
/// `expected` is what [`restore`] just applied, so an unchanged launch writes
/// nothing. Returns whether the subclass was installed.
///
/// # Safety
/// `window` must be a live window of the calling thread.
pub unsafe fn remember(window: HWND, store: WindowStateStore, expected: Option<SavedPlacement>) -> bool {
    let keeper = Box::into_raw(Box::new(Keeper {
        store,
        last: RefCell::new(expected),
        sizing: Cell::new(false),
    }));
    // SAFETY: the window belongs to this thread; the box is reclaimed in
    // WM_NCDESTROY, or right here when installing failed.
    let installed =
        unsafe { SetWindowSubclass(window, Some(keep_placement), PLACEMENT_SUBCLASS_ID, keeper as usize) } != 0;
    if !installed {
        // SAFETY: SetWindowSubclass failed, so no callback owns this Box; reclaim the
        // original allocation exactly once.
        drop(unsafe { Box::from_raw(keeper) });
    }
    installed
}

unsafe extern "system" fn keep_placement(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    let keeper = data as *const Keeper;
    if message == WM_NCDESTROY {
        // SAFETY: removed before its state is freed; the last message.
        unsafe {
            RemoveWindowSubclass(window, Some(keep_placement), id);
            drop(Box::from_raw(keeper as *mut Keeper));
            return DefSubclassProc(window, message, wparam, lparam);
        }
    }
    // SAFETY: the `Keeper` installed with this subclass, alive until WM_NCDESTROY.
    let keeper = unsafe { &*keeper };
    // Let the window apply the change first, then read the result.
    // SAFETY: the chain handles the message as it always did.
    let result = unsafe { DefSubclassProc(window, message, wparam, lparam) };
    match message {
        WM_ENTERSIZEMOVE => keeper.sizing.set(true),
        WM_EXITSIZEMOVE => {
            keeper.sizing.set(false);
            keeper.save_if_changed(window);
        }
        // A drag or a live resize sends these continuously; the end of it
        // (WM_EXITSIZEMOVE) saves once. Outside one they are discrete —
        // maximize, restore, snap, minimize — and each is saved.
        WM_SIZE | WM_MOVE if !keeper.sizing.get() => keeper.save_if_changed(window),
        _ => {}
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::window::test_desktop::{create_window, plain_class, pump, window_rect, PrivateDesktop};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DestroyWindow, SendMessageW, SW_MAXIMIZE, SW_MINIMIZE, SW_SHOW, WS_OVERLAPPEDWINDOW,
        WS_VISIBLE,
    };

    /// The primary monitor's work area on the machine running the test, and a
    /// rectangle well inside it that is neither its corner nor its centre.
    fn primary_area() -> (ScreenRect, ScreenRect) {
        let work = monitors()
            .into_iter()
            .find(|monitor| monitor.primary)
            .expect("a primary monitor")
            .work;
        let inside = ScreenRect::new(
            work.left + work.width() / 10,
            work.top + work.height() / 12,
            work.left + work.width() * 7 / 10,
            work.top + work.height() * 8 / 12,
        );
        (work, inside)
    }

    fn studio_like(class: &[u16], rect: ScreenRect, visible: bool) -> HWND {
        let style = if visible {
            WS_OVERLAPPEDWINDOW | WS_VISIBLE
        } else {
            WS_OVERLAPPEDWINDOW
        };
        let window = create_window(class, "Codevalanche", style, rect, std::ptr::null_mut());
        pump();
        window
    }

    #[test]
    fn the_placement_is_read_as_the_person_left_it() {
        let desktop = PrivateDesktop::create("placement-read");
        let (normal, maximized, minimized, expected) = desktop
            .spawn(|| {
                let class = plain_class("CodevalancheD1PlacementRead");
                let (_, inside) = primary_area();
                let window = studio_like(&class, inside, true);
                // SAFETY: The test created this live window on the current
                // private-desktop thread; read retains no pointers.
                let normal = unsafe { read(window) };
                // SAFETY: This live window belongs to the current test thread;
                // showing it retains no Rust references.
                unsafe {
                    ShowWindow(window, SW_MAXIMIZE);
                }
                pump();
                // SAFETY: The window remains live on the current test thread after maximizing.
                let maximized = unsafe { read(window) };
                // SAFETY: The test owns this live window on the calling thread
                // and minimizes it synchronously.
                unsafe {
                    ShowWindow(window, SW_MINIMIZE);
                }
                pump();
                // SAFETY: The minimized window remains live and belongs to this test thread.
                let minimized = unsafe { read(window) };
                // SAFETY: The test created this window on the current thread and
                // destroys it once, after its final use.
                unsafe {
                    DestroyWindow(window);
                }
                (normal, maximized, minimized, inside)
            })
            .join()
            .expect("the window thread");

        let normal = normal.expect("a normal window reads");
        assert!(!normal.maximized);
        assert_eq!(normal.normal, expected);
        assert_eq!(normal.version, PLACEMENT_VERSION);
        let monitor = normal.monitor.expect("the monitor it is on");
        assert!(monitor.bounds.overlap_area(&expected) > 0);

        let maximized = maximized.expect("a maximized window reads");
        assert!(maximized.maximized);
        assert_eq!(
            maximized.normal, expected,
            "maximized: the bounds 'Restore down' goes back to, in screen coordinates"
        );

        let minimized = minimized.expect("a minimized window reads");
        assert!(
            minimized.maximized,
            "minimized from maximized comes back maximized"
        );
        assert_eq!(minimized.normal, expected);
    }

    /// Q65 ACROSS TWO LAUNCHES, WITH A CONTROL.
    ///
    /// Launch one: the window is maximized, and the subclass saves it. The
    /// control is today's launch — no restore — and comes back NOT maximized,
    /// which is Q65. Launch two restores into a fresh hidden window and reveals
    /// it: maximized, over the bounds the first one had.
    #[test]
    fn a_window_saved_maximized_comes_back_maximized_over_its_restored_bounds() {
        let profile = tempfile::tempdir().expect("tempdir");
        let store = WindowStateStore::new(profile.path());
        let store_for_windows = store.clone();
        let desktop = PrivateDesktop::create("placement-launches");
        let (first_normal, control, second) = desktop
            .spawn(move || {
                let class = plain_class("CodevalancheD1PlacementLaunch");
                let (work, inside) = primary_area();
                let default = ScreenRect::new(work.left + 40, work.top + 30, work.left + 840, work.top + 630);

                // Launch one.
                let first = studio_like(&class, inside, true);
                // SAFETY: first is a live window created on this test thread;
                // the subclass owns its state until destruction.
                let remembered = unsafe { remember(first, store_for_windows.clone(), None) };
                assert!(remembered, "the subclass installs");
                // SAFETY: first is still a live window owned by this test thread.
                unsafe {
                    ShowWindow(first, SW_MAXIMIZE);
                }
                pump();
                // SAFETY: first is owned by this test thread and is not used after destruction.
                unsafe {
                    DestroyWindow(first);
                }
                pump();

                // Today's launch: nothing restores it.
                let control = studio_like(&class, default, false);
                // SAFETY: control was created on this thread and remains live during ShowWindow.
                unsafe {
                    ShowWindow(control, SW_SHOW);
                }
                pump();
                // SAFETY: control is still live on the current test thread and
                // read uses only local output buffers.
                let control_read = unsafe { read(control) };
                // SAFETY: The current thread owns control; this is its final handle use.
                unsafe {
                    DestroyWindow(control);
                }

                // Launch two.
                let second = studio_like(&class, default, false);
                // SAFETY: second is a still-hidden live window created on this test thread.
                let restored = unsafe { restore(second, &store_for_windows) };
                // As the first paint does: maximized in one step if that is
                // how it was left, otherwise shown as it is.
                if restored.is_some_and(|(plan, _)| plan.maximized) {
                    // SAFETY: second remains a live window belonging to this
                    // thread, with restored bounds already applied.
                    unsafe {
                        reveal(second);
                    }
                } else {
                    // SAFETY: second is a live window belonging to this
                    // thread and ShowWindow borrows no Rust memory.
                    unsafe {
                        ShowWindow(second, SW_SHOW);
                    }
                }
                pump();
                // SAFETY: second remains live on the current test thread for the placement query.
                let second_read = unsafe { read(second) };
                // SAFETY: This thread owns second and no later operation uses its handle.
                unsafe {
                    DestroyWindow(second);
                }
                (inside, control_read, second_read)
            })
            .join()
            .expect("the window thread");

        let saved = store.load().expect("launch one saved its placement");
        assert!(saved.maximized, "saved as maximized: {saved:?}");
        assert_eq!(saved.normal, first_normal);

        let control = control.expect("the control window reads");
        assert!(
            !control.maximized,
            "control: without the restore the window comes back not maximized (Q65)"
        );

        let second = second.expect("the restored window reads");
        assert!(second.maximized, "restored maximized: {second:?}");
        assert_eq!(
            second.normal, first_normal,
            "and 'Restore down' goes back to the bounds the first window had"
        );
    }

    /// A hidden window never saves; showing it saves where it is (Windows
    /// sends a window created hidden its first size and move when it is first
    /// shown); a drag saves once, at its end; a change outside a drag saves at
    /// once.
    #[test]
    fn a_drag_is_saved_once_at_its_end_and_a_hidden_window_never() {
        let profile = tempfile::tempdir().expect("tempdir");
        let store = WindowStateStore::new(profile.path());
        let store_for_windows = store.clone();
        let desktop = PrivateDesktop::create("placement-drag");
        let (hidden_move, after_show, during_drag, after_drag, after_move, targets) = desktop
            .spawn(move || {
                let class = plain_class("CodevalancheD1PlacementDrag");
                let (_, inside) = primary_area();
                let read_saved = || store_for_windows.load().map(|saved| saved.normal);
                let window = studio_like(&class, inside, false);
                // SAFETY: The live window was created on this private-desktop
                // thread; the subclass state lives until destruction.
                unsafe {
                    remember(window, store_for_windows.clone(), None);
                }
                let first = inside.moved_to(inside.left + 10, inside.top + 10);
                // SAFETY: The hidden window belongs to this thread; apply_normal
                // performs synchronous value-only moves.
                unsafe {
                    apply_normal(window, first);
                }
                pump();
                let hidden_move = read_saved();
                // SAFETY: The test owns the live window on this thread; showing
                // it retains no Rust references.
                unsafe {
                    ShowWindow(window, SW_SHOW);
                }
                pump();
                let after_show = read_saved();

                let dragged = inside.moved_to(inside.left + 30, inside.top + 20);
                let dropped = inside.moved_to(inside.left + 60, inside.top + 40);
                // SAFETY: The live test window belongs to this thread.
                // WM_ENTERSIZEMOVE has value-only parameters and the move is
                // synchronous.
                unsafe {
                    SendMessageW(window, WM_ENTERSIZEMOVE, 0, 0);
                    apply_normal(window, dragged);
                }
                pump();
                let during_drag = read_saved();
                // SAFETY: The live test window belongs to this thread; both the
                // move and WM_EXITSIZEMOVE are synchronous value-only
                // operations.
                unsafe {
                    apply_normal(window, dropped);
                    SendMessageW(window, WM_EXITSIZEMOVE, 0, 0);
                }
                pump();
                let after_drag = read_saved();

                let snapped = inside.moved_to(inside.left + 5, inside.top + 5);
                // SAFETY: The window remains live on this owning thread during the synchronous move.
                unsafe {
                    apply_normal(window, snapped);
                }
                pump();
                let after_move = read_saved();
                let on_screen = window_rect(window);
                // SAFETY: The window belongs to this thread and is destroyed after its final query.
                unsafe {
                    DestroyWindow(window);
                }
                (
                    hidden_move,
                    after_show,
                    during_drag,
                    after_drag,
                    after_move,
                    (first, dropped, snapped, on_screen),
                )
            })
            .join()
            .expect("the window thread");
        let (first, dropped, snapped, on_screen) = targets;

        assert_eq!(hidden_move, None, "a hidden window saves nothing");
        assert_eq!(after_show, Some(first), "showing it saves where it is");
        assert_eq!(
            during_drag,
            Some(first),
            "nothing is written while a drag is in progress"
        );
        assert_eq!(after_drag, Some(dropped), "the end of the drag saves where it ended");
        assert_eq!(after_move, Some(snapped), "a move outside a drag saves at once");
        assert_eq!(on_screen, snapped);
    }
}
