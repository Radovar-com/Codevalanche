//! A native dialog the shell opens for the Studio opens CENTRED on the Studio
//! window (Q69, installed 0.2.7820, 25 Sep 2026).
//!
//! ## What the person saw
//!
//! "Add photos & files" opened the Windows Open dialog in the top-left corner
//! of the screen (0,0, 960x540 on a 1920x1080 display, the Studio maximized)
//! although the Studio window owned it.
//!
//! ## Why (measured with the real dialog, see the tests)
//!
//! The Windows file dialog does not centre itself on its owner. The first time
//! a program opens it, it sits at the owner's CLIENT-area top-left corner,
//! half the monitor in size — and the client area of the maximized, frameless
//! Studio window starts at the screen's own corner. When it closes, Windows
//! records the owner's and the dialog's rectangles for that program
//! (`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\ComDlg32\CIDSizeMRU`;
//! for the installed `Codevalanche.exe`: owner -7,-7..1927,1039, dialog
//! 0,0..960,540) and puts the dialog back there on every later open. Nothing
//! in the path the shell used could move it: `tauri-plugin-dialog` hands the
//! dialog to `rfd`, whose asynchronous API shows it on a thread rfd spawns
//! privately (`ThreadFuture` -> `std::thread::spawn` ->
//! `IFileDialog::Show(owner)`), with no placement option and no dialog events.
//!
//! ## What happens now
//!
//! The shell runs the dialog on a thread IT owns ([`show_owned_dialog`]) and,
//! on that thread only, installs a computer-based-training hook
//! (`WH_CBT`, [`CentredOnOwner`]). Windows calls it with `HCBT_ACTIVATE` when
//! the dialog is about to be activated, before it is shown. The hook centres
//! it on the owner, kept inside the owner's monitor ([`centred_origin`]), and
//! then keeps it centred while the dialog lays itself out — including the
//! restore of the remembered rectangle, which happens after activation — until
//! the dialog is first on screen ([`keep_centred_until_shown`]). From then on
//! it is the person's: the hook centres once, so a dialog they drag, snap or
//! resize stays where they put it.
//!
//! The hook is thread-local on purpose: a hook with no thread would need a DLL
//! and would see every window of every thread; this one sees only the windows
//! of the one thread that shows the dialog, and is removed when the dialog
//! returns.
//!
//! A fresh thread and not the async runtime's blocking pool: the dialog puts
//! COM in single-threaded mode on its thread, and a pooled thread that
//! something else already put in multi-threaded mode would refuse it —
//! intermittently, depending on which pooled thread the call landed on. rfd's
//! own asynchronous path uses a fresh thread for the same reason.

use std::cell::Cell;
use std::num::NonZeroIsize;

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetWindow, GetWindowRect, IsIconic, SetWindowPos, SetWindowsHookExW,
    UnhookWindowsHookEx, GW_OWNER, HCBT_ACTIVATE, HHOOK, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SWP_NOZORDER, SWP_SHOWWINDOW, WH_CBT, WINDOWPOS, WM_ENTERSIZEMOVE, WM_NCDESTROY,
    WM_WINDOWPOSCHANGED, WM_WINDOWPOSCHANGING,
};
use wry::raw_window_handle::{
    DisplayHandle, HandleError, HasDisplayHandle, HasWindowHandle, RawWindowHandle,
    Win32WindowHandle, WindowHandle,
};

use super::placement::{centred_origin, ScreenRect};

/// The centring pending on THIS thread.
#[derive(Clone, Copy)]
struct Centring {
    hook: HHOOK,
    owner: HWND,
    done: bool,
}

thread_local! {
    static CENTRING: Cell<Option<Centring>> = const { Cell::new(None) };
}

/// While this lives, the first window on this thread that `owner` owns is
/// centred on `owner` when it is first activated.
///
/// Create it on the thread that is about to show the dialog, and keep it
/// until the dialog has returned. Not `Send`: the hook it holds belongs to
/// this thread.
pub struct CentredOnOwner {
    _this_thread_only: std::marker::PhantomData<*const ()>,
}

