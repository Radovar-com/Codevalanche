//! Capture a single committed page version through the same sandbox used for checks.
use super::{render, Engine, STANDARD};
use crate::window::user_browser_screenshot::png_dimensions;
use codevalanche_projects::{pages, ProjectsContext, ProjectsError, ProjectsResult};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::Cursor;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    action: String,
    expected_workspace_id: String,
    page_id: String,
    version: u32,
    width: u32,
    height: u32,
    #[serde(default)]
    scroll_x: f64,
    #[serde(default)]
    scroll_y: f64,
    theme: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Viewport {
    pub(super) width: u32,
    pub(super) height: u32,
    scroll_x: u32,
    scroll_y: u32,
    theme: String,
}

pub fn capture_page(ctx: &ProjectsContext, workspace: &str, body: &[u8]) -> ProjectsResult<Value> {
    let invalid = || {
        ProjectsError::new(
            400,
            "invalid_page_capture",
            "Choose a saved page version and a valid viewport.",
        )
    };
    let request: Request = serde_json::from_slice(body).map_err(|_| invalid())?;
    let theme = request.theme.unwrap_or_else(|| "light".into());
    if request.action != "capturePage"
        || request.expected_workspace_id != workspace
        || request.version == 0
        || !matches!(theme.as_str(), "light" | "dark")
        || ![request.width, request.height]
            .into_iter()
            .all(|n| (32..=2400).contains(&n))
        || ![request.scroll_x, request.scroll_y]
            .into_iter()
            .all(|n| (0.0..=1_000_000.0).contains(&n))
    {
        return Err(invalid());
    }
    let source = pages::read_version(ctx, workspace, &request.page_id, Some(request.version))?;
    let viewport = Viewport {
        width: request.width,
        height: request.height,
        scroll_x: request.scroll_x.round() as u32,
        scroll_y: request.scroll_y.round() as u32,
        theme,
    };
    let mut result = render(workspace, &source, false, Some(viewport))
        .map_err(|e| ProjectsError::new(503, "page_capture_unavailable", e))?;
    let Value::String(png) = result["png"].take() else {
        return Err(ProjectsError::new(
            503,
            "page_capture_unavailable",
            "The page could not be captured.",
        ));
    };
    use crate::native_route_extensions::artifacts::replies::{Flag, PageCapture};
    Ok(json!(PageCapture {
        ok: Flag,
        workspace_id: workspace.into(),
        page_id: request.page_id,
        version: request.version.into(),
        width: request.width.into(),
        height: request.height.into(),
        png,
    }))
}

impl Viewport {
    pub(super) fn exact_png(&self, image: Vec<u8>) -> Option<Value> {
        // Chromium's device has a 320 px minimum. Keep the actual iframe at
        // the requested size and remove only the unused right and bottom margins.
        let (width, height) = png_dimensions(&image)?;
        if (width, height) != (self.width.max(320), self.height.max(320))
            || image.len() > 24 * 1024 * 1024
        {
            return None;
        }
        let bytes = if (width, height) == (self.width, self.height) {
            image
        } else {
            let mut reader = png::Decoder::new(Cursor::new(&image)).read_info().ok()?;
            if reader.output_buffer_size() > width as usize * height as usize * 4 {
                return None;
            }
            let mut data = vec![0; reader.output_buffer_size()];
            let frame = reader.next_frame(&mut data).ok()?;
            if !matches!(frame.color_type, png::ColorType::Rgb | png::ColorType::Rgba)
                || frame.bit_depth != png::BitDepth::Eight
            {
                return None;
            }
            let stride = self.width as usize * frame.color_type.samples();
            let mut cropped = Vec::with_capacity(stride * self.height as usize);
            for row in data
                .chunks_exact(frame.line_size)
                .take(self.height as usize)
            {
                cropped.extend_from_slice(row.get(..stride)?);
            }
            let mut bytes = Vec::new();
            {
                let mut encoder = png::Encoder::new(&mut bytes, self.width, self.height);
                encoder.set_color(frame.color_type);
                encoder.set_depth(frame.bit_depth);
                encoder
                    .write_header()
                    .ok()?
                    .write_image_data(&cropped)
                    .ok()?;
            }
            bytes
        };
        Some(json!({"png":STANDARD.encode(bytes)}))
    }
}
