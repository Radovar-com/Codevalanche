//! The keyboard goes back into the page when the Studio window is activated
//! again (Q81, installed 0.2.7820, 25 Sep 2026).
//!
//! ## What the person saw
//!
//! After switching to another application and back (Alt+Tab, the taskbar),
//! Ctrl+, / Ctrl+N and every other Studio shortcut did nothing until they
//! clicked inside the page: the window was active, the keyboard was not in
//! the page.
//!
//! ## Why
//!
//! WebView2 never takes the keyboard back by itself when its host window is
//! re-activated — the host has to call `ICoreWebView2Controller::MoveFocus`
//! (MicrosoftEdge/WebView2Feedback#4626, closed "not planned"). The shell never
//! handled activation at all. The one hand-off that existed is wry's: its
//! subclass on the top-level window calls `MoveFocus` when that window receives
//! `WM_SETFOCUS` (`wry 0.55.1`, `src/webview2/mod.rs:1254-1257`), synchronously,
//! in the middle of the activation. That depends on Windows sending the
//! top-level window `WM_SETFOCUS` at all, which `DefWindowProc(WM_ACTIVATE)`
//! does only when the window is not minimized — a window restored from the
//! taskbar is activated while still minimized and gets none.
//!
//! ## What happens now
//!
//! This subclass watches the Studio window's own activation:
//!
//! * on deactivation it remembers where the keyboard was — the Studio page,
//!   a Browser-panel page (a native child the person may have been typing in),
//!   or neither;
//! * on re-activation by keyboard or taskbar (`WA_ACTIVE`), and on the
//!   restore that follows an activation while minimized, it POSTS itself one
//!   hand-back, which runs after the activation has fully finished;
//! * the hand-back returns the keyboard to the Browser page if that is where
//!   the person was typing and the page is still there, and otherwise moves
//!   it into the Studio webview with `MoveFocus(PROGRAMMATIC)`, which puts it
//!   back on the element that had it (the composer, typically).
//!
//! It stands aside when the window is no longer the active one, is minimized,
//! or is disabled — a disabled Studio means a modal native dialog (the file
//! picker, an approval prompt) owns the keyboard. A click activation
//! (`WA_CLICKACTIVE`) is left to the click, which puts the keyboard where the
//! person clicked. One hand-back per activation: no loop, no retry, no timer.

use std::cell::Cell;

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetActiveWindow, GetFocus, IsWindowEnabled};
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetClassNameW, IsIconic, IsWindow, IsWindowVisible, PostMessageW,
    RegisterWindowMessageW, GA_PARENT, SIZE_MAXIMIZED, SIZE_RESTORED, WA_ACTIVE, WA_INACTIVE,
    WM_ACTIVATE, WM_NCDESTROY, WM_SIZE,
};

/// Distinguishes this subclass from wry's, tao's and Tauri's on the same window.
const FOCUS_KEEPER_SUBCLASS_ID: usize = 0x0D1F_0C05;

/// The class wry gives the container of every WebView2 it builds: the Studio's
/// own page and each Browser-panel tab.
pub const WEBVIEW_CONTAINER_CLASS: &str = "WRY_WEBVIEW";

/// Where the keyboard is, relative to the Studio window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FocusSite {
    /// No window of this thread has the keyboard.
    Nowhere,
    /// The Studio's top-level window itself — the window is active and the
    /// keyboard reaches no page. This is Q81.
    StudioWindow,
    /// Inside the Studio's own webview.
    StudioPage,
    /// Inside a Browser-panel tab; the value is that tab's container window.
    BrowserPage(isize),
    /// Another child of the Studio window (for example the resize border wry
    /// adds to a frameless window).
    OtherChild,
    /// A window that is not inside the Studio window.
    Elsewhere,
}

/// Where the hand-back puts the keyboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FocusTarget {
    /// The Studio's own webview, through `MoveFocus(PROGRAMMATIC)`.
    StudioPage,
    /// Back into the Browser-panel tab whose container this is.
    BrowserPage(isize),
}

/// One hand-back, with what it found, for the mover and for `main.log`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FocusRestore {
    pub target: FocusTarget,
    /// Where the keyboard was when the window was deactivated.
    pub remembered: FocusSite,
    /// Where it was when the hand-back ran — `StudioWindow` or `Nowhere` is
    /// the defect itself, seen in the installed app.
    pub found: FocusSite,
}

