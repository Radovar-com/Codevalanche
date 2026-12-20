//! In-process local host metadata, called after native session admission.
pub mod local_servers;
pub mod sandbox;

pub(crate) fn js_whitespace(c: char) -> bool {
    matches!(c as u32,0x0009..=0x000d|0x0020|0x00a0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff)
}
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(js_whitespace)
}

#[derive(Debug)]
pub struct HttpReply {
    pub status: u16,
    /// Inspection projection. JSON with lone UTF-16 units has no serde Value
    /// equivalent; use body_bytes() as the authoritative HTTP body.
    pub body: serde_json::Value,
    encoded_body: String,
}
impl HttpReply {
    pub fn json(status: u16, body: serde_json::Value) -> Self {
        let encoded_body = body.to_string();
        Self {
            status,
            body,
            encoded_body,
        }
    }
    pub fn raw_json(status: u16, encoded_body: String) -> Self {
        let body = serde_json::from_str(&encoded_body).unwrap_or(serde_json::Value::Null);
        Self {
            status,
            body,
            encoded_body,
        }
    }
    pub fn body_bytes(&self) -> &[u8] {
        self.encoded_body.as_bytes()
    }
    pub fn body_json(&self) -> Result<serde_json::Value, serde_json::Error> {
        serde_json::from_str(&self.encoded_body)
    }
}
