//! Unread conversation count on the running application's taskbar/Dock icon.
use std::sync::Arc;
use tauri::Manager;

pub type BadgeApplier = Arc<dyn Fn(u32) -> Result<(), ()> + Send + Sync>;

pub fn unavailable_applier() -> BadgeApplier {
    Arc::new(|_| Err(()))
}

pub fn badge_label(count: u32) -> String {
    if count > 99 {
        "99+".to_owned()
    } else {
        count.to_string()
    }
}

/// Render Segoe UI at high resolution, then area-sample its ink into the
/// taskbar image. Pixel glyphs become unreadable when Windows reduces 32 to 16px.
#[cfg(target_os = "windows")]
pub fn badge_pixels(count: u32) -> Result<Option<Vec<u8>>, ()> {
    use std::ptr::null_mut;
    use windows_sys::Win32::{Foundation::RECT, Graphics::Gdi::*};
    if count == 0 {
        return Ok(None);
    }
    const MASK_SIZE: usize = 256;
    struct Surface {
        dc: HDC,
        bitmap: HBITMAP,
        font: HFONT,
        old_bitmap: HGDIOBJ,
        old_font: HGDIOBJ,
    }
    impl Drop for Surface {
        fn drop(&mut self) {
            // SAFETY: Surface owns its GDI handles. Restore selected objects before
            // deleting the owned font/bitmap, then delete the owned DC; null/error
            // sentinels are excluded.
            unsafe {
                if !self.old_font.is_null() && self.old_font as isize != -1 {
                    SelectObject(self.dc, self.old_font);
                }
                if !self.old_bitmap.is_null() && self.old_bitmap as isize != -1 {
                    SelectObject(self.dc, self.old_bitmap);
                }
                if !self.font.is_null() {
                    DeleteObject(self.font);
                }
                if !self.bitmap.is_null() {
                    DeleteObject(self.bitmap);
                }
                if !self.dc.is_null() {
                    DeleteDC(self.dc);
                }
            }
        }
    }
    let label = badge_label(count);
    let mut surface = Surface {
        // SAFETY: A null source requests a new memory DC; Surface adopts and closes the
        // returned handle, and null is checked below.
        dc: unsafe { CreateCompatibleDC(null_mut()) },
        bitmap: null_mut(),
        font: null_mut(),
        old_bitmap: null_mut(),
        old_font: null_mut(),
    };
    if surface.dc.is_null() {
        return Err(());
    }
    let mut info: BITMAPINFO = BITMAPINFO::default();
    info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
    info.bmiHeader.biWidth = MASK_SIZE as i32;
    info.bmiHeader.biHeight = -(MASK_SIZE as i32);
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    let mut bits = null_mut();
    // SAFETY: The owned DC and initialized 256x256 32-bit BITMAPINFO stay live. Successful
    // DIB creation supplies the checked pixel allocation; font and text buffers outlive all
    // synchronous GDI calls.
    unsafe {
        surface.bitmap =
            CreateDIBSection(surface.dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        if surface.bitmap.is_null() || bits.is_null() {
            return Err(());
        }
        surface.old_bitmap = SelectObject(surface.dc, surface.bitmap);
        if surface.old_bitmap.is_null() || surface.old_bitmap as isize == -1 {
            return Err(());
        }
        std::ptr::write_bytes(bits as *mut u8, 0, MASK_SIZE * MASK_SIZE * 4);
        let face: Vec<u16> = "Segoe UI".encode_utf16().chain(Some(0)).collect();
        surface.font = CreateFontW(
            if label.len() == 1 {
                -192
            } else if label.len() == 2 {
                -128
            } else {
                -96
            },
            0,
            0,
            0,
            FW_SEMIBOLD as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET as u32,
            OUT_TT_PRECIS as u32,
            CLIP_DEFAULT_PRECIS as u32,
            ANTIALIASED_QUALITY as u32,
            DEFAULT_PITCH as u32,
            face.as_ptr(),
        );
        if surface.font.is_null() {
            return Err(());
        }
        surface.old_font = SelectObject(surface.dc, surface.font);
        if surface.old_font.is_null() || surface.old_font as isize == -1 {
            return Err(());
        }
        SetBkMode(surface.dc, TRANSPARENT as i32);
        SetTextColor(surface.dc, 0x00ff_ffff);
        let text: Vec<u16> = label.encode_utf16().collect();
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: MASK_SIZE as i32,
            bottom: MASK_SIZE as i32,
        };
        if DrawTextW(
            surface.dc,
            text.as_ptr(),
            text.len() as i32,
            &mut rect,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
        ) == 0
            || GdiFlush() == 0
        {
            return Err(());
        }
    }
    // The DIB is owned by surface and GDI has finished drawing before we read it.
    // SAFETY: CreateDIBSection supplied MASK_SIZE*MASK_SIZE*4 initialized bytes owned by
    // surface; GdiFlush completed writes and surface outlives this read-only slice.
    let mask = unsafe { std::slice::from_raw_parts(bits as *const u8, MASK_SIZE * MASK_SIZE * 4) };
    let (mut min_x, mut min_y, mut max_x, mut max_y) = (MASK_SIZE, MASK_SIZE, 0, 0);
    for y in 0..MASK_SIZE {
        for x in 0..MASK_SIZE {
            if mask[(y * MASK_SIZE + x) * 4] > 8 {
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
            }
        }
    }
    if min_x == MASK_SIZE {
        return Err(());
    }
    let ink_width = (max_x - min_x + 1) as f32;
    let ink_height = (max_y - min_y + 1) as f32;
    let scale = (24.0 / ink_width).min(20.0 / ink_height);
    let left = (32.0 - ink_width * scale) / 2.0;
    let top = (32.0 - ink_height * scale) / 2.0;
    let mut pixels = vec![0; 32 * 32 * 4];
    for y in 0..32 {
        for x in 0..32 {
            let mut coverage = 0.0;
            for dy in 0..4 {
                for dx in 0..4 {
                    let sx = (x as f32 + (dx as f32 + 0.5) / 4.0 - left) / scale;
                    let sy = (y as f32 + (dy as f32 + 0.5) / 4.0 - top) / scale;
                    if sx >= 0.0 && sy >= 0.0 && sx < ink_width && sy < ink_height {
                        coverage += mask
                            [((min_y + sy as usize) * MASK_SIZE + min_x + sx as usize) * 4]
                            as f32
                            / (255.0 * 16.0);
                    }
                }
            }
            let distance = ((x as f32 - 15.5).powi(2) + (y as f32 - 15.5).powi(2)).sqrt();
            let alpha = ((16.0 - distance).clamp(0.0, 1.0) * 255.0) as u8;
            let offset = (y * 32 + x) * 4;
            for (channel, background) in [36.0, 39.0, 43.0].iter().enumerate() {
                pixels[offset + channel] =
                    (background + (255.0 - background) * coverage).round() as u8;
            }
            pixels[offset + 3] = alpha;
        }
    }
    Ok(Some(pixels))
}