/// THE DECISION, pure so it is pinned without a window.
///
/// The Browser page the person was typing in gets the keyboard back if it is
/// still there; a Browser page that already has it keeps it; everything else
/// goes to the Studio page.
pub fn restore_target(
    remembered: FocusSite,
    found: FocusSite,
    page_still_there: impl Fn(isize) -> bool,
) -> Option<FocusTarget> {
    if let FocusSite::BrowserPage(container) = remembered {
        if page_still_there(container) {
            return Some(FocusTarget::BrowserPage(container));
        }
    }
    if matches!(found, FocusSite::BrowserPage(_)) {
        return None;
    }
    Some(FocusTarget::StudioPage)
}

/// Where `focus` is, relative to the Studio window and its own page.
///
/// Walks up from the focused window to the Studio window's direct child that
/// contains it. The focused window is usually the WebView2's own, created by
/// the browser process; parent links cross processes, so the walk does too.
pub fn classify_focus(studio: HWND, studio_container: HWND, focus: HWND) -> FocusSite {
    if focus.is_null() {
        return FocusSite::Nowhere;
    }
    if focus == studio {
        return FocusSite::StudioWindow;
    }
    let mut child = focus;
    // Bounded: a window tree deeper than this is not one wry or WebView2 builds.
    for _ in 0..64 {
        // SAFETY: reads a parent link; a window that went away reads as null.
        let parent = unsafe { GetAncestor(child, GA_PARENT) };
        if parent.is_null() {
            return FocusSite::Elsewhere;
        }
        if parent == studio {
            return if child == studio_container {
                FocusSite::StudioPage
            } else if class_name(child) == WEBVIEW_CONTAINER_CLASS {
                FocusSite::BrowserPage(child as isize)
            } else {
                FocusSite::OtherChild
            };
        }
        child = parent;
    }
    FocusSite::Elsewhere
}

fn class_name(window: HWND) -> String {
    let mut buffer = [0u16; 64];
    // SAFETY: the buffer and its length.
    let length = unsafe { GetClassNameW(window, buffer.as_mut_ptr(), buffer.len() as i32) };
    String::from_utf16_lossy(&buffer[..length.max(0) as usize])
}

/// The message the subclass posts itself to run the hand-back after the
/// activation has finished. Registered by name, so it can collide with no
/// private message tao, wry or Tauri use on the same window.
fn restore_message() -> u32 {
    static MESSAGE: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
    *MESSAGE.get_or_init(|| {
        let name: Vec<u16> = "Codevalanche.StudioKeyboardHandBack\0".encode_utf16().collect();
        // SAFETY: a NUL-terminated name.
        unsafe { RegisterWindowMessageW(name.as_ptr()) }
    })
}

/// What the subclass keeps between messages. Lives on the Studio window's own
/// thread, freed when the window is destroyed.
struct Keeper {
    studio_container: HWND,
    mover: Box<dyn Fn(FocusRestore)>,
    remembered: Cell<FocusSite>,
    after_restore: Cell<bool>,
    posted: Cell<bool>,
}

/// Keep the keyboard in the Studio's pages across activations of `studio`.
///
/// `studio_container` is the Studio webview's own container window; `mover`
/// performs a hand-back (production: `MoveFocus` or `SetFocus`, and a line in
/// `main.log`). Must be called on the thread that owns `studio`. Returns
/// whether the subclass was installed.
///
/// # Safety
/// `studio` must be a live top-level window of the calling thread.
pub unsafe fn install(studio: HWND, studio_container: HWND, mover: Box<dyn Fn(FocusRestore)>) -> bool {
    let keeper = Box::into_raw(Box::new(Keeper {
        studio_container,
        mover,
        remembered: Cell::new(FocusSite::Nowhere),
        after_restore: Cell::new(false),
        posted: Cell::new(false),
    }));
    // SAFETY: the window belongs to this thread (the caller's contract); the
    // box is reclaimed in WM_NCDESTROY, or right here if installing failed.
    let installed = unsafe {
        SetWindowSubclass(studio, Some(keep_keyboard_in_page), FOCUS_KEEPER_SUBCLASS_ID, keeper as usize)
    } != 0;
    if !installed {
        // SAFETY: Installing the subclass failed, so no callback owns keeper; reclaim
        // the original Box exactly once.
        drop(unsafe { Box::from_raw(keeper) });
    }
    installed
}