impl CentredOnOwner {
    /// `None` when the hook could not be installed or this thread already has
    /// one; the dialog then opens where Windows puts it, which is what it did
    /// before this existed — never a reason to refuse the dialog itself.
    pub fn install(owner: isize) -> Option<Self> {
        if owner == 0 || CENTRING.with(|slot| slot.get().is_some()) {
            return None;
        }
        // SAFETY: a thread hook for the current thread with a procedure in this
        // module; `hmod` must be null for exactly that case.
        let hook = unsafe {
            SetWindowsHookExW(
                WH_CBT,
                Some(centre_on_first_activation),
                std::ptr::null_mut(),
                GetCurrentThreadId(),
            )
        };
        if hook.is_null() {
            return None;
        }
        CENTRING.with(|slot| {
            slot.set(Some(Centring {
                hook,
                owner: owner as HWND,
                done: false,
            }))
        });
        Some(Self {
            _this_thread_only: std::marker::PhantomData,
        })
    }

    /// Whether the dialog has been centred yet. For the tests and the log.
    pub fn centred(&self) -> bool {
        CENTRING.with(|slot| slot.get().is_some_and(|state| state.done))
    }
}

impl Drop for CentredOnOwner {
    fn drop(&mut self) {
        if let Some(state) = CENTRING.with(Cell::take) {
            // SAFETY: the hook this guard installed on this thread.
            unsafe {
                UnhookWindowsHookEx(state.hook);
            }
        }
    }
}

unsafe extern "system" fn centre_on_first_activation(
    code: i32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if code == HCBT_ACTIVATE as i32 {
        let activated = wparam as HWND;
        CENTRING.with(|slot| {
            let Some(mut state) = slot.get() else {
                return;
            };
            // SAFETY: `activated` is the window Windows is about to activate
            // on this thread; `GetWindow` only reads its owner.
            if state.done || activated.is_null() || unsafe { GetWindow(activated, GW_OWNER) } != state.owner {
                return;
            }
            state.done = true;
            slot.set(Some(state));
            // SAFETY: both handles name live windows at this point: the
            // dialog is being activated on this thread and its owner is
            // disabled under it. The subclass is installed on a window of
            // this thread, which is what `SetWindowSubclass` requires.
            unsafe {
                centre_window_on(activated, state.owner);
                SetWindowSubclass(
                    activated,
                    Some(keep_centred_until_shown),
                    KEEP_CENTRED_SUBCLASS_ID,
                    state.owner as usize,
                );
            }
        });
    }
    // SAFETY: always pass the event on; the first argument is ignored.
    unsafe { CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam) }
}

/// Distinguishes this subclass from any other on the dialog window.
const KEEP_CENTRED_SUBCLASS_ID: usize = 0x0D1C_E47E;

/// Keeps the dialog centred through ITS OWN layout, until it is on screen.
///
/// Measured on the real file dialog (the test below, with a message
/// trace): it is activated first, THEN resizes and moves itself — to the
/// rectangle Windows saved for this program the last time the dialog closed
/// (`HKCU\...\Explorer\ComDlg32\CIDSizeMRU`, which records the owner's and
/// the dialog's rectangles; for the installed `Codevalanche.exe` it held the
/// dialog at 0,0, 960x540) — and only then is it shown and painted. Centring
/// at activation alone is undone by that restore, so every size or position
/// change the dialog makes to itself before it is shown is re-centred for the
/// size it is taking. The first time it is shown, it belongs to the person:
/// the subclass removes itself, so dragging, snapping or resizing it later is
/// never fought.
///
/// `owner` travels as the subclass's reference data.
unsafe extern "system" fn keep_centred_until_shown(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    owner: usize,
) -> LRESULT {
    match message {
        WM_WINDOWPOSCHANGING => {
            // SAFETY: for this message `lparam` points at the WINDOWPOS the
            // window manager is about to apply, and it may be changed.
            let position = unsafe { &mut *(lparam as *mut WINDOWPOS) };
            let resizing = position.flags & SWP_NOSIZE == 0;
            let moving = position.flags & SWP_NOMOVE == 0;
            if resizing || moving {
                let size = if resizing {
                    Some((position.cx, position.cy))
                } else {
                    let mut current: RECT = RECT::default();
                    // SAFETY: an out-pointer to a local.
                    (unsafe { GetWindowRect(window, &mut current) } != 0)
                        .then(|| (current.right - current.left, current.bottom - current.top))
                };
                // SAFETY: `owner` is the live owner handed to the subclass.
                let centred = size.and_then(|(width, height)| unsafe {
                    centred_position(owner as HWND, width, height)
                });
                if let Some((left, top)) = centred {
                    position.x = left;
                    position.y = top;
                    position.flags &= !SWP_NOMOVE;
                }
            }
        }
        WM_WINDOWPOSCHANGED => {
            // SAFETY: for this message `lparam` points at the applied WINDOWPOS.
            let position = unsafe { &*(lparam as *const WINDOWPOS) };
            if position.flags & SWP_SHOWWINDOW != 0 {
                // SAFETY: removing this subclass from inside it is supported.
                unsafe {
                    RemoveWindowSubclass(window, Some(keep_centred_until_shown), id);
                }
            }
        }
        // The person took hold of it, or it is going away.
        // SAFETY: The callback is executing on this window's owning thread; removing its
        // own subclass is supported.
        WM_ENTERSIZEMOVE | WM_NCDESTROY => unsafe {
            RemoveWindowSubclass(window, Some(keep_centred_until_shown), id);
        },
        _ => {}
    }
    // SAFETY: the rest of the chain handles the message as it always did.
    unsafe { DefSubclassProc(window, message, wparam, lparam) }
}

