//! Lot E — E5 (Q90): the shell's own native dialogs, for real, on a desktop no
//! one can see.
//!
//! Run explicitly: `cargo test --test native_dialogs -- --ignored --nocapture`.
//!
//! Each case runs the PRODUCTION dialog function (`show_workspace_folder_dialog`)
//! exactly the way the shell runs it — on a
//! thread of its own with D1's centring hook (`CentredOnOwner`, as
//! `show_owned_dialog` installs it) — owned by a real window standing in for
//! the Studio. A watcher finds the dialog by its title, checks that the owner
//! is disabled under it (modal: the window cannot be clicked), waits for it to
//! settle, measures it and cancels it.
//!
//! An integration target on purpose: it was first written for "Start a
//! terminal?", a TaskDialog (`TaskDialogIndirect`, ComCtl32 v6) that only a
//! `tests/` target could link (`build.rs` gives the ComCtl32 v6 manifest to
//! `tests/` targets only). That prompt was removed on 7 Oct 2026 by owner
//! decision (`authorities::pty_plan`), and the terminal transcript's save
//! dialog left with the terminal's bottom panel on 12 Oct 2026; the workspace
//! folder picker stays here.

#![cfg(target_os = "windows")]

use std::sync::mpsc;
use std::time::{Duration, Instant};

use codevalanche_desktop_shell::commands::authorities::workspace_selection::{
    dialog_title, show_workspace_folder_dialog,
};
use codevalanche_desktop_shell::window::dialog_centring::{CentredOnOwner, OwnerWindow};
use codevalanche_desktop_shell::window::placement::centred_origin;
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetMessageW, GetWindow, IsWindowVisible, PostMessageW, PostThreadMessageW,
    SetWindowPos, TranslateMessage, GW_OWNER, IDCANCEL, MSG, SWP_NOACTIVATE, SWP_NOZORDER,
    WM_COMMAND, WM_QUIT, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
};

/// The crate's private-desktop helpers, shared with the lib's own window tests.
#[allow(dead_code)]
#[path = "../src/window/test_desktop.rs"]
mod test_desktop;
/// What `test_desktop.rs` reaches as `super::placement`.
mod placement {
    pub use codevalanche_desktop_shell::window::placement::ScreenRect;
}

use placement::ScreenRect;
use test_desktop::{
    class_name, create_window, plain_class, pump, window_rect, window_text, windows_on,
    work_area_of, PrivateDesktop,
};

fn middle(rect: ScreenRect) -> (i32, i32) {
    (rect.left + rect.width() / 2, rect.top + rect.height() / 2)
}

/// What one real dialog did.
struct Measured<T> {
    outcome: T,
    centred: bool,
    owner: ScreenRect,
    work: ScreenRect,
    /// Where it settled, and whether its owner was disabled under it.
    dialog: Option<(ScreenRect, bool)>,
}

