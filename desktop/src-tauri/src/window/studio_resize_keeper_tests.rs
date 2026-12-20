use super::keep_studio_sized;
use crate::window::{
    dialog_centring::OwnerWindow,
    placement::ScreenRect,
    test_desktop::{create_window, plain_class, pump},
};
use std::time::{Duration, Instant};
use windows::Win32::{
    Graphics::Dwm::{DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_CLOAK, DWMWA_CLOAKED},
    System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
    UI::HiDpi::{SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2},
};
use windows_sys::Win32::{
    Foundation::{HWND, RECT},
    UI::WindowsAndMessaging::{
        DestroyWindow, GetClientRect, GetWindowLongPtrW, IsZoomed, SetWindowLongPtrW, ShowWindow,
        GWL_EXSTYLE, SW_MAXIMIZE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_OVERLAPPEDWINDOW,
    },
};
use wry::{
    dpi::PhysicalPosition, dpi::PhysicalSize, Rect, WebContext, WebViewBuilder, WebViewExtWindows,
};

struct Apartment;
impl Apartment {
    fn enter() -> Self {
        // SAFETY: this fresh fixture thread has no previous COM apartment.
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .expect("initialize the fixture's STA");
        Self
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: all fixture controllers and windows have already dropped.
        unsafe { CoUninitialize() };
    }
}

struct Window(HWND);
impl Drop for Window {
    fn drop(&mut self) {
        // SAFETY: this fixture owns the window and destroys it on its UI thread.
        unsafe { DestroyWindow(self.0) };
    }
}

fn client(window: HWND) -> [i32; 4] {
    let mut rect = RECT::default();
    // SAFETY: a live fixture window and an initialized local out-pointer.
    assert_ne!(unsafe { GetClientRect(window, &mut rect) }, 0);
    [rect.left, rect.top, rect.right, rect.bottom]
}

fn cloak(window: HWND) {
    let enabled = 1i32;
    let hwnd = windows::Win32::Foundation::HWND(window);
    // WebView2 rejects a parent on a non-interactive private desktop. This
    // fixture instead stays DWM-cloaked on the default desktop: Windows still
    // maximizes it normally, but no surface or taskbar button reaches the user.
    unsafe {
        let style = GetWindowLongPtrW(window, GWL_EXSTYLE);
        SetWindowLongPtrW(
            window,
            GWL_EXSTYLE,
            style | (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) as isize,
        );
        DwmSetWindowAttribute(hwnd, DWMWA_CLOAK, (&enabled as *const i32).cast(), 4)
            .expect("cloak the synthetic Studio before showing or maximizing it");
        let mut cloaked = 0u32;
        DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4)
            .expect("confirm the synthetic Studio is cloaked");
        assert_ne!(
            cloaked & 1,
            0,
            "the fixture must never be visible on the user's desktop"
        );
    }
}

fn controller_bounds(
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
) -> [i32; 4] {
    let mut rect = windows::Win32::Foundation::RECT::default();
    // SAFETY: the real fixture controller is read on its STA thread.
    unsafe { controller.Bounds(&mut rect) }.expect("read Studio WebView2 bounds");
    [rect.left, rect.top, rect.right, rect.bottom]
}

#[test]
fn regression_window_closing_child_webview_keeps_studio_filling_maximized_client() {
    std::thread::spawn(|| {
        unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let _apartment = Apartment::enter();
        let root = std::env::var_os("SOL1123_WINDOW_TEST_ROOT")
            .expect("SOL1123_WINDOW_TEST_ROOT must name the owned window fixture directory");
        let profile = tempfile::Builder::new()
            .prefix("resize-")
            .tempdir_in(root)
            .unwrap();
        let mut context = WebContext::new(Some(profile.path().join("webview2")));
        let class = plain_class("CodevalancheStudioResizeFixture");
        let window = Window(create_window(
            &class,
            "Studio resize fixture",
            WS_OVERLAPPEDWINDOW,
            ScreenRect::new(40, 40, 680, 500),
            std::ptr::null_mut(),
        ));
        cloak(window.0);
        let owner = OwnerWindow(window.0 as isize);
        let studio = WebViewBuilder::new_with_web_context(&mut context)
            .with_html("<!doctype html><title>Studio fixture</title><p>Studio</p>")
            .build(&owner)
            .expect("create the real Studio WebView2");
        let controller = studio.controller();
        let _ = keep_studio_sized(&controller);
        pump();
        let before = client(window.0);
        assert_eq!(
            controller_bounds(&controller),
            before,
            "initial Wry resize control"
        );

        let child = WebViewBuilder::new_with_web_context(&mut context)
            .with_html("<!doctype html><title>Browser child fixture</title>")
            .with_bounds(Rect {
                position: PhysicalPosition::new(10, 10).into(),
                size: PhysicalSize::new(200, 160).into(),
            })
            .build_as_child(&owner)
            .expect("create the real Browser child WebView2");
        drop(child);
        pump();
        // This real child Drop removes Wry 0.57.1's shared parent subclass.
        // Maximization must still resize both the Studio controller and its
        // WRY_WEBVIEW container, without recreating either WebView.
        unsafe { ShowWindow(window.0, SW_MAXIMIZE) };
        pump();
        assert_ne!(
            unsafe { IsZoomed(window.0) },
            0,
            "maximize the Studio fixture"
        );
        let maximized = client(window.0);
        assert_ne!(
            maximized, before,
            "maximization must change the client area"
        );
        let mut container = windows::Win32::Foundation::HWND::default();
        unsafe { controller.ParentWindow(&mut container) }.unwrap();
        let until = Instant::now() + Duration::from_secs(3);
        while Instant::now() < until
            && (controller_bounds(&controller) != maximized
                || client(container.0 as HWND) != maximized)
        {
            pump();
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(
            controller_bounds(&controller),
            maximized,
            "closing a child WebView must not remove Studio's WM_SIZE handling"
        );
        assert_eq!(
            client(container.0 as HWND),
            maximized,
            "resize the Studio WRY_WEBVIEW container too"
        );
        drop(controller);
        drop(studio);
        drop(window);
    })
    .join()
    .expect("cloaked Studio/WebView2 fixture thread");
}