pub fn window_badge_applier(app: tauri::AppHandle, label: &'static str) -> BadgeApplier {
    Arc::new(move |count| {
        let window = app.get_webview_window(label).ok_or(())?;
        #[cfg(target_os = "windows")]
        return window
            .set_overlay_icon(
                badge_pixels(count)?.map(|pixels| tauri::image::Image::new_owned(pixels, 32, 32)),
            )
            .map_err(|_| ());
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return window
            .set_badge_count(if count == 0 {
                None
            } else {
                Some(i64::from(count))
            })
            .map_err(|_| ());
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            let _ = (window, count);
            Err(())
        }
    })
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;
    #[test]
    fn read_notifications_clear_the_overlay() {
        assert!(badge_pixels(0).unwrap().is_none());
    }
    #[test]
    fn counts_have_distinct_bounded_icons() {
        assert_ne!(badge_pixels(1), badge_pixels(2));
        assert_eq!(badge_pixels(2).unwrap().unwrap().len(), 32 * 32 * 4);
        assert_eq!(badge_label(99), "99");
        assert_eq!(badge_label(100), "99+");
        assert_eq!(badge_pixels(100), badge_pixels(u32::MAX));
    }
    #[test]
    fn numerals_are_large_and_antialiased_at_taskbar_size() {
        let pixels = badge_pixels(2).unwrap().unwrap();
        let rows: Vec<usize> = pixels
            .chunks_exact(4)
            .enumerate()
            .filter(|(_, pixel)| pixel[0] > 180 && pixel[3] > 200)
            .map(|(index, _)| index / 32)
            .collect();
        assert!(rows.iter().max().unwrap() - rows.iter().min().unwrap() + 1 >= 18);
        assert!(pixels
            .chunks_exact(4)
            .any(|p| p[3] == 255 && p[0] > 60 && p[0] < 240));
    }
    #[test]
    fn the_host_accepts_counts_only_and_bounds_renderer_input() {
        use crate::commands::platform::validate_request;
        use serde_json::json;
        for count in [0, 1, 99, 1_000_000] {
            assert!(validate_request("appIcon.setBadge", &json!({"count":count})).is_ok());
        }
        for request in [
            json!({"count":-1}),
            json!({"count":1.2}),
            json!({"count":"2"}),
            json!({"count":1_000_001}),
            json!({"count":2,"path":"other.ico"}),
        ] {
            assert!(validate_request("appIcon.setBadge", &request).is_err());
        }
    }
}
