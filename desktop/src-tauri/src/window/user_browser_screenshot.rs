//! Lot E — E5 (Q89): the agent's picture of a browser tab, bounded before it
//! leaves the shell.
//!
//! `CapturePreview` hands back a PNG at the tab's physical size: a Browser
//! panel stretched across a 4K screen at 200 % is 3,000+ pixels wide and
//! several megabytes. The picture goes to the model (Codex dynamic-tool
//! `inputImage`, Claude Code MCP `image`), so it is bounded here, once, on a
//! worker thread:
//!
//!  - at most [`SCREENSHOT_MAX_EDGE`] pixels on its longest side. Current
//!    Claude models read up to 2,576 px, but an image at that size costs about
//!    three times the image tokens of one at 1,568 px, and models before Opus
//!    4.7 / Sonnet 5 scale anything larger down to 1,568 anyway; a page check
//!    loses nothing at this size;
//!  - at most [`SCREENSHOT_MAX_BYTES`] of PNG (the integrator's budget).
//!
//! A capture already inside both bounds leaves byte for byte (only its header
//! is read). Anything else is decoded, scaled down by area averaging (every
//! source pixel counts, so text stays legible), laid on white where it was
//! transparent, and encoded again as an RGB PNG; a picture still over the byte
//! budget is scaled down once more, a few times at most, and otherwise refused.
//! Nothing here touches WebView2, so all of it is tested without one.

use std::io::Cursor;

/// The longest side the model receives, in pixels.
pub const SCREENSHOT_MAX_EDGE: u32 = 1568;
/// The largest PNG the model receives: 1.5 MiB.
pub const SCREENSHOT_MAX_BYTES: usize = 1_572_864;
/// How many times a picture over the byte budget is scaled down again.
const MAX_SCALE_PASSES: usize = 4;
/// The most a capture may take once decoded (RGBA, 8 bits): a 64-megapixel
/// frame is far beyond any screen; a header that claims more is refused
/// before anything is allocated for it.
const MAX_DECODED_BYTES: usize = 256 * 1024 * 1024;

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// What leaves the shell: the PNG the model reads and its size.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoundedScreenshot {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// The capture's own size, before any scaling.
    pub source_width: u32,
    pub source_height: u32,
}

impl BoundedScreenshot {
    pub fn scaled(&self) -> bool {
        self.width != self.source_width || self.height != self.source_height
    }
}

/// The width and height a PNG's header declares, or `None` for bytes that are
/// not a PNG.
pub fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || bytes[..8] != PNG_SIGNATURE || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
    let height = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
    (width > 0 && height > 0).then_some((width, height))
}

/// Bound one capture. Errors are the stable codes the agent reads.
pub fn bound_screenshot_png(
    bytes: &[u8],
    max_edge: u32,
    max_bytes: usize,
) -> Result<BoundedScreenshot, &'static str> {
    if max_edge == 0 {
        return Err("user_browser_agent_screenshot_too_large");
    }
    let (source_width, source_height) =
        png_dimensions(bytes).ok_or("user_browser_agent_screenshot_failed")?;
    if source_width.max(source_height) <= max_edge && bytes.len() <= max_bytes {
        return Ok(BoundedScreenshot {
            png: bytes.to_vec(),
            width: source_width,
            height: source_height,
            source_width,
            source_height,
        });
    }
    let (width, height, rgb) = decode_to_rgb(bytes)?;
    let mut edge = max_edge.min(width.max(height));
    for _ in 0..MAX_SCALE_PASSES {
        let (target_width, target_height) = fit_within(width, height, edge);
        let scaled = if (target_width, target_height) == (width, height) {
            rgb.clone()
        } else {
            resize_area(&rgb, width as usize, height as usize, target_width as usize, target_height as usize)
        };
        let png = encode_rgb_png(&scaled, target_width, target_height)?;
        if png.len() <= max_bytes {
            return Ok(BoundedScreenshot {
                png,
                width: target_width,
                height: target_height,
                source_width,
                source_height,
            });
        }
        edge = ((edge as u64 * 3) / 4).max(1) as u32;
    }
    Err("user_browser_agent_screenshot_too_large")
}

