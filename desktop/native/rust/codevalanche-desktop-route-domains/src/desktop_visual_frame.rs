//! The complete fixed frame response; model-authored documents stay in the browser.
use serde_json::{json, Value};

const PAGE_SOURCE_BYTES: usize = 2 * 1024 * 1024;
const PAGE_CONNECT: &str = "cv-page-connect";
const PAGE_READY: &str = "cv-page-ready";

pub(crate) fn page() -> Value {
    frame_response(
        include_str!("desktop_page_frame.html")
            .replace("__PAGE_SOURCE_BYTES__", &PAGE_SOURCE_BYTES.to_string())
            .replace("__PAGE_CONNECT__", PAGE_CONNECT)
            .replace("__PAGE_READY__", PAGE_READY),
    )
}

const VISUAL_DOCUMENT_CHARS: usize = 270_336;
const VISUAL_RENDER: &str = "cv-visual-render";

pub fn handle() -> Value {
    frame_response(
        include_str!("desktop_visual_frame.html")
            .replace("__VISUAL_DOCUMENT_CHARS__", &VISUAL_DOCUMENT_CHARS.to_string())
            .replace("__VISUAL_RENDER__", VISUAL_RENDER),
    )
}

/// Without its headers a frame has no policy, so it is not sent at all.
fn frame_response(body: String) -> Value {
    serde_json::from_str::<Value>(include_str!("desktop_frame_headers.json"))
        .map_or_else(|_| json!({ "body": "", "headers": {} }), |headers| json!({ "body": body, "headers": headers }))
}