/// The owner (or no owner, `with_owner: false`) lives on its own thread with a
/// message loop, as the Studio lives on the UI thread; the dialog runs on
/// another, as `show_owned_dialog` runs it; a third finds it and cancels it.
fn open_measure_and_cancel<T: Send + 'static>(
    title: &'static str,
    with_owner: bool,
    show: impl FnOnce(&OwnerWindow) -> T + Send + 'static,
) -> Measured<T> {
    let desktop = PrivateDesktop::create("q90-dialog");
    let desktop_handle = desktop.handle_value();

    let (owner_sender, owner_receiver) = mpsc::channel();
    let owner_thread = desktop.spawn(move || {
        let class = plain_class("CodevalancheQ90DialogOwner");
        let owner = create_window(
            &class,
            "Codevalanche",
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            ScreenRect::new(0, 0, 800, 600),
            std::ptr::null_mut(),
        );
        let work = work_area_of(owner);
        // Neither in the corner nor centred on the screen, so "where Windows
        // put it" and "centred on the owner" cannot be confused.
        let area = ScreenRect::new(
            work.left + work.width() / 8,
            work.top + work.height() / 8,
            work.left + work.width() * 7 / 8,
            work.top + work.height() * 7 / 8,
        );
        // SAFETY: a window this thread just created.
        unsafe {
            SetWindowPos(owner, std::ptr::null_mut(), area.left, area.top, area.width(), area.height(), SWP_NOZORDER | SWP_NOACTIVATE);
        }
        pump();
        owner_sender
            // SAFETY: plain call.
            .send((owner as isize, window_rect(owner), work, unsafe { GetCurrentThreadId() }))
            .expect("report the owner");
        let mut message: MSG = unsafe { std::mem::zeroed() };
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
    let dialog_owner = if with_owner { owner } else { 0 };

    let (finished_sender, finished_receiver) = mpsc::channel::<()>();
    let dialog_thread = desktop.spawn(move || {
        // What `show_owned_dialog` does, on this desktop.
        let centring = CentredOnOwner::install(dialog_owner);
        let outcome = show(&OwnerWindow(dialog_owner));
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
                        IsWindowVisible(window) != 0 && GetWindow(window, GW_OWNER) as isize == dialog_owner
                    };
                    owned_and_shown && class_name(window) == "#32770" && window_text(window) == title
                });
            if let Some(dialog) = dialog {
                let rect = window_rect(dialog);
                if last == Some(rect) {
                    unchanged += 1;
                } else {
                    unchanged = 0;
                    last = Some(rect);
                }
                if unchanged >= 6 {
                    // SAFETY: plain reads, then the dialog is asked to cancel, as Esc would.
                    let owner_enabled = dialog_owner != 0 && unsafe { IsWindowEnabled(dialog_owner as HWND) } != 0;
                    unsafe {
                        PostMessageW(dialog, WM_COMMAND, IDCANCEL as usize, 0);
                    }
                    return Some((rect, owner_enabled));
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
    Measured { outcome, centred, owner: owner_rect, work, dialog }
}

/// Owned by the Studio window, modal to it, centred on it.
fn assert_owned_modal_and_centred<T>(title: &str, measured: &Measured<T>) {
    let (dialog, owner_enabled) = measured
        .dialog
        .unwrap_or_else(|| panic!("the {title:?} dialog appeared, owned by the window"));
    eprintln!(
        "{title}: owner {:?}, work area {:?}, dialog {dialog:?}, owner enabled while open: {owner_enabled}, centred by the hook: {}",
        measured.owner, measured.work, measured.centred
    );
    assert!(!owner_enabled, "{title}: the window under the dialog cannot be clicked (modal)");
    assert!(measured.centred, "{title}: the hook centred the dialog");
    let (owner_x, owner_y) = middle(measured.owner);
    let (dialog_x, dialog_y) = middle(dialog);
    assert!(
        (owner_x - dialog_x).abs() <= 2 && (owner_y - dialog_y).abs() <= 2,
        "{title}: the dialog {dialog:?} is centred on its owner {:?}: middles {:?} vs {:?}",
        measured.owner,
        (dialog_x, dialog_y),
        (owner_x, owner_y)
    );
    // Where D1's rule puts it, to the pixel a task dialog's own last resize can
    // take (measured: 1502 vs 1503 for "Start a terminal?").
    let (left, top) = centred_origin(measured.owner, dialog.width(), dialog.height(), measured.work);
    assert!(
        (dialog.left - left).abs() <= 2 && (dialog.top - top).abs() <= 2,
        "{title}: the dialog {dialog:?} starts where D1's rule puts it, {:?}",
        (left, top)
    );
    assert!(
        dialog.left >= measured.work.left && dialog.top >= measured.work.top,
        "{title}: the dialog {dialog:?} starts inside the work area {:?}",
        measured.work
    );
}

#[test]
#[ignore = "opens the real Windows folder picker, on a private desktop no one can see"]
fn the_open_local_workspace_picker_is_owned_modal_and_centred() {
    let title = dialog_title("pickWorkspaceFolder");
    assert_eq!(title, "Open Local Workspace");
    let measured = open_measure_and_cancel(title, true, move |owner| show_workspace_folder_dialog(owner, title));
    assert_owned_modal_and_centred(title, &measured);
    assert_eq!(measured.outcome, None, "cancelling the picker is a cancel");
}

/// No Studio window to own it: the picker still opens — unowned, as it did
/// before Q90 — and cancelling it is still a cancel. The action is never refused.
#[test]
#[ignore = "opens the real Windows folder picker, on a private desktop no one can see"]
fn with_no_studio_window_the_picker_still_opens_as_before() {
    let title = dialog_title("pickWorkspaceFolder");
    let measured = open_measure_and_cancel(title, false, move |owner| show_workspace_folder_dialog(owner, title));
    let (dialog, _) = measured.dialog.expect("the picker appeared with no owner");
    eprintln!("{title} (no owner): dialog {dialog:?}");
    assert!(!measured.centred, "nothing to centre on");
    assert_eq!(measured.outcome, None);
}
