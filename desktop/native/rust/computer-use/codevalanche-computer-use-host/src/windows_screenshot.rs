//! The model's screenshot of an approved Windows window: one frame captured
//! through Windows.Graphics.Capture, shrunk to the size the model APIs pass
//! through unchanged.

use std::sync::{Arc, Mutex};

use codevalanche_computer_use_protocol::{ComputerUseError, ComputerUseErrorCode};
use windows::Win32::Foundation::HWND;
use windows_capture::capture::{Context, GraphicsCaptureApiHandler};
use windows_capture::encoder::{ImageEncoder, ImageEncoderPixelFormat, ImageFormat};
use windows_capture::frame::Frame;
use windows_capture::graphics_capture_api::InternalCaptureControl;
use windows_capture::settings::{
    ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
    MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
};
use windows_capture::window::Window as CaptureWindow;

use crate::screenshot_pixels::downscale_rgba;
pub use crate::screenshot_pixels::{
    model_screenshot_size, MODEL_SCREENSHOT_MAX_EDGE, MODEL_SCREENSHOT_MAX_PIXELS,
};

pub(crate) struct CapturedWindow {
    pub(crate) png: Vec<u8>,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

struct OneFrameCapture {
    output: Arc<Mutex<Option<CapturedWindow>>>,
}

impl GraphicsCaptureApiHandler for OneFrameCapture {
    type Flags = Arc<Mutex<Option<CapturedWindow>>>;
    type Error = Box<dyn std::error::Error + Send + Sync>;

    fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        Ok(Self { output: ctx.flags })
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        capture_control: InternalCaptureControl,
    ) -> Result<(), Self::Error> {
        let frame_width = frame.width();
        let frame_height = frame.height();
        let buffer = frame.buffer()?;
        let mut packed = Vec::new();
        let bytes = buffer.as_nopadding_buffer(&mut packed);
        let (width, height) = model_screenshot_size(frame_width, frame_height);
        let encoder = ImageEncoder::new(ImageFormat::Png, ImageEncoderPixelFormat::Rgba8)?;
        let png = if (width, height) == (frame_width, frame_height) {
            encoder.encode(bytes, width, height)?
        } else {
            let scaled = downscale_rgba(bytes, frame_width, frame_height, width, height)?;
            encoder.encode(&scaled, width, height)?
        };
        *self
            .output
            .lock()
            .map_err(|_| "capture output lock poisoned")? =
            Some(CapturedWindow { png, width, height });
        capture_control.stop();
        Ok(())
    }
}

pub(crate) fn ensure_capture_not_private(hwnd: HWND) -> Result<(), ComputerUseError> {
    let mut affinity = 0;
    // The query is not supported on ordinary non-layered windows. WGC still
    // enforces OS capture exclusion; an affirmative private mark is refused
    // before capture so it cannot leave a capture waiting for a frame forever.
    let queried = unsafe {
        windows::Win32::UI::WindowsAndMessaging::GetWindowDisplayAffinity(hwnd, &mut affinity)
    };
    if queried.is_ok() && affinity != 0 {
        return Err(ComputerUseError::new(
            ComputerUseErrorCode::TargetDenied,
            "Computer Use refuses capture of a window marked private.",
            false,
        ));
    }
    Ok(())
}

pub(crate) fn capture_window(hwnd: HWND) -> Result<CapturedWindow, ComputerUseError> {
    ensure_capture_not_private(hwnd)?;
    let output = Arc::new(Mutex::new(None));
    let window = CaptureWindow::from_raw_hwnd(hwnd.0);
    if !window.is_valid() {
        return Err(ComputerUseError::new(
            ComputerUseErrorCode::CaptureFailed,
            "The approved Windows target is not capturable.",
            true,
        ));
    }
    let settings = Settings::new(
        window,
        CursorCaptureSettings::WithoutCursor,
        DrawBorderSettings::Default,
        SecondaryWindowSettings::Exclude,
        MinimumUpdateIntervalSettings::Default,
        DirtyRegionSettings::Default,
        ColorFormat::Rgba8,
        output.clone(),
    );
    OneFrameCapture::start(settings).map_err(|error| {
        ComputerUseError::new(
            ComputerUseErrorCode::CaptureFailed,
            format!("Windows window capture failed: {error}"),
            true,
        )
    })?;
    let captured = output
        .lock()
        .map_err(|_| {
            ComputerUseError::new(
                ComputerUseErrorCode::CaptureFailed,
                "Windows window capture output lock failed.",
                false,
            )
        })?
        .take()
        .ok_or_else(|| {
            ComputerUseError::new(
                ComputerUseErrorCode::CaptureFailed,
                "Windows window capture returned no frame.",
                true,
            )
        });
    ensure_capture_not_private(hwnd)?;
    captured
}

#[cfg(test)]
mod privacy_tests {
    use super::*;
    #[test]
    fn an_ordinary_window_is_not_rejected_as_private_when_affinity_query_is_unsupported() {
        unsafe {
            use windows::core::w;
            use windows::Win32::UI::WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_POPUP,
            };
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("STATIC"),
                w!("ordinary capture fixture"),
                WS_POPUP,
                0,
                0,
                100,
                100,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let result = ensure_capture_not_private(hwnd);
            let _ = DestroyWindow(hwnd);
            assert!(result.is_ok());
        }
    }
    #[test]
    fn a_window_marked_private_is_refused_before_starting_capture() {
        unsafe {
            use windows::core::w;
            use windows::Win32::UI::WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE,
                WS_EX_LAYERED, WS_POPUP,
            };
            let hwnd = CreateWindowExW(
                WS_EX_LAYERED,
                w!("STATIC"),
                w!("private capture fixture"),
                WS_POPUP,
                0,
                0,
                100,
                100,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE).unwrap();
            let result = capture_window(hwnd);
            let _ = DestroyWindow(hwnd);
            assert_eq!(
                result
                    .err()
                    .expect("a private window must not yield pixels")
                    .code,
                ComputerUseErrorCode::TargetDenied
            );
        }
    }
}
