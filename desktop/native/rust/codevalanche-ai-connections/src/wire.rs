//! Raw HTTP decoding after the existing 131 path/session admission.
use crate::{routes, Request, Response};
use serde_json::{json, Value};
use std::collections::BTreeMap;
/// Path and method have already passed 131 admission. `raw_query` excludes the
/// leading question mark. Header pairs retain their original arrival order.
/// No credentials, body bytes or response contents implement Debug here.
pub struct WireRequest<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub raw_query: &'a str,
    pub headers: &'a [(&'a str, &'a str)],
    pub body: &'a [u8],
}
pub enum DecodeError {
    NotOwned,
    Response(Response),
}
impl std::fmt::Debug for DecodeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotOwned => formatter.write_str("NotOwned"),
            Self::Response(response) => formatter
                .debug_struct("Response")
                .field("status", &response.status)
                .finish(),
        }
    }
}
/// Existing raw-byte limits, for 131 to bound a body-consuming network read.
/// GET/HEAD and unsupported methods do not consume a body; use `reads_body` first.
pub fn body_limit(path: &str) -> Option<usize> {
    match routes::lookup(path)?.path {
        "/api/codevalanche-desktop/plugins" => Some(1048576),
        "/api/codevalanche-desktop/supabase" => Some(4096),
        _ => None,
    }
}
pub fn reads_body(path: &str, method: &str) -> bool {
    routes::lookup(path).is_some_and(|route| {
        route.methods.contains(&method)
            && !matches!(method, "GET" | "HEAD")
            && route.path != "/api/codevalanche-desktop/providers/qualification"
    })
}
fn response(status: u16, body: Value, no_store: bool) -> DecodeError {
    let mut headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
    if no_store {
        headers.insert("cache-control".into(), "no-store".into());
    }
    let bytes = crate::json_compat::to_vec(&body).expect("static refusal JSON");
    crate::json_compat::drop_iterative(body);
    DecodeError::Response(Response {
        status,
        headers,
        body: bytes,
    })
}
fn malformed(error: &str, issues: bool, status: u16, no_store: bool) -> DecodeError {
    let mut body = json!({"ok":false,"error":error});
    if issues {
        body["issues"] =
            json!([{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]);
    }
    response(status, body, no_store)
}
fn normalized_headers(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    let mut headers = BTreeMap::<String, String>::new();
    for (name, value) in pairs {
        let name = name.to_ascii_lowercase();
        let value = value.trim_matches([' ', '\t', '\r', '\n']);
        headers
            .entry(name.clone())
            .and_modify(|old| {
                old.push_str(if name == "cookie" { "; " } else { ", " });
                old.push_str(value);
            })
            .or_insert_with(|| value.into());
    }
    headers
}
fn query(path: &str, raw: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    // Match the original Request URL/URLSearchParams decoding, including plus,
    // malformed percent/UTF-8 replacement and a URL fragment ending the query.
    if let Ok(url) = url::Url::parse(&format!("https://wire.invalid/?{raw}")) {
        for (key, value) in url.query_pairs() {
            // searchParamsInput uses a normal JS object. Assigning a primitive
            // __proto__ to that object does not create an own query property.
            if key == "__proto__"
                && matches!(
                    path,
                    "/api/codevalanche-desktop/plugins"
                        | "/api/codevalanche-desktop/models"
                        | "/api/codevalanche-desktop/image-proxy"
                        | "/api/codevalanche-desktop/local-ai/browse"
                        | "/api/codevalanche-desktop/providers/inventory"
                        | "/api/codevalanche-desktop/providers/qualification/updates/active"
                )
            {
                continue;
            }
            out.entry(key.into_owned())
                .or_insert_with(|| value.into_owned());
        }
    }
    out
}
pub(crate) fn number(value: &str) -> f64 {
    let value = crate::trim_ecma(value);
    if value.is_empty() {
        return 0.0;
    }
    if matches!(value, "Infinity" | "+Infinity") {
        return f64::INFINITY;
    }
    if value == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0b", 2),
        ("0B", 2),
        ("0o", 8),
        ("0O", 8),
    ] {
        if let Some(digits) = value.strip_prefix(prefix) {
            if digits.is_empty() {
                return f64::NAN;
            }
            let mut out = 0.0;
            for digit in digits.chars() {
                let Some(digit) = digit.to_digit(radix) else {
                    return f64::NAN;
                };
                out = out * f64::from(radix) + f64::from(digit);
            }
            return out;
        }
    }
    if value
        .bytes()
        .any(|byte| !b"0123456789.eE+-".contains(&byte))
    {
        return f64::NAN;
    }
    value.parse().unwrap_or(f64::NAN)
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidJson;
enum JsonFrame {
    Array(Vec<Value>),
    Object(serde_json::Map<String, Value>, Option<String>),
}
#[derive(Default)]
struct JsonBuild {
    frames: Vec<JsonFrame>,
    result: Option<Value>,
}
impl Drop for JsonBuild {
    fn drop(&mut self) {
        // A malformed document may have completed a very deep subtree before
        // its syntax error. Refusing it must not recurse through Value::drop.
        let mut pending = Vec::new();
        if let Some(value) = self.result.take() {
            pending.push(value);
        }
        for frame in self.frames.drain(..) {
            match frame {
                JsonFrame::Array(values) => pending.extend(values),
                JsonFrame::Object(values, _) => pending.extend(values.into_values()),
            }
        }
        while let Some(value) = pending.pop() {
            match value {
                Value::Array(values) => pending.extend(values),
                Value::Object(values) => pending.extend(values.into_values()),
                _ => (),
            }
        }
    }
}
#[derive(Clone, Copy)]
enum JsonNeed {
    Value,
    ArrayFirst,
    ArrayComma,
    ObjectFirst,
    ObjectKey,
    ObjectColon,
    ObjectComma,
    Done,
}
struct JsonGrammar<'a> {
    text: &'a str,
    at: usize,
}
impl JsonGrammar<'_> {
    fn whitespace(&mut self) {
        while self
            .text
            .as_bytes()
            .get(self.at)
            .is_some_and(|b| b" \t\r\n".contains(b))
        {
            self.at += 1;
        }
    }
    fn byte(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }
    fn string(&mut self) -> Result<String, InvalidJson> {
        if self.byte() != Some(b'"') {
            return Err(InvalidJson);
        }
        let start = self.at;
        self.at += 1;
        while let Some(byte) = self.byte() {
            match byte {
                b'"' => {
                    self.at += 1;
                    return serde_json::from_str::<String>(&self.text[start..self.at])
                        .map_err(|_| InvalidJson);
                }
                b'\\' => {
                    self.at += 1;
                    if self.byte().is_none() {
                        return Err(InvalidJson);
                    }
                    self.at += 1;
                }
                _ => self.at += 1,
            }
        }
        Err(InvalidJson)
    }
    fn number(&mut self) -> Result<Value, InvalidJson> {
        let start = self.at;
        if self.byte() == Some(b'-') {
            self.at += 1;
        }
        match self.byte() {
            Some(b'0') => self.at += 1,
            Some(b'1'..=b'9') => {
                while self.byte().is_some_and(|b| b.is_ascii_digit()) {
                    self.at += 1;
                }
            }
            _ => return Err(InvalidJson),
        }
        if self.byte() == Some(b'.') {
            self.at += 1;
            let digits = self.at;
            while self.byte().is_some_and(|b| b.is_ascii_digit()) {
                self.at += 1;
            }
            if digits == self.at {
                return Err(InvalidJson);
            }
        }
        if matches!(self.byte(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.byte(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            let digits = self.at;
            while self.byte().is_some_and(|b| b.is_ascii_digit()) {
                self.at += 1;
            }
            if digits == self.at {
                return Err(InvalidJson);
            }
        }
        // Number::from_str is called only for an actual grammar number token.
        // Overflow remains Number(as_f64=None), never a nullable clear/string.
        self.text[start..self.at]
            .parse::<serde_json::Number>()
            .map(Value::Number)
            .map_err(|_| InvalidJson)
    }
    fn literal(&mut self, text: &str, value: Value) -> Result<Value, InvalidJson> {
        if !self.text[self.at..].starts_with(text) {
            return Err(InvalidJson);
        }
        self.at += text.len();
        Ok(value)
    }
}
fn attach_json(
    value: Value,
    frames: &mut [JsonFrame],
    result: &mut Option<Value>,
) -> Result<JsonNeed, InvalidJson> {
    match frames.last_mut() {
        Some(JsonFrame::Array(values)) => {
            values.push(value);
            Ok(JsonNeed::ArrayComma)
        }
        Some(JsonFrame::Object(values, key)) => {
            if let Some(previous) = values.insert(key.take().ok_or(InvalidJson)?, value) {
                crate::json_compat::drop_iterative(previous);
            }
            Ok(JsonNeed::ObjectComma)
        }
        None => {
            if let Some(previous) = result.replace(value) {
                crate::json_compat::drop_iterative(previous);
                return Err(InvalidJson);
            }
            Ok(JsonNeed::Done)
        }
    }
}
/// JSON.parse-compatible object/array grammar for wire and original Node-owned
/// profile documents. Finite numbers use IEEE754 rounding; overflow stays an
/// arbitrary-precision Number until JSON.stringify's output boundary.
///
/// Parsing containers iteratively avoids serde's implicit depth limit. Strings
/// are parsed as strings, and only actual number tokens become Numbers, so a
/// user key `$serde_json::private::Number` remains an ordinary object property.
pub fn parse_node_json(text: &str) -> Result<Value, InvalidJson> {
    let mut parser = JsonGrammar { text, at: 0 };
    let mut build = JsonBuild::default();
    let mut need = JsonNeed::Value;
    loop {
        parser.whitespace();
        match need {
            JsonNeed::Done => {
                if parser.at != text.len() {
                    return Err(InvalidJson);
                }
                let mut result = build.result.take().ok_or(InvalidJson)?;
                crate::json_compat::round_finite(&mut result);
                return Ok(result);
            }
            JsonNeed::ArrayFirst if parser.byte() != Some(b']') => need = JsonNeed::Value,
            JsonNeed::ObjectFirst if parser.byte() != Some(b'}') => need = JsonNeed::ObjectKey,
            JsonNeed::ArrayFirst | JsonNeed::ArrayComma if parser.byte() == Some(b']') => {
                parser.at += 1;
                let Some(JsonFrame::Array(values)) = build.frames.pop() else {
                    return Err(InvalidJson);
                };
                need = attach_json(Value::Array(values), &mut build.frames, &mut build.result)?;
            }
            JsonNeed::ObjectFirst | JsonNeed::ObjectComma if parser.byte() == Some(b'}') => {
                parser.at += 1;
                let Some(JsonFrame::Object(values, None)) = build.frames.pop() else {
                    return Err(InvalidJson);
                };
                need = attach_json(Value::Object(values), &mut build.frames, &mut build.result)?;
            }
            JsonNeed::ArrayComma if parser.byte() == Some(b',') => {
                parser.at += 1;
                need = JsonNeed::Value;
            }
            JsonNeed::ObjectComma if parser.byte() == Some(b',') => {
                parser.at += 1;
                need = JsonNeed::ObjectKey;
            }
            JsonNeed::ObjectKey => {
                let key = parser.string()?;
                let Some(JsonFrame::Object(_, pending)) = build.frames.last_mut() else {
                    return Err(InvalidJson);
                };
                *pending = Some(key);
                need = JsonNeed::ObjectColon;
            }
            JsonNeed::ObjectColon if parser.byte() == Some(b':') => {
                parser.at += 1;
                need = JsonNeed::Value;
            }
            JsonNeed::Value => {
                let value = match parser.byte() {
                    Some(b'[') => {
                        parser.at += 1;
                        build.frames.push(JsonFrame::Array(Vec::new()));
                        need = JsonNeed::ArrayFirst;
                        continue;
                    }
                    Some(b'{') => {
                        parser.at += 1;
                        build
                            .frames
                            .push(JsonFrame::Object(serde_json::Map::new(), None));
                        need = JsonNeed::ObjectFirst;
                        continue;
                    }
                    Some(b'"') => Value::String(parser.string()?),
                    Some(b'-' | b'0'..=b'9') => parser.number()?,
                    Some(b't') => parser.literal("true", Value::Bool(true))?,
                    Some(b'f') => parser.literal("false", Value::Bool(false))?,
                    Some(b'n') => parser.literal("null", Value::Null)?,
                    _ => return Err(InvalidJson),
                };
                need = attach_json(value, &mut build.frames, &mut build.result)?;
            }
            _ => return Err(InvalidJson),
        }
    }
}
fn parse_json(raw: &[u8], strip_bom: bool) -> Result<Value, ()> {
    let decoded = String::from_utf8_lossy(raw);
    let text = if strip_bom {
        decoded.strip_prefix('\u{feff}').unwrap_or(&decoded)
    } else {
        &decoded
    };
    parse_node_json(text).map_err(|_| ())
}
fn invalid_utf16_escape(bytes: &[u8]) -> bool {
    fn escaped(bytes: &[u8], at: usize) -> Option<u16> {
        if bytes.get(at) != Some(&b'\\') || bytes.get(at + 1) != Some(&b'u') {
            return None;
        }
        let mut code = 0u16;
        for digit in bytes.get(at + 2..at + 6)? {
            let value = (*digit as char).to_digit(16)? as u16;
            code = code * 16 + value;
        }
        Some(code)
    }
    let (mut at, mut quoted) = (0, false);
    while at < bytes.len() {
        if !quoted {
            quoted = bytes[at] == b'"';
            at += 1;
            continue;
        }
        match bytes[at] {
            b'"' => {
                quoted = false;
                at += 1;
            }
            b'\\' => match escaped(bytes, at) {
                Some(high) if (0xd800..=0xdbff).contains(&high) => {
                    if escaped(bytes, at + 6).is_some_and(|low| (0xdc00..=0xdfff).contains(&low)) {
                        at += 12;
                    } else {
                        return true;
                    }
                }
                Some(low) if (0xdc00..=0xdfff).contains(&low) => return true,
                Some(_) => at += 6,
                None => at += 2,
            },
            _ => at += 1,
        }
    }
    false
}
pub fn decode(input: &WireRequest<'_>) -> Result<Request, DecodeError> {
    let route = routes::lookup(input.path).ok_or(DecodeError::NotOwned)?;
    let mut request = Request::new(input.method, route.path, Value::Null);
    request.headers = normalized_headers(input.headers);
    request.query = query(route.path, input.raw_query);
    if !reads_body(route.path, input.method) {
        return Ok(request);
    }
    if body_limit(route.path).is_some_and(|limit| input.body.len() > limit)
        || route.path.ends_with("/supabase")
            && request
                .headers
                .get("content-length")
                .is_some_and(|value| number(value) > 4096.0)
    {
        return Err(response(
            413,
            if route.path.ends_with("/plugins") {
                json!({"ok":false,"error":"plugins_body_too_large"})
            } else {
                json!({"ok":false})
            },
            false,
        ));
    }
    let object_error = match route.path {
        "/api/codevalanche-desktop/claude/accounts"
        | "/api/codevalanche-desktop/codex/accounts" => Some("Invalid account request"),
        "/api/codevalanche-desktop/codex/auth" | "/api/codevalanche-desktop/runtime-packs" => {
            Some("Invalid request body")
        }
        _ => None,
    };
    let buffer_parser = matches!(
        route.path,
        "/api/codevalanche-desktop/plugins" | "/api/codevalanche-desktop/supabase"
    );
    let value = if object_error.is_some()
        && crate::trim_ecma(&String::from_utf8_lossy(input.body)).is_empty()
    {
        Ok(json!({}))
    } else {
        parse_json(input.body, !buffer_parser)
    };
    request.body = match value {
        Ok(value) => {
            if let Some(error) = object_error {
                if !value.is_object() {
                    crate::json_compat::drop_iterative(value);
                    return Err(malformed(error, false, 400, false));
                }
            }
            value
        }
        Err(()) => {
            // Invalid UTF-16 is explicitly refused, including owners whose
            // legacy malformed-JSON fallback otherwise supplies an empty body.
            if invalid_utf16_escape(input.body) {
                return Err(malformed(
                    object_error.unwrap_or("invalid_json"),
                    true,
                    400,
                    false,
                ));
            }
            if let Some(error) = object_error {
                return Err(malformed(error, true, 400, false));
            }
            match route.path {
                "/api/codevalanche-desktop/local-ai" => json!({}),
                "/api/codevalanche-desktop/claude/auth"
                | "/api/codevalanche-desktop/secrets/reload"
                | "/api/codevalanche-desktop/providers/qualification/sign-in"
                | "/api/codevalanche-desktop/providers/qualification/updates/auto-update" => {
                    Value::Null
                }
                "/api/codevalanche-desktop/providers/qualification/updates/active" => {
                    return Err(malformed(
                        "cli_update_active_state_unknown",
                        false,
                        503,
                        true,
                    ))
                }
                "/api/codevalanche-desktop/supabase" => {
                    return Err(malformed("supabase_request_failed", false, 400, false))
                }
                _ => return Err(malformed("invalid_json", false, 400, false)),
            }
        }
    };
    Ok(request)
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-wire.rs"
    ));
}