/// The largest size with the same shape whose longest side is `edge`.
fn fit_within(width: u32, height: u32, edge: u32) -> (u32, u32) {
    let longest = width.max(height);
    if longest <= edge {
        return (width, height);
    }
    let scale = edge as f64 / longest as f64;
    let scaled = |side: u32| ((side as f64 * scale).round() as u32).clamp(1, edge);
    (scaled(width), scaled(height))
}

fn decode_to_rgb(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), &'static str> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    decoder.set_limits(png::Limits {
        bytes: MAX_DECODED_BYTES,
    });
    let mut reader = decoder
        .read_info()
        .map_err(|_| "user_browser_agent_screenshot_failed")?;
    let size = reader.output_buffer_size();
    if size == 0 || size > MAX_DECODED_BYTES {
        return Err("user_browser_agent_screenshot_too_large");
    }
    let mut buffer = vec![0u8; size];
    let frame = reader
        .next_frame(&mut buffer)
        .map_err(|_| "user_browser_agent_screenshot_failed")?;
    let (width, height) = (frame.width, frame.height);
    let pixels = width as usize * height as usize;
    let channels = match frame.color_type {
        png::ColorType::Grayscale => 1,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        // `normalize_to_color8` expands palettes; anything else is not a capture.
        png::ColorType::Indexed => return Err("user_browser_agent_screenshot_failed"),
    };
    if frame.bit_depth != png::BitDepth::Eight || frame.line_size != width as usize * channels {
        return Err("user_browser_agent_screenshot_failed");
    }
    let data = &buffer[..pixels * channels];
    let mut rgb = Vec::with_capacity(pixels * 3);
    // Transparent parts are laid on white: what the page shows on a blank page.
    let on_white = |value: u8, alpha: u8| -> u8 {
        ((value as u32 * alpha as u32 + 255 * (255 - alpha as u32) + 127) / 255) as u8
    };
    for pixel in data.chunks_exact(channels) {
        match channels {
            1 => rgb.extend_from_slice(&[pixel[0], pixel[0], pixel[0]]),
            2 => {
                let gray = on_white(pixel[0], pixel[1]);
                rgb.extend_from_slice(&[gray, gray, gray]);
            }
            3 => rgb.extend_from_slice(pixel),
            _ => rgb.extend_from_slice(&[
                on_white(pixel[0], pixel[3]),
                on_white(pixel[1], pixel[3]),
                on_white(pixel[2], pixel[3]),
            ]),
        }
    }
    Ok((width, height, rgb))
}

/// For each destination index, the source indexes it covers and how much of
/// each (the weights of one destination index add up to 1).
fn area_weights(source: usize, destination: usize) -> Vec<Vec<(usize, f32)>> {
    let scale = source as f64 / destination as f64;
    (0..destination)
        .map(|index| {
            let start = index as f64 * scale;
            let end = start + scale;
            let mut weights = Vec::new();
            let mut cell = start.floor() as usize;
            while (cell as f64) < end && cell < source {
                let covered = end.min((cell + 1) as f64) - start.max(cell as f64);
                if covered > 0.0 {
                    weights.push((cell, (covered / scale) as f32));
                }
                cell += 1;
            }
            weights
        })
        .collect()
}