fn screen_rect(rect: &RECT) -> ScreenRect {
    ScreenRect::new(rect.left, rect.top, rect.right, rect.bottom)
}

/// Where a `width` x `height` window goes to be centred on `owner`, inside the
/// owner's monitor. `None` when the owner is minimized (its rectangle is the
/// off-screen parking spot, not somewhere to centre on) or cannot be measured.
///
/// Measured in the calling thread's DPI context, which is the context the
/// caller then moves the window in, so the two always agree: the activation
/// hook runs while the dialog's thread is in 96-DPI units, its window
/// procedure in physical pixels, and each call centres consistently in its own.
///
/// # Safety
/// `owner` must name a window (a destroyed one only makes the calls fail).
unsafe fn centred_position(owner: HWND, width: i32, height: i32) -> Option<(i32, i32)> {
    // SAFETY: The caller supplies an owner window; IsIconic queries the handle by value and
    // fails harmlessly if destroyed.
    if width <= 0 || height <= 0 || unsafe { IsIconic(owner) } != 0 {
        return None;
    }
    let mut owner_rect: RECT = RECT::default();
    // SAFETY: owner_rect is a writable local RECT; the query retains no pointers.
    if unsafe { GetWindowRect(owner, &mut owner_rect) } == 0 {
        return None;
    }
    let mut monitor: MONITORINFO = MONITORINFO::default();
    monitor.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    // SAFETY: The caller-provided window is queried by value; no ownership is transferred.
    let handle = unsafe { MonitorFromWindow(owner, MONITOR_DEFAULTTONEAREST) };
    // SAFETY: monitor is a writable MONITORINFO with cbSize set; a missing monitor is
    // handled by the return check.
    if unsafe { GetMonitorInfoW(handle, &mut monitor) } == 0 {
        return None;
    }
    Some(centred_origin(
        screen_rect(&owner_rect),
        width,
        height,
        screen_rect(&monitor.rcWork),
    ))
}

/// Move `window` so it is centred on `owner`, inside the owner's monitor.
/// Returns whether it moved. Leaves it alone when anything cannot be measured
/// — the dialog then stays where Windows put it, which is still usable.
///
/// # Safety
/// Both handles must name windows (a destroyed one only makes the calls fail).
pub unsafe fn centre_window_on(window: HWND, owner: HWND) -> bool {
    let mut window_rect: RECT = RECT::default();
    // SAFETY: window_rect is a writable local RECT and the caller supplies the window handle.
    if unsafe { GetWindowRect(window, &mut window_rect) } == 0 {
        return false;
    }
    let window_rect = screen_rect(&window_rect);
    let Some((left, top)) =
        // SAFETY: The caller provides the owner window; the queried dimensions are
        // passed by value and all output buffers are local.
        (unsafe { centred_position(owner, window_rect.width(), window_rect.height()) })
    else {
        return false;
    };
    // SAFETY: The caller supplies the window; SetWindowPos uses value arguments and
    // preserves size, Z order, and activation.
    let moved = unsafe {
        SetWindowPos(
            window,
            std::ptr::null_mut(),
            left,
            top,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        )
    };
    moved != 0
}

/// The owner as a raw window handle, for dialog libraries that ask for one.
///
/// Carries the handle's VALUE, so it can be created on the thread that shows
/// the dialog from a number that crossed threads; a Tauri window handle
/// cannot be.
#[derive(Debug, Clone, Copy)]
pub struct OwnerWindow(pub isize);

