//! Studio resize ownership independent of Wry's shared parent subclass.
//!
//! Wry 0.57.1 attaches its full-window WM_SIZE handler to the Studio HWND, but
//! every child WebView's Drop detaches that same handler. Browser tabs therefore
//! stop the Studio page resizing when they close. This separate subclass holds
//! only the Studio controller and follows the same controller/container sizing
//! as Wry, until the Studio window itself is destroyed.

use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetAncestor, GetClientRect, SetWindowPos, GA_ROOT, SIZE_MINIMIZED, SWP_ASYNCWINDOWPOS,
            SWP_NOACTIVATE, SWP_NOZORDER, WM_NCDESTROY, WM_SIZE,
        },
    },
};

/// Different from Wry's, Tao's and the Studio focus/placement subclass IDs.
const STUDIO_RESIZE_SUBCLASS_ID: usize = 0x0D1F_51AE;

struct Keeper {
    controller: ICoreWebView2Controller,
}

/// Keep the Studio's own controller and WRY_WEBVIEW container filling its HWND.
/// Called once per Studio first frame, on the controller/window's UI thread
/// (`with_webview` in production), like the existing focus/placement keepers.
/// The cloned COM controller stays on that thread and is released on NCDESTROY.
pub fn keep_studio_sized(controller: &ICoreWebView2Controller) -> bool {
    let mut container = Default::default();
    // SAFETY: this is the live Studio controller, on its UI thread.
    if unsafe { controller.ParentWindow(&mut container) }.is_err() || container.0.is_null() {
        return false;
    }
    // SAFETY: resolve the top-level Studio window from its own Wry container.
    let studio = unsafe { GetAncestor(container.0 as HWND, GA_ROOT) };
    if studio.is_null() {
        return false;
    }
    let keeper = Box::into_raw(Box::new(Keeper {
        controller: controller.clone(),
    }));
    // SAFETY: the UI thread owns the window and the boxed state. NCDESTROY
    // removes the callback before freeing it; a failed install frees it here.
    if unsafe {
        SetWindowSubclass(
            studio,
            Some(resize_studio),
            STUDIO_RESIZE_SUBCLASS_ID,
            keeper as usize,
        )
    } == 0
    {
        drop(unsafe { Box::from_raw(keeper) });
        return false;
    }
    true
}

unsafe extern "system" fn resize_studio(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        // SAFETY: remove this callback before releasing its UI-thread COM
        // owner, including if COM release re-enters Windows message dispatch.
        unsafe {
            RemoveWindowSubclass(window, Some(resize_studio), id);
            let keeper = Box::from_raw(data as *mut Keeper);
            let result = DefSubclassProc(window, message, wparam, lparam);
            drop(keeper);
            return result;
        }
    }
    if message == WM_SIZE && wparam != SIZE_MINIMIZED as usize {
        // SAFETY: installed state lives until NCDESTROY. Clone before calling
        // COM/Win32 so re-entrant destruction cannot invalidate a borrowed box.
        let controller = unsafe { &*(data as *const Keeper) }.controller.clone();
        let mut client = RECT::default();
        // SAFETY: a local out-pointer and the window receiving this WM_SIZE.
        if unsafe { GetClientRect(window, &mut client) } != 0 {
            let width = client.right - client.left;
            let height = client.bottom - client.top;
            // SAFETY: the controller belongs to this UI thread. Match Wry's
            // full-window bounds, including resizing its native container.
            unsafe {
                let _ = controller.SetBounds(windows::Win32::Foundation::RECT {
                    left: 0,
                    top: 0,
                    right: width,
                    bottom: height,
                });
                let mut container = Default::default();
                if controller.ParentWindow(&mut container).is_ok() {
                    SetWindowPos(
                        container.0 as HWND,
                        std::ptr::null_mut(),
                        0,
                        0,
                        width,
                        height,
                        SWP_ASYNCWINDOWPOS | SWP_NOACTIVATE | SWP_NOZORDER,
                    );
                }
            }
        }
    }
    // SAFETY: all messages continue through the existing subclass chain.
    unsafe { DefSubclassProc(window, message, wparam, lparam) }
}

#[cfg(test)]
#[path = "studio_resize_keeper_tests.rs"]
mod tests;