/// Area-average an RGB image down to `destination_width` × `destination_height`.
fn resize_area(
    source: &[u8],
    source_width: usize,
    source_height: usize,
    destination_width: usize,
    destination_height: usize,
) -> Vec<u8> {
    let columns = area_weights(source_width, destination_width);
    let rows = area_weights(source_height, destination_height);
    let mut horizontal = vec![0f32; source_height * destination_width * 3];
    for y in 0..source_height {
        let row = &source[y * source_width * 3..(y + 1) * source_width * 3];
        for (x, weights) in columns.iter().enumerate() {
            let mut sum = [0f32; 3];
            for &(column, weight) in weights {
                for channel in 0..3 {
                    sum[channel] += row[column * 3 + channel] as f32 * weight;
                }
            }
            let at = (y * destination_width + x) * 3;
            horizontal[at..at + 3].copy_from_slice(&sum);
        }
    }
    let mut destination = vec![0u8; destination_width * destination_height * 3];
    for (y, weights) in rows.iter().enumerate() {
        for x in 0..destination_width {
            let mut sum = [0f32; 3];
            for &(row, weight) in weights {
                let at = (row * destination_width + x) * 3;
                for channel in 0..3 {
                    sum[channel] += horizontal[at + channel] * weight;
                }
            }
            let at = (y * destination_width + x) * 3;
            for channel in 0..3 {
                destination[at + channel] = sum[channel].round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    destination
}

fn encode_rgb_png(rgb: &[u8], width: u32, height: u32) -> Result<Vec<u8>, &'static str> {
    let mut png = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Default);
        let mut writer = encoder
            .write_header()
            .map_err(|_| "user_browser_agent_screenshot_failed")?;
        writer
            .write_image_data(rgb)
            .map_err(|_| "user_browser_agent_screenshot_failed")?;
        writer
            .finish()
            .map_err(|_| "user_browser_agent_screenshot_failed")?;
    }
    Ok(png)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_edge_budget_is_refused_without_panicking() {
        let capture = encode(2, 2, png::ColorType::Rgb, |_, _| vec![10, 20, 30]);
        assert_eq!(bound_screenshot_png(&capture, 0, SCREENSHOT_MAX_BYTES),
            Err("user_browser_agent_screenshot_too_large"));
    }

    fn encode(width: u32, height: u32, color: png::ColorType, pixel: impl Fn(u32, u32) -> Vec<u8>) -> Vec<u8> {
        let mut data = Vec::new();
        for y in 0..height {
            for x in 0..width {
                data.extend(pixel(x, y));
            }
        }
        let mut png = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut png, width, height);
            encoder.set_color(color);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().expect("header");
            writer.write_image_data(&data).expect("data");
            writer.finish().expect("finish");
        }
        png
    }

    fn decode(png: &[u8]) -> (u32, u32, Vec<u8>) {
        decode_to_rgb(png).expect("a PNG the model can read")
    }

    /// A deterministic noise that no deflate can shrink much.
    fn noise(x: u32, y: u32) -> Vec<u8> {
        let mut state = (x as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ (y as u64).wrapping_mul(0xC2B2_AE3D_27D4_EB4F);
        state ^= state >> 29;
        state = state.wrapping_mul(0xBF58_476D_1CE4_E5B9);
        state ^= state >> 32;
        vec![state as u8, (state >> 8) as u8, (state >> 16) as u8]
    }

    #[test]
    fn a_capture_within_bounds_leaves_the_shell_byte_for_byte() {
        let capture = encode(1200, 800, png::ColorType::Rgba, |x, y| vec![(x % 256) as u8, (y % 256) as u8, 40, 255]);
        let bounded = bound_screenshot_png(&capture, SCREENSHOT_MAX_EDGE, SCREENSHOT_MAX_BYTES).expect("bounded");
        assert_eq!(bounded.png, capture, "a capture inside both bounds is not re-encoded");
        assert_eq!((bounded.width, bounded.height), (1200, 800));
        assert!(!bounded.scaled());
    }

    #[test]
    fn a_wide_capture_is_scaled_to_1568_on_its_longest_side_and_stays_a_png() {
        // Left half dark blue, right half white: the halves must survive the scaling.
        let capture = encode(3200, 1800, png::ColorType::Rgba, |x, _| {
            if x < 1600 { vec![10, 20, 120, 255] } else { vec![255, 255, 255, 255] }
        });
        let bounded = bound_screenshot_png(&capture, SCREENSHOT_MAX_EDGE, SCREENSHOT_MAX_BYTES).expect("bounded");
        assert_eq!(bounded.width, 1568);
        assert!((881..=883).contains(&bounded.height), "height {}", bounded.height);
        assert_eq!((bounded.source_width, bounded.source_height), (3200, 1800));
        assert!(bounded.scaled());
        assert!(bounded.png.len() <= SCREENSHOT_MAX_BYTES);
        assert_eq!(png_dimensions(&bounded.png), Some((bounded.width, bounded.height)));
        let (width, _, rgb) = decode(&bounded.png);
        let at = |x: usize, y: usize| &rgb[(y * width as usize + x) * 3..(y * width as usize + x) * 3 + 3];
        assert_eq!(at(10, 400), &[10, 20, 120]);
        assert_eq!(at(1500, 400), &[255, 255, 255]);
    }

    #[test]
    fn a_tall_capture_is_bounded_on_its_height_and_transparency_is_laid_on_white() {
        let capture = encode(900, 2400, png::ColorType::Rgba, |_, _| vec![0, 0, 0, 0]);
        let bounded = bound_screenshot_png(&capture, SCREENSHOT_MAX_EDGE, SCREENSHOT_MAX_BYTES).expect("bounded");
        assert_eq!(bounded.height, 1568);
        assert!((587..=589).contains(&bounded.width), "width {}", bounded.width);
        let (_, _, rgb) = decode(&bounded.png);
        assert!(rgb.iter().all(|&value| value == 255), "a transparent page reads as white");
    }

    #[test]
    fn a_capture_too_heavy_for_the_budget_is_scaled_until_it_fits_or_refused() {
        // 1500×1500 of noise is ~6.7 MB of PNG: inside the edge, over the budget.
        let capture = encode(1500, 1500, png::ColorType::Rgb, noise);
        assert!(capture.len() > SCREENSHOT_MAX_BYTES, "the fixture must start over the budget");
        let bounded = bound_screenshot_png(&capture, SCREENSHOT_MAX_EDGE, SCREENSHOT_MAX_BYTES).expect("scaled to fit");
        assert!(bounded.png.len() <= SCREENSHOT_MAX_BYTES, "{} bytes", bounded.png.len());
        assert!(bounded.width < 1500 && bounded.width == bounded.height);
        assert_eq!(png_dimensions(&bounded.png), Some((bounded.width, bounded.height)));

        assert_eq!(
            bound_screenshot_png(&capture, SCREENSHOT_MAX_EDGE, 1024),
            Err("user_browser_agent_screenshot_too_large"),
            "a budget no scaling can meet is refused, never answered with an oversized picture"
        );
    }

    #[test]
    fn bytes_that_are_not_a_png_or_claim_an_absurd_size_are_refused_without_allocating() {
        for garbage in [&b""[..], &b"not a png at all, just text"[..], &[0x89, b'P', b'N', b'G'][..]] {
            assert_eq!(png_dimensions(garbage), None);
            assert_eq!(
                bound_screenshot_png(garbage, SCREENSHOT_MAX_EDGE, SCREENSHOT_MAX_BYTES),
                Err("user_browser_agent_screenshot_failed")
            );
        }
        // A real header that claims 100 000 × 100 000 pixels (40 GB decoded).
        let mut hostile = encode(2, 2, png::ColorType::Rgb, |_, _| vec![1, 2, 3]);
        hostile[16..20].copy_from_slice(&100_000u32.to_be_bytes());
        hostile[20..24].copy_from_slice(&100_000u32.to_be_bytes());
        assert_eq!(png_dimensions(&hostile), Some((100_000, 100_000)));
        assert!(bound_screenshot_png(&hostile, SCREENSHOT_MAX_EDGE, SCREENSHOT_MAX_BYTES).is_err());
    }

    #[test]
    fn area_weights_cover_every_source_pixel_exactly_once() {
        for (source, destination) in [(3200usize, 1568usize), (1568, 1568), (7, 3), (10, 1)] {
            let weights = area_weights(source, destination);
            assert_eq!(weights.len(), destination);
            let mut coverage = vec![0f64; source];
            for cells in &weights {
                let total: f32 = cells.iter().map(|&(_, weight)| weight).sum();
                assert!((total - 1.0).abs() < 1e-4, "{source}->{destination}: {total}");
                for &(cell, weight) in cells {
                    coverage[cell] += weight as f64 * source as f64 / destination as f64;
                }
            }
            assert!(coverage.iter().all(|&value| (value - 1.0).abs() < 1e-3), "{source}->{destination}");
        }
    }
}
