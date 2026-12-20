//! The complete fixed frame response; model-authored documents stay in the browser.
use serde_json::{json, Value};
pub fn handle() -> Value {
    frame_response(include_str!("desktop_visual_frame.html"))
}

pub(crate) fn frame_response(body: &'static str) -> Value {
    json!({"body": body, "headers": {"Cache-Control":"no-store","Content-Security-Policy":"default-src 'none'; script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data: blob: https:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts","Content-Type":"text/html; charset=utf-8","Cross-Origin-Resource-Policy":"same-origin","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff"}})
}