impl HasWindowHandle for OwnerWindow {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        let hwnd = NonZeroIsize::new(self.0).ok_or(HandleError::Unavailable)?;
        // SAFETY: the owner outlives the dialog it owns: the dialog is modal
        // to it and returns before the shell lets it go.
        Ok(unsafe { WindowHandle::borrow_raw(RawWindowHandle::Win32(Win32WindowHandle::new(hwnd))) })
    }
}

impl HasDisplayHandle for OwnerWindow {
    fn display_handle(&self) -> Result<DisplayHandle<'_>, HandleError> {
        Ok(DisplayHandle::windows())
    }
}

/// Run `show` — which opens one dialog owned by `owner` and waits for it — on
/// a fresh thread, with that dialog centred on `owner`.
///
/// Blocks the caller until the dialog returns, so call it from a blocking
/// worker, never from the UI thread. `None` means the thread could not be
/// started or `show` panicked.
pub fn show_owned_dialog<T: Send + 'static>(
    owner: isize,
    show: impl FnOnce(&OwnerWindow) -> T + Send + 'static,
) -> Option<T> {
    std::thread::Builder::new()
        .name("codevalanche-owned-dialog".into())
        .spawn(move || {
            let centring = CentredOnOwner::install(owner);
            let answer = show(&OwnerWindow(owner));
            drop(centring);
            answer
        })
        .ok()?
        .join()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::window::test_desktop::{
        class_name, create_window, plain_class, pump, window_rect, window_text, windows_on,
        work_area_of, PrivateDesktop,
    };
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::SetActiveWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DestroyWindow, DispatchMessageW, GetMessageW, IsWindowVisible, PostMessageW,
        PostThreadMessageW, ShowWindow, TranslateMessage, IDCANCEL, MSG, SW_SHOW, WM_COMMAND,
        WM_QUIT, WS_CAPTION, WS_OVERLAPPEDWINDOW, WS_POPUP, WS_SYSMENU, WS_VISIBLE,
    };

    fn middle(rect: ScreenRect) -> (i32, i32) {
        (rect.left + rect.width() / 2, rect.top + rect.height() / 2)
    }

    /// The owner both tests use: well inside its monitor, and neither in the
    /// top-left corner nor centred on the screen, so "where Windows put it"
    /// and "centred on the owner" cannot be confused for one another.
    fn owner_area(work: ScreenRect) -> ScreenRect {
        ScreenRect::new(
            work.left + work.width() / 8,
            work.top + work.height() / 8,
            work.left + work.width() * 7 / 8,
            work.top + work.height() * 7 / 8,
        )
    }

    /// Create the owner, then move it into [`owner_area`] of its monitor.
    fn owner_window(class: &[u16]) -> (HWND, ScreenRect) {
        let owner = create_window(
            class,
            "Codevalanche",
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            ScreenRect::new(0, 0, 800, 600),
            std::ptr::null_mut(),
        );
        let work = work_area_of(owner);
        let area = owner_area(work);
        // SAFETY: a window this thread just created.
        unsafe {
            SetWindowPos(
                owner,
                std::ptr::null_mut(),
                area.left,
                area.top,
                area.width(),
                area.height(),
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
        pump();
        (owner, work)
    }

    /// THE MECHANISM, WITH A CONTROL.
    ///
    /// On a desktop no one can see: an owned popup shown WITHOUT the hook (the
    /// control — Windows leaves it exactly where it was created, the corner),
    /// a window the owner does NOT own (must not be touched), and an owned
    /// popup shown WITH the hook (centred on the owner). Then the person drags
    /// the centred one away and it is activated again: it stays where they
    /// put it, because the hook centres once.
    #[test]
    fn the_first_window_an_owner_owns_is_centred_on_it_when_it_is_activated() {
        let desktop = PrivateDesktop::create("centring");
        let seen = desktop
            .spawn(|| {
                let class = plain_class("CodevalancheD1CentringProbe");
                let (owner, work) = owner_window(&class);
                let popup = WS_POPUP | WS_CAPTION | WS_SYSMENU;
                let corner = ScreenRect::new(0, 0, 400, 300);

                let unguarded = create_window(&class, "unguarded", popup, corner, owner);
                // SAFETY: windows this thread created.
                unsafe {
                    ShowWindow(unguarded, SW_SHOW);
                }
                pump();
                let unguarded_rect = window_rect(unguarded);
                // SAFETY: The test created unguarded on this thread and destroys it after its final query.
                unsafe {
                    DestroyWindow(unguarded);
                }

                let guard = CentredOnOwner::install(owner as isize).expect("the hook installs");
                let stranger = create_window(
                    &class,
                    "stranger",
                    popup,
                    ScreenRect::new(0, 0, 200, 120),
                    std::ptr::null_mut(),
                );
                // SAFETY: stranger was created on this test thread and remains live for ShowWindow.
                unsafe {
                    ShowWindow(stranger, SW_SHOW);
                }
                pump();
                let stranger_rect = window_rect(stranger);

                let dialog = create_window(&class, "dialog", popup, corner, owner);
                // SAFETY: dialog was created on this test thread and remains live for ShowWindow.
                unsafe {
                    ShowWindow(dialog, SW_SHOW);
                }
                pump();
                let centred_rect = window_rect(dialog);
                let centred = guard.centred();

                // SAFETY: dialog remains live on this thread; the synchronous
                // move takes only value arguments.
                unsafe {
                    SetWindowPos(
                        dialog,
                        std::ptr::null_mut(),
                        5,
                        7,
                        0,
                        0,
                        SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                    );
                    SetActiveWindow(owner);
                    SetActiveWindow(dialog);
                }
                pump();
                let moved_by_hand = window_rect(dialog);
                drop(guard);
                (
                    window_rect(owner),
                    work,
                    unguarded_rect,
                    stranger_rect,
                    centred_rect,
                    centred,
                    moved_by_hand,
                )
            })
            .join()
            .expect("the window thread");
        let (owner, work, unguarded, stranger, centred_rect, centred, moved_by_hand) = seen;

        assert_eq!(
            (unguarded.left, unguarded.top),
            (0, 0),
            "control: without the hook Windows leaves an owned popup where it was created"
        );
        assert_eq!(
            (stranger.left, stranger.top),
            (0, 0),
            "a window the owner does not own is not moved"
        );
        assert!(centred, "the hook reports the owned window as centred");
        assert_eq!(
            (centred_rect.left, centred_rect.top),
            centred_origin(owner, centred_rect.width(), centred_rect.height(), work),
            "owner {owner:?}, dialog {centred_rect:?}"
        );
        let (owner_x, owner_y) = middle(owner);
        let (dialog_x, dialog_y) = middle(centred_rect);
        assert!(
            (owner_x - dialog_x).abs() <= 1 && (owner_y - dialog_y).abs() <= 1,
            "the dialog's middle {:?} is the owner's middle {:?}",
            (dialog_x, dialog_y),
            (owner_x, owner_y)
        );
        assert_eq!(
            (moved_by_hand.left, moved_by_hand.top),
            (5, 7),
            "a dialog the person moved stays where they put it when activated again"
        );
    }

    /// What one real dialog did: the pick's outcome, whether the hook centred
    /// it, the owner and its work area, and where the dialog settled.
    struct Measured {
        outcome: crate::commands::attachment_selection::PickOutcome,
        centred: bool,
        owner: ScreenRect,
        work: ScreenRect,
        dialog: Option<ScreenRect>,
    }

    /// Q69 END TO END, ON THE REAL WINDOWS FILE DIALOG.
    ///
    /// It runs with the normal suite, on a private desktop no one can see: it
    /// drives the Windows shell's file dialog, twice, and takes a second or
    /// two. Run it alone with `cargo test --lib attachment_dialogs_open`.
    ///
    /// RED BEFORE THE FIX, measured on a 3840x2160 display with this test's
    /// owner at 480,258..3360,1806: without the hook the dialog settled at
    /// 1304,494..3224,1574 — the rectangle Windows had remembered for this
    /// program — with its middle 344 px right of the owner's. Centring only at
    /// activation (a first version of the fix) settled at the same rectangle,
    /// because the dialog restores it after activation. GREEN: 960,492..2880,1572,
    /// middle on the owner's middle.
    #[test]
    fn the_attachment_dialogs_open_centred_on_their_owner() {
        use crate::commands::attachment_selection::{PickKind, PickOutcome};
        use crate::commands::dialog_copy::dialog_words;
        let words: &'static _ = Box::leak(Box::new(dialog_words("en")));
        for (kind, title) in [
            (PickKind::Files, words.add_files.as_str()),
            (PickKind::Folder, words.add_folder.as_str()),
        ] {
            let measured = open_measure_and_cancel(kind, title);
            let Measured {
                outcome,
                centred,
                owner,
                work,
                dialog,
            } = measured;
            let dialog = dialog.unwrap_or_else(|| panic!("the {title:?} dialog appeared, owned by the window"));
            eprintln!("{title}: owner {owner:?}, work area {work:?}, dialog {dialog:?}, centred by the hook: {centred}");
            assert_eq!(outcome, PickOutcome::Cancelled, "{title}: cancelling the dialog is a cancel");
            assert!(centred, "{title}: the hook centred the dialog");
            let (owner_x, owner_y) = middle(owner);
            let (dialog_x, dialog_y) = middle(dialog);
            assert!(
                (owner_x - dialog_x).abs() <= 2 && (owner_y - dialog_y).abs() <= 2,
                "{title}: the dialog {dialog:?} is centred on its owner {owner:?}: middles {:?} vs {:?}",
                (dialog_x, dialog_y),
                (owner_x, owner_y)
            );
            assert!(
                dialog.left >= work.left && dialog.top >= work.top,
                "{title}: the dialog {dialog:?} starts inside the work area {work:?}"
            );
        }
    }

    /// The owner lives on its own thread with a message loop, as the Studio
    /// lives on the UI thread; the dialog runs on another thread exactly as
    /// `show_owned_dialog` runs it — the hook, then the production
    /// `show_attachment_dialog`; a third thread finds the dialog by its
    /// title, waits for it to settle, measures it and cancels it.
    fn open_measure_and_cancel(
        kind: crate::commands::attachment_selection::PickKind,
        title: &'static str,
    ) -> Measured {
        use crate::commands::attachment_selection::show_attachment_dialog;
        let desktop = PrivateDesktop::create("attachment-dialog");
        let desktop_handle = desktop.handle_value();

        let (owner_sender, owner_receiver) = mpsc::channel();
        let owner_thread = desktop.spawn(move || {
            let class = plain_class("CodevalancheD1AttachmentOwner");
            let (owner, work) = owner_window(&class);
            owner_sender
                .send((
                    owner as isize,
                    window_rect(owner),
                    work,
                    // SAFETY: plain call.
                    unsafe { GetCurrentThreadId() },
                ))
                .expect("report the owner");
            let mut message: MSG = MSG::default();
            // SAFETY: this thread's own message loop, until WM_QUIT.
            unsafe {
                while GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
            }
        });
        let (owner, owner_rect, work, owner_thread_id) = owner_receiver
            .recv_timeout(Duration::from_secs(10))
            .expect("the owner window came up");

        let (finished_sender, finished_receiver) = mpsc::channel::<()>();
        let dialog_thread = desktop.spawn(move || {
            let centring = CentredOnOwner::install(owner);
            let outcome = show_attachment_dialog(&OwnerWindow(owner), kind, &crate::commands::dialog_copy::dialog_words("en"));
            let centred = centring.as_ref().is_some_and(CentredOnOwner::centred);
            drop(centring);
            let _ = finished_sender.send(());
            (outcome, centred)
        });

        let watcher = desktop.spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(45);
            let mut last: Option<ScreenRect> = None;
            let mut unchanged = 0;
            while Instant::now() < deadline {
                if finished_receiver.try_recv().is_ok() {
                    return None;
                }
                let dialog = windows_on(desktop_handle)
                    .into_iter()
                    .map(|value| value as HWND)
                    .find(|&window| {
                        // SAFETY: reads of windows that exist on this desktop.
                        let owned_and_shown = unsafe {
                            IsWindowVisible(window) != 0 && GetWindow(window, GW_OWNER) == owner as HWND
                        };
                        owned_and_shown
                            && class_name(window) == "#32770"
                            && window_text(window) == title
                    });
                if let Some(dialog) = dialog {
                    let rect = window_rect(dialog);
                    if last == Some(rect) {
                        unchanged += 1;
                    } else {
                        unchanged = 0;
                        last = Some(rect);
                    }
                    // Settled for ~300 ms: the dialog has finished laying
                    // itself out and nothing is moving it any more.
                    if unchanged >= 6 {
                        // SAFETY: asks the dialog to cancel, as Esc would.
                        unsafe {
                            PostMessageW(dialog, WM_COMMAND, IDCANCEL as usize, 0);
                        }
                        return Some(rect);
                    }
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            None
        });

        let dialog = watcher.join().expect("the watcher thread");
        let (outcome, centred) = dialog_thread.join().expect("the dialog thread");
        // SAFETY: ends the owner thread's message loop.
        unsafe {
            PostThreadMessageW(owner_thread_id, WM_QUIT, 0, 0);
        }
        owner_thread.join().expect("the owner thread");
        Measured {
            outcome,
            centred,
            owner: owner_rect,
            work,
            dialog,
        }
    }
}
