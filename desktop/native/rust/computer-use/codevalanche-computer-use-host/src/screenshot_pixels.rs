//! Platform-independent validation and resizing of packed RGBA capture frames.
use codevalanche_computer_use_protocol::{ComputerUseError, ComputerUseErrorCode};

/// The longest edge of the screenshot the model is shown.
///
/// Model APIs shrink a larger image themselves before the model sees it, and
/// the model then answers in the SHRUNKEN image's pixels while the host maps
/// them as full-size pixels: on a large or high-DPI window every click landed
/// short and to the left. The host shrinks the image itself, to a size the APIs
/// pass through unchanged (Anthropic documents 1568 px on the long edge and
/// about 1.15 megapixels), and maps the model's coordinates back exactly once
/// through the same ratio (`WindowCoordinateSpace::model_to_screen`).
pub const MODEL_SCREENSHOT_MAX_EDGE: u32 = 1568;
/// The pixel budget of the screenshot the model is shown. See above.
pub const MODEL_SCREENSHOT_MAX_PIXELS: u64 = 1_150_000;

/// The size of the screenshot the model is shown for a window captured at
/// `width` x `height` physical pixels: unchanged when it already fits, else
/// scaled down uniformly (never up) to fit both the edge and the pixel budget.
#[expect(
    clippy::cast_possible_truncation,
    reason = "Floor deliberately rounds pixels down; the scale is <= 1 and both source extents are u32."
)]
pub fn model_screenshot_size(width: u32, height: u32) -> (u32, u32) {
    if width == 0 || height == 0 {
        return (width, height);
    }
    let w = f64::from(width);
    let h = f64::from(height);
    let edge_scale = f64::from(MODEL_SCREENSHOT_MAX_EDGE) / w.max(h);
    let pixel_scale = (MODEL_SCREENSHOT_MAX_PIXELS as f64 / (w * h)).sqrt();
    let scale = edge_scale.min(pixel_scale);
    if scale >= 1.0 {
        return (width, height);
    }
    (
        ((w * scale).floor() as u32).max(1),
        ((h * scale).floor() as u32).max(1),
    )
}

/// Box-filter an RGBA8 frame down to `dw` x `dh`. Every output pixel is the
/// average of the source pixels it covers, so text stays legible instead of
/// being decimated.
pub(crate) fn downscale_rgba(
    source: &[u8],
    sw: u32,
    sh: u32,
    dw: u32,
    dh: u32,
) -> Result<Vec<u8>, ComputerUseError> {
    let invalid = || {
        ComputerUseError::new(
            ComputerUseErrorCode::CaptureFailed,
            "The captured RGBA frame has invalid dimensions or pixel data.",
            true,
        )
    };
    if sw == 0 || sh == 0 || dw == 0 || dh == 0 || dw > sw || dh > sh {
        return Err(invalid());
    }
    let source_width = usize::try_from(sw).map_err(|_| invalid())?;
    let source_height = usize::try_from(sh).map_err(|_| invalid())?;
    let output_width = usize::try_from(dw).map_err(|_| invalid())?;
    let output_height = usize::try_from(dh).map_err(|_| invalid())?;
    let frame_bytes = |width: usize, height: usize| {
        width
            .checked_mul(height)
            .and_then(|pixels| pixels.checked_mul(4))
            .ok_or_else(invalid)
    };
    if source.len() != frame_bytes(source_width, source_height)? {
        return Err(invalid());
    }
    let mut output = Vec::new();
    output
        .try_reserve_exact(frame_bytes(output_width, output_height)?)
        .map_err(|_| invalid())?;
    // Widen before multiplication: source and destination dimensions are u32,
    // while a 32-bit host's usize cannot hold all intermediate products.
    let boundary = |index: u32, extent: u32, destination: u32| {
        usize::try_from(u64::from(index) * u64::from(extent) / u64::from(destination))
            .map_err(|_| invalid())
    };
    for y in 0..dh {
        let y0 = boundary(y, sh, dh)?;
        let y1 = boundary(y + 1, sh, dh)?;
        for x in 0..dw {
            let x0 = boundary(x, sw, dw)?;
            let x1 = boundary(x + 1, sw, dw)?;
            // u32 sums overflow on an all-white 4105 x 4105 frame. u128 also
            // covers the full product of both u32 dimensions and 255.
            let mut sum = [0u128; 4];
            let count = (y1 - y0) as u128 * (x1 - x0) as u128;
            for row in y0..y1 {
                let start = (row * source_width + x0) * 4;
                let end = (row * source_width + x1) * 4;
                for pixel in source.get(start..end).ok_or_else(invalid)?.chunks_exact(4) {
                    for (total, channel) in sum.iter_mut().zip(pixel) {
                        *total += u128::from(*channel);
                    }
                }
            }
            for total in sum {
                let average = (total + count / 2).checked_div(count).ok_or_else(invalid)?;
                output.push(u8::try_from(average).map_err(|_| invalid())?);
            }
        }
    }
    Ok(output)
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
mod tests {
    use super::*;

    #[test]
    fn downscale_bright_large_frame_preserves_channel_values() {
        let source = vec![255; 4105 * 4105 * 4];
        assert_eq!(
            downscale_rgba(&source, 4105, 4105, 1, 1).expect("valid packed frame"),
            [255; 4]
        );
    }

    #[test]
    fn downscale_rejects_truncated_source_frame() {
        assert!(downscale_rgba(&[1, 2, 3], 1, 1, 1, 1).is_err());
    }

    #[test]
    fn downscale_rejects_empty_or_upscaled_geometry() {
        for (sw, sh, dw, dh) in [
            (0, 1, 1, 1),
            (1, 0, 1, 1),
            (1, 1, 0, 1),
            (1, 1, 1, 0),
            (1, 1, 2, 1),
            (1, 1, 1, 2),
        ] {
            assert!(
                downscale_rgba(&[255; 4], sw, sh, dw, dh).is_err(),
                "{sw}x{sh} -> {dw}x{dh}"
            );
        }
    }

    #[test]
    fn model_size_stays_within_the_encoder_budget() {
        for (width, height) in [
            (0, 100),
            (100, 0),
            (1920, 1080),
            (u32::MAX, u32::MAX),
            (64, 32),
        ] {
            let (dw, dh) = model_screenshot_size(width, height);
            assert!(dw <= width && dh <= height);
            assert!(dw.max(dh) <= MODEL_SCREENSHOT_MAX_EDGE || width == 0 || height == 0);
            assert!(u64::from(dw) * u64::from(dh) <= MODEL_SCREENSHOT_MAX_PIXELS);
        }
    }

    #[test]
    fn downscale_averages_the_full_source_area() {
        assert_eq!(
            downscale_rgba(&[0, 100, 200, 255, 100, 200, 0, 255], 2, 1, 1, 1)
                .expect("valid packed frame"),
            [50, 150, 100, 255]
        );
    }
}