fn low_word(value: usize) -> u32 {
    (value & 0xFFFF) as u32
}

fn high_word(value: usize) -> u32 {
    ((value >> 16) & 0xFFFF) as u32
}

unsafe extern "system" fn keep_keyboard_in_page(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    let keeper = data as *const Keeper;
    if message == WM_NCDESTROY {
        // SAFETY: the subclass is removed before its state is freed, and this
        // is the last message the window receives.
        unsafe {
            RemoveWindowSubclass(window, Some(keep_keyboard_in_page), id);
            drop(Box::from_raw(keeper as *mut Keeper));
            return DefSubclassProc(window, message, wparam, lparam);
        }
    }
    // SAFETY: `data` is the `Keeper` installed with this subclass, alive until
    // WM_NCDESTROY above.
    let keeper = unsafe { &*keeper };
    match message {
        WM_ACTIVATE => {
            let state = low_word(wparam);
            if state == WA_INACTIVE {
                // Still accurate here: the keyboard leaves after this message.
                // SAFETY: reads this thread's focus.
                let focus = unsafe { GetFocus() };
                keeper
                    .remembered
                    .set(classify_focus(window, keeper.studio_container, focus));
                keeper.after_restore.set(false);
            } else if state == WA_ACTIVE {
                if high_word(wparam) != 0 {
                    // Activated while minimized: the keyboard can only go back
                    // once the window is on screen again.
                    keeper.after_restore.set(true);
                } else {
                    post_hand_back(window, keeper);
                }
            }
            // WA_CLICKACTIVE: the click decides where the keyboard goes.
        }
        WM_SIZE => {
            let kind = wparam as u32;
            if keeper.after_restore.get() && (kind == SIZE_RESTORED || kind == SIZE_MAXIMIZED) {
                keeper.after_restore.set(false);
                post_hand_back(window, keeper);
            }
        }
        _ if message == restore_message() => {
            keeper.posted.set(false);
            hand_back(window, keeper);
            return 0;
        }
        _ => {}
    }
    // SAFETY: every message continues down the chain as before.
    unsafe { DefSubclassProc(window, message, wparam, lparam) }
}

fn post_hand_back(window: HWND, keeper: &Keeper) {
    if keeper.posted.replace(true) {
        return;
    }
    // SAFETY: posts to the window this subclass is on.
    if unsafe { PostMessageW(window, restore_message(), 0, 0) } == 0 {
        keeper.posted.set(false);
    }
}

fn hand_back(window: HWND, keeper: &Keeper) {
    // SAFETY: reads of this thread's activation state and of `window`.
    let (active, minimized, enabled) = unsafe {
        (
            GetActiveWindow() == window,
            IsIconic(window) != 0,
            IsWindowEnabled(window) != 0,
        )
    };
    if !active || minimized || !enabled {
        return;
    }
    let remembered = keeper.remembered.get();
    // SAFETY: reads this thread's focus.
    let found = classify_focus(window, keeper.studio_container, unsafe { GetFocus() });
    let page_still_there = |container: isize| {
        let container = container as HWND;
        // SAFETY: reads of a window handle that may have gone away.
        unsafe {
            IsWindow(container) != 0
                && GetAncestor(container, GA_PARENT) == window
                && IsWindowVisible(container) != 0
        }
    };
    if let Some(target) = restore_target(remembered, found, page_still_there) {
        (keeper.mover)(FocusRestore {
            target,
            remembered,
            found,
        });
    }
}

/// The name a site has in `main.log`.
pub fn site_name(site: FocusSite) -> &'static str {
    match site {
        FocusSite::Nowhere => "nowhere",
        FocusSite::StudioWindow => "window",
        FocusSite::StudioPage => "studio-page",
        FocusSite::BrowserPage(_) => "browser-page",
        FocusSite::OtherChild => "other-child",
        FocusSite::Elsewhere => "elsewhere",
    }
}

