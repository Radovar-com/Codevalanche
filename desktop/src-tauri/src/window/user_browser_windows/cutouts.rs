//! Openings in a tab's window, where the Studio's own layers lie over it.
//!
//! A tab is a child window over the Studio's page, so nothing the Studio draws
//! can cover it. Its window region leaves out each layer's place: the Studio
//! shows through there and takes the pointer, and the page stays live around it.

use serde::Deserialize;
use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller;
use windows_sys::Win32::Foundation::RECT;
use windows_sys::Win32::Graphics::Gdi::{
    CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, SetWindowRgn, RGN_DIFF, RGN_ERROR,
};
use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
use windows_sys::Win32::UI::WindowsAndMessaging::{GetClientRect, USER_DEFAULT_SCREEN_DPI};

use super::{capture::container_of, PageBounds, UserBrowserError};

/// One layer's place in the Studio page's CSS pixels.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Cutout {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    radius: u32,
}

/// An opening in the tab window's own physical pixels; `right` and `bottom` are exclusive.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Opening {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    /// The corner ellipse, as `CreateRoundRectRgn` takes it.
    diameter: i32,
}

/// `origin` is the tab's place in CSS pixels, `pixels` the physical pixels each one covers.
fn opening(cutout: Cutout, origin: (i32, i32), pixels: f64) -> Opening {
    let near = |edge: u32, origin: i32| (f64::from(edge) * pixels).floor() as i32 - (f64::from(origin) * pixels).round() as i32;
    let far = |edge: u32, origin: i32| (f64::from(edge) * pixels).ceil() as i32 - (f64::from(origin) * pixels).round() as i32;
    Opening {
        left: near(cutout.x, origin.0),
        top: near(cutout.y, origin.1),
        right: far(cutout.x.saturating_add(cutout.width), origin.0),
        bottom: far(cutout.y.saturating_add(cutout.height), origin.1),
        diameter: (f64::from(cutout.radius) * 2.0 * pixels).round() as i32,
    }
}

/// Opens the tab's window at `cutouts`; none makes it whole again. UI thread only.
pub(super) fn apply(controller: &ICoreWebView2Controller, cutouts: &[Cutout], place: PageBounds) -> Result<(), UserBrowserError> {
    let refused = |what: &str| UserBrowserError::WebView(format!("cutouts: {what}"));
    let container = container_of(controller).ok_or_else(|| refused("no window"))?;
    if cutouts.is_empty() {
        // SAFETY: our own child window on its UI thread; a null region removes the old one.
        unsafe { SetWindowRgn(container, std::ptr::null_mut(), 1) };
        return Ok(());
    }
    // SAFETY: a plain query on a live window.
    let dpi = unsafe { GetDpiForWindow(container) };
    let pixels = place.studio_zoom * f64::from(dpi) / f64::from(USER_DEFAULT_SCREEN_DPI);
    let mut client = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    // SAFETY: an out-pointer to a local; the regions are ours until `SetWindowRgn` takes `page`.
    unsafe {
        if GetClientRect(container, &mut client) == 0 {
            return Err(refused("no client area"));
        }
        let page = CreateRectRgn(0, 0, client.right, client.bottom);
        if page.is_null() {
            return Err(refused("no region"));
        }
        for cutout in cutouts {
            let Opening { left, top, right, bottom, diameter } = opening(*cutout, (place.bounds.x, place.bounds.y), pixels);
            // `CreateRoundRectRgn` leaves out its last row and column; a plain rectangle does not.
            let hole = if diameter > 0 {
                CreateRoundRectRgn(left, top, right + 1, bottom + 1, diameter, diameter)
            } else {
                CreateRectRgn(left, top, right, bottom)
            };
            let cut = !hole.is_null() && CombineRgn(page, page, hole, RGN_DIFF) != RGN_ERROR;
            if !hole.is_null() {
                DeleteObject(hole);
            }
            if !cut {
                DeleteObject(page);
                return Err(refused("not combined"));
            }
        }
        if SetWindowRgn(container, page, 1) == 0 {
            DeleteObject(page); // Only a region the window took belongs to it.
            return Err(refused("not set"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const MENU: Cutout = Cutout { x: 900, y: 41, width: 256, height: 420, radius: 12 };

    #[test]
    fn an_opening_is_the_layers_place_in_the_tabs_own_pixels() {
        assert_eq!(opening(MENU, (700, 80), 1.0), Opening { left: 200, top: -39, right: 456, bottom: 381, diameter: 24 });
        assert_eq!(opening(MENU, (700, 80), 1.5), Opening { left: 300, top: -59, right: 684, bottom: 572, diameter: 36 });
    }

    #[test]
    fn a_fraction_of_a_pixel_belongs_to_the_layer() {
        let odd = Cutout { x: 101, y: 101, width: 101, height: 101, radius: 0 };
        assert_eq!(opening(odd, (0, 0), 1.25), Opening { left: 126, top: 126, right: 253, bottom: 253, diameter: 0 });
    }
}