/// Install the keeper on the Studio window, from its WebView2 controller.
///
/// Called on the UI thread from `create_first_frame`'s `with_webview`. The
/// production mover: `MoveFocus(PROGRAMMATIC)` into the Studio page, or
/// `SetFocus` on a Browser tab's container, whose window procedure (wry's)
/// hands the keyboard to the page inside it. Logged only when the keyboard
/// was NOT already in the page it goes to — which is exactly the case this
/// exists for, so `main.log` shows it happening in the installed app.
pub fn keep_keyboard_in_studio(
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
) -> bool {
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC;
    use windows_sys::Win32::UI::WindowsAndMessaging::GA_ROOT;

    // The type is the WebView2 bindings' own window handle; only its value
    // crosses into the `windows-sys` calls below.
    let mut container = Default::default();
    // SAFETY: an out-pointer to a local.
    if unsafe { controller.ParentWindow(&mut container) }.is_err() || container.0.is_null() {
        return false;
    }
    let container = container.0 as HWND;
    // SAFETY: a parent-link read on the container the controller just named.
    let studio = unsafe { GetAncestor(container, GA_ROOT) };
    if studio.is_null() {
        return false;
    }
    let controller = controller.clone();
    let mover = Box::new(move |restore: FocusRestore| {
        let moved = match restore.target {
            FocusTarget::StudioPage => {
                // SAFETY: a call on the controller of this window, on its thread.
                unsafe { controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC) }.is_ok()
            }
            FocusTarget::BrowserPage(tab) => {
                // SAFETY: a window of this thread, checked alive just before.
                !unsafe {
                    windows_sys::Win32::UI::Input::KeyboardAndMouse::SetFocus(tab as HWND)
                }
                .is_null()
            }
        };
        let already_there = matches!(
            (restore.target, restore.found),
            (FocusTarget::StudioPage, FocusSite::StudioPage)
                | (FocusTarget::BrowserPage(_), FocusSite::BrowserPage(_))
        );
        if !already_there {
            crate::logging::info(
                "keyboard returned to the page on window activation",
                Some(serde_json::json!({
                    "to": match restore.target {
                        FocusTarget::StudioPage => "studio-page",
                        FocusTarget::BrowserPage(_) => "browser-page",
                    },
                    "remembered": site_name(restore.remembered),
                    "found": site_name(restore.found),
                    "ok": moved,
                })),
            );
        }
    });
    // SAFETY: `studio` is the Studio's top-level window and this runs on its
    // thread (`with_webview` runs its closure on the UI thread).
    unsafe { install(studio, container, mover) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::window::placement::ScreenRect;
    use crate::window::test_desktop::{create_window, plain_class, pump, PrivateDesktop};
    use std::cell::RefCell;
    use std::rc::Rc;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, SetActiveWindow, SetFocus};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DestroyWindow, SendMessageW, ShowWindow, SW_MINIMIZE, SW_RESTORE, WA_CLICKACTIVE,
        WS_CHILD, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };

    const TAB: isize = 0x7AB;

    // -----------------------------------------------------------------
    // The decision
    // -----------------------------------------------------------------

    #[test]
    fn the_studio_page_gets_the_keyboard_back_when_it_was_nowhere_useful() {
        for found in [
            FocusSite::Nowhere,
            FocusSite::StudioWindow,
            FocusSite::StudioPage,
            FocusSite::OtherChild,
            FocusSite::Elsewhere,
        ] {
            for remembered in [FocusSite::Nowhere, FocusSite::StudioPage, FocusSite::StudioWindow] {
                assert_eq!(
                    restore_target(remembered, found, |_| true),
                    Some(FocusTarget::StudioPage),
                    "remembered {remembered:?}, found {found:?}"
                );
            }
        }
    }

    #[test]
    fn a_browser_page_the_person_was_typing_in_gets_the_keyboard_back() {
        assert_eq!(
            restore_target(FocusSite::BrowserPage(TAB), FocusSite::StudioWindow, |tab| tab == TAB),
            Some(FocusTarget::BrowserPage(TAB))
        );
        // Even when wry already moved it into the Studio page on the way in.
        assert_eq!(
            restore_target(FocusSite::BrowserPage(TAB), FocusSite::StudioPage, |tab| tab == TAB),
            Some(FocusTarget::BrowserPage(TAB))
        );
    }

    #[test]
    fn a_browser_page_that_was_closed_meanwhile_hands_the_keyboard_to_the_studio() {
        assert_eq!(
            restore_target(FocusSite::BrowserPage(TAB), FocusSite::StudioWindow, |_| false),
            Some(FocusTarget::StudioPage)
        );
    }

    #[test]
    fn a_browser_page_that_already_has_the_keyboard_keeps_it() {
        assert_eq!(
            restore_target(FocusSite::StudioPage, FocusSite::BrowserPage(TAB), |_| true),
            None
        );
    }

    // -----------------------------------------------------------------
    // Real windows, on a desktop no one can see
    // -----------------------------------------------------------------

    /// The Studio's shape as wry builds it: a top-level window, the Studio
    /// webview's container with the page inside, a Browser-panel tab's
    /// container with its page inside, the resize border wry adds to a
    /// frameless window, and one other application's window.
    struct Scene {
        studio: HWND,
        container: HWND,
        page: HWND,
        tab: HWND,
        tab_page: HWND,
        border: HWND,
        other_app: HWND,
    }

    fn scene(studio_class: &[u16], container_class: &[u16], page_class: &[u16]) -> Scene {
        let child = WS_CHILD | WS_VISIBLE;
        let studio = create_window(
            studio_class,
            "Codevalanche",
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            ScreenRect::new(100, 100, 1000, 800),
            std::ptr::null_mut(),
        );
        let container = create_window(container_class, "", child, ScreenRect::new(0, 0, 600, 600), studio);
        let page = create_window(page_class, "", child, ScreenRect::new(0, 0, 600, 600), container);
        let tab = create_window(container_class, "", child, ScreenRect::new(600, 0, 880, 600), studio);
        let tab_page = create_window(page_class, "", child, ScreenRect::new(0, 0, 280, 600), tab);
        let border = create_window(page_class, "", child, ScreenRect::new(0, 0, 8, 8), studio);
        let other_app = create_window(
            studio_class,
            "Another application",
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            ScreenRect::new(300, 300, 900, 700),
            std::ptr::null_mut(),
        );
        pump();
        Scene {
            studio,
            container,
            page,
            tab,
            tab_page,
            border,
            other_app,
        }
    }

    fn classes() -> (Vec<u16>, Vec<u16>, Vec<u16>) {
        (
            plain_class("CodevalancheD1FocusTop"),
            plain_class(WEBVIEW_CONTAINER_CLASS),
            plain_class("CodevalancheD1FocusPage"),
        )
    }

    /// Switch to the other application and back, the way Alt+Tab does:
    /// activation by keyboard, not by a click.
    fn switch_away_and_back(scene: &Scene) {
        // SAFETY: windows of this thread.
        unsafe {
            SetActiveWindow(scene.other_app);
        }
        pump();
        // SAFETY: scene.studio is a live window created on this private-desktop thread.
        unsafe {
            SetActiveWindow(scene.studio);
        }
        pump();
    }

    #[test]
    fn where_the_keyboard_is_is_read_from_the_window_tree() {
        let desktop = PrivateDesktop::create("focus-sites");
        let (sites, tab) = desktop
            .spawn(|| {
                let (studio_class, container_class, page_class) = classes();
                let s = scene(&studio_class, &container_class, &page_class);
                let classify = |focus: HWND| classify_focus(s.studio, s.container, focus);
                (
                    [
                        classify(std::ptr::null_mut()),
                        classify(s.studio),
                        classify(s.container),
                        classify(s.page),
                        classify(s.tab),
                        classify(s.tab_page),
                        classify(s.border),
                        classify(s.other_app),
                    ],
                    s.tab as isize,
                )
            })
            .join()
            .expect("the window thread");
        assert_eq!(
            sites,
            [
                FocusSite::Nowhere,
                FocusSite::StudioWindow,
                FocusSite::StudioPage,
                FocusSite::StudioPage,
                FocusSite::BrowserPage(tab),
                FocusSite::BrowserPage(tab),
                FocusSite::OtherChild,
                FocusSite::Elsewhere,
            ]
        );
    }

    /// Q81 WITH A CONTROL.
    ///
    /// Control first, with no keeper: the person is typing in the page,
    /// switches to another application and back, and the keyboard lands on
    /// the top-level window — the page does not have it (in the installed app
    /// WebView2 then receives no keys until a click). Then with the keeper:
    /// the same switch hands the keyboard back into the page, once per
    /// activation, and the mover performs it.
    #[test]
    fn the_keyboard_goes_back_into_the_page_after_switching_away_and_back() {
        let desktop = PrivateDesktop::create("focus-activation");
        let (control_focus, moves, final_focus, page) = desktop
            .spawn(|| {
                let (studio_class, container_class, page_class) = classes();
                let s = scene(&studio_class, &container_class, &page_class);
                // SAFETY: windows of this thread throughout.
                unsafe {
                    SetActiveWindow(s.studio);
                    SetFocus(s.page);
                }
                pump();
                switch_away_and_back(&s);
                // SAFETY: Queries only the current test thread's focus and returns a borrowed handle value.
                let control_focus = unsafe { GetFocus() } as isize;

                let moves = Rc::new(RefCell::new(Vec::new()));
                let recorded = moves.clone();
                let (page, tab_page) = (s.page as isize, s.tab_page as isize);
                // The test's mover does what production's does to a page:
                // gives it the keyboard.
                let mover = Box::new(move |restore: FocusRestore| {
                    recorded.borrow_mut().push(restore);
                    let into = match restore.target {
                        FocusTarget::StudioPage => page,
                        FocusTarget::BrowserPage(_) => tab_page,
                    };
                    // SAFETY: The mover runs on the window's UI thread; both
                    // target pages were created there and remain live for
                    // the test.
                    unsafe {
                        SetFocus(into as HWND);
                    }
                });
                // SAFETY: s.studio and its container are live windows created on
                // this test thread; the subclass owns mover until destruction.
                let installed = unsafe { install(s.studio, s.container, mover) };
                assert!(installed, "the subclass installs");
                // SAFETY: s.page is a live page window of this private-desktop thread.
                unsafe {
                    SetFocus(s.page);
                }
                pump();
                switch_away_and_back(&s);
                // SAFETY: Reads the current test thread's focus; no window
                // ownership or pointers are transferred.
                let final_focus = unsafe { GetFocus() } as isize;
                let moves = moves.borrow().clone();
                (control_focus, moves, final_focus, page)
            })
            .join()
            .expect("the window thread");

        assert_ne!(
            control_focus, page,
            "control: without the keeper the page does not get the keyboard back"
        );
        assert_eq!(moves.len(), 1, "one hand-back per activation: {moves:?}");
        assert_eq!(moves[0].target, FocusTarget::StudioPage);
        assert_eq!(moves[0].remembered, FocusSite::StudioPage);
        assert_eq!(
            moves[0].found,
            FocusSite::StudioWindow,
            "the keyboard was on the top-level window when the hand-back ran"
        );
        assert_eq!(final_focus, page, "the page has the keyboard again");
    }

    /// The native children that keep the keyboard, and the activations that
    /// must not be touched.
    #[test]
    fn a_browser_page_a_minimized_window_a_modal_dialog_and_a_click_are_respected() {
        let desktop = PrivateDesktop::create("focus-cases");
        let report = desktop
            .spawn(|| {
                let (studio_class, container_class, page_class) = classes();
                let s = scene(&studio_class, &container_class, &page_class);
                let moves = Rc::new(RefCell::new(Vec::<FocusRestore>::new()));
                let recorded = moves.clone();
                // SAFETY: The Studio and container were created on this thread;
                // the installed subclass owns its closure until window
                // destruction.
                unsafe {
                    install(s.studio, s.container, Box::new(move |restore| recorded.borrow_mut().push(restore)));
                    SetActiveWindow(s.studio);
                }
                pump();
                let take = |moves: &Rc<RefCell<Vec<FocusRestore>>>| std::mem::take(&mut *moves.borrow_mut());
                take(&moves);

                // 1. Typing in the Browser panel's page: it gets the keyboard back.
                // SAFETY: s.tab_page is live and belongs to this test thread.
                unsafe {
                    SetFocus(s.tab_page);
                }
                pump();
                switch_away_and_back(&s);
                let browser = take(&moves);

                // 2. Activated while minimized: nothing until it is on screen
                // again. The person left from the Studio page (deactivated
                // explicitly, so the remembered place does not depend on how
                // a minimize deactivates on a desktop with no input).
                // SAFETY: Both windows are live and owned by this test thread;
                // focus and activation are synchronous value-only calls.
                unsafe {
                    SetFocus(s.page);
                    SetActiveWindow(s.other_app);
                }
                pump();
                // SAFETY: The Studio window is live and belongs to this test thread.
                unsafe {
                    ShowWindow(s.studio, SW_MINIMIZE);
                }
                pump();
                // SAFETY: The test sends WM_ACTIVATE to its own live Studio;
                // this message contains value-only parameters.
                unsafe {
                    SendMessageW(s.studio, WM_ACTIVATE, (WA_ACTIVE as usize) | (1 << 16), 0);
                }
                pump();
                let while_minimized = take(&moves);
                // SAFETY: The live Studio window belongs to this test thread and is restored synchronously.
                unsafe {
                    ShowWindow(s.studio, SW_RESTORE);
                }
                pump();
                let after_restore = take(&moves);

                // 3. A modal dialog owns the keyboard: the Studio is disabled.
                // SAFETY: Both windows remain live and belong to this test thread.
                unsafe {
                    SetActiveWindow(s.studio);
                    SetFocus(s.page);
                }
                pump();
                take(&moves);
                // SAFETY: The Studio is owned by this thread; EnableWindow and
                // WM_ACTIVATE use value arguments without Rust pointers.
                unsafe {
                    EnableWindow(s.studio, 0);
                    SendMessageW(s.studio, WM_ACTIVATE, WA_ACTIVE as usize, 0);
                }
                pump();
                let while_disabled = take(&moves);
                // SAFETY: The Studio remains live on this test thread; enabling
                // it retains no Rust references.
                unsafe {
                    EnableWindow(s.studio, 1);
                }

                // 4. Activated by a click: the click places the keyboard.
                // SAFETY: WM_ACTIVATE is sent to this thread's live Studio with value-only parameters.
                unsafe {
                    SendMessageW(s.studio, WM_ACTIVATE, WA_CLICKACTIVE as usize, 0);
                }
                pump();
                let on_click = take(&moves);

                // 5. The Browser tab closed while the person was away.
                // SAFETY: The browser page remains live on this owning test thread.
                unsafe {
                    SetFocus(s.tab_page);
                }
                pump();
                // SAFETY: The other app is a live window created on this private-desktop thread.
                unsafe {
                    SetActiveWindow(s.other_app);
                }
                pump();
                // SAFETY: Both windows belong to this thread; tab is destroyed
                // once and Studio remains live for activation.
                unsafe {
                    DestroyWindow(s.tab);
                    SetActiveWindow(s.studio);
                }
                pump();
                let tab_gone = take(&moves);
                (s.tab as isize, browser, while_minimized, after_restore, while_disabled, on_click, tab_gone)
            })
            .join()
            .expect("the window thread");
        let (tab, browser, while_minimized, after_restore, while_disabled, on_click, tab_gone) = report;

        assert_eq!(browser.len(), 1, "{browser:?}");
        assert_eq!(browser[0].target, FocusTarget::BrowserPage(tab));
        assert_eq!(browser[0].remembered, FocusSite::BrowserPage(tab));

        assert!(while_minimized.is_empty(), "nothing while minimized: {while_minimized:?}");
        assert_eq!(after_restore.len(), 1, "one hand-back once restored: {after_restore:?}");
        assert_eq!(after_restore[0].target, FocusTarget::StudioPage);

        assert!(while_disabled.is_empty(), "a modal dialog keeps the keyboard: {while_disabled:?}");
        assert!(on_click.is_empty(), "a click activation is left to the click: {on_click:?}");

        assert_eq!(tab_gone.len(), 1, "{tab_gone:?}");
        assert_eq!(
            tab_gone[0].target,
            FocusTarget::StudioPage,
            "a closed Browser page hands the keyboard to the Studio page"
        );
    }
}
