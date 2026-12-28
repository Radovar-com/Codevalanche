//! The buffered raster image path used by Markdown, with bounded native caching.
#[cfg(test)]
mod header_admission_tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/chat/fn2-image-header-admission.rs"
    ));
}
use crate::{Context, HttpRequest, Request, Response, TransportError};
use std::io::Read;
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

pub const MAX_BYTES: usize = 8 * 1024 * 1024;
pub const TIMEOUT_MS: u64 = 10_000;
pub const MAX_REDIRECTS: usize = 3;
pub const MAX_URL_CHARACTERS: usize = 2048;

mod media {
    pub const PNG: &str = "image/png";
    pub const JPEG: &str = "image/jpeg";
    pub const GIF: &str = "image/gif";
    pub const WEBP: &str = "image/webp";
    pub const AVIF: &str = "image/avif";
}

pub fn normalize_url(raw: &str) -> Option<String> {
    let raw = crate::trim_ecma(raw);
    if raw.is_empty() || raw.encode_utf16().count() > MAX_URL_CHARACTERS {
        return None;
    }
    let mut url = url::Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    if url.scheme() == "http" {
        url.set_scheme("https").ok()?;
    }
    url.set_fragment(None);
    Some(url.into())
}
pub fn sniff_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some(media::PNG);
    }
    if bytes.starts_with(b"\xff\xd8\xff") {
        return Some(media::JPEG);
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some(media::GIF);
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Some(media::WEBP);
    }
    if bytes.get(4..8) == Some(b"ftyp") {
        let size = u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
        let end = size.min(bytes.len()).min(64);
        for offset in (8..end.saturating_sub(3)).step_by(4) {
            if offset != 12
                && matches!(bytes.get(offset..offset + 4), Some(b"avif") | Some(b"avis"))
            {
                return Some(media::AVIF);
            }
        }
    }
    None
}
fn refusal(status: u16, code: &str) -> Response {
    let mut response = Response::json(status, serde_json::json!({"ok":false,"code":code}));
    response
        .headers
        .insert("x-content-type-options".into(), "nosniff".into());
    response
}
fn success(bytes: Vec<u8>, kind: &str) -> Response {
    let headers = BTreeMap::from([
        ("cache-control".into(), "private, max-age=3600".into()),
        ("content-disposition".into(), "inline".into()),
        ("content-length".into(), bytes.len().to_string()),
        ("content-type".into(), kind.into()),
        (
            "content-security-policy".into(),
            "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox".into(),
        ),
        ("cross-origin-resource-policy".into(), "same-origin".into()),
        ("referrer-policy".into(), "no-referrer".into()),
        ("x-content-type-options".into(), "nosniff".into()),
    ]);
    Response {
        status: 200,
        headers,
        body: bytes,
    }
}
struct Cached {
    expires: i64,
    response: Response,
}
struct Flight {
    result: Mutex<Option<Response>>,
    ready: Condvar,
}
#[derive(Default)]
struct Cache {
    entries: HashMap<String, Cached>,
    order: VecDeque<String>,
    bytes: usize,
    in_flight: HashMap<String, Arc<Flight>>,
}
#[derive(Default)]
struct Lane {
    active: usize,
    waiting: usize,
}
#[derive(Default)]
pub struct ImageProxy {
    cache: Mutex<Cache>,
    lane: Mutex<Lane>,
    available: Condvar,
}
struct Permit<'a>(&'a ImageProxy);
impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut lane = self
            .0
            .lane
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        lane.active -= 1;
        self.0.available.notify_one();
    }
}
impl ImageProxy {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn read_cache_stats(&self) -> (usize, usize) {
        let cache = self.cache.lock().unwrap_or_else(|error| error.into_inner());
        (cache.entries.len(), cache.bytes)
    }
    fn permit(&self, deadline: Instant) -> Result<Permit<'_>, Response> {
        let mut lane = self.lane.lock().unwrap_or_else(|error| error.into_inner());
        if lane.active < 2 {
            lane.active += 1;
            return Ok(Permit(self));
        }
        if lane.waiting >= 8 {
            return Err(refusal(503, "busy"));
        }
        lane.waiting += 1;
        while lane.active >= 2 {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                lane.waiting -= 1;
                return Err(refusal(503, "busy"));
            }
            let (next, result) = self
                .available
                .wait_timeout(lane, remaining)
                .unwrap_or_else(|error| error.into_inner());
            lane = next;
            if result.timed_out() {
                lane.waiting -= 1;
                return Err(refusal(503, "busy"));
            }
        }
        lane.waiting -= 1;
        lane.active += 1;
        Ok(Permit(self))
    }
    pub fn handle(&self, ctx: &Context, request: &Request) -> Option<Response> {
        let route = crate::routes::lookup(&request.path)?;
        if route.owner != "image_proxy" {
            return None;
        }
        if request.method != "GET" {
            return Some(Response::error(405, "method_not_allowed"));
        }
        Some(self.fetch(
            ctx,
            request.query.get("url").map(String::as_str).unwrap_or(""),
        ))
    }
    pub fn fetch(&self, ctx: &Context, raw: &str) -> Response {
        let Some(url) = normalize_url(raw) else {
            return refusal(400, "url_invalid");
        };
        let deadline = Instant::now() + Duration::from_millis(TIMEOUT_MS);
        let (flight, owner) = {
            let mut cache = self.cache.lock().unwrap_or_else(|error| error.into_inner());
            if let Some(hit) = cache.entries.get(&url) {
                if hit.expires > ctx.now_ms {
                    let response = hit.response.clone();
                    cache.order.retain(|entry| entry != &url);
                    cache.order.push_back(url);
                    return response;
                }
            }
            if let Some(old) = cache.entries.remove(&url) {
                cache.bytes -= old.response.body.len();
                cache.order.retain(|entry| entry != &url);
            }
            if let Some(flight) = cache.in_flight.get(&url) {
                (flight.clone(), false)
            } else {
                let flight = Arc::new(Flight {
                    result: Mutex::new(None),
                    ready: Condvar::new(),
                });
                cache.in_flight.insert(url.clone(), flight.clone());
                (flight, true)
            }
        };
        if !owner {
            let mut result = flight
                .result
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            while result.is_none() {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return refusal(504, "timeout");
                }
                let (next, wait) = flight
                    .ready
                    .wait_timeout(result, remaining)
                    .unwrap_or_else(|error| error.into_inner());
                result = next;
                if wait.timed_out() && result.is_none() {
                    return refusal(504, "timeout");
                }
            }
            return result.as_ref().expect("completed image flight").clone();
        }
        let response = match self.permit(deadline) {
            Ok(_permit) => self.fetch_uncached(ctx, &url, deadline),
            Err(response) => response,
        };
        if response.status == 200 {
            let mut cache = self.cache.lock().unwrap_or_else(|error| error.into_inner());
            cache.bytes += response.body.len();
            cache.entries.insert(
                url.clone(),
                Cached {
                    expires: ctx.now_ms + 15 * 60_000,
                    response: response.clone(),
                },
            );
            cache.order.push_back(url.clone());
            while cache.entries.len() > 64 || cache.bytes > 32 * 1024 * 1024 {
                if let Some(old) = cache.order.pop_front() {
                    if let Some(entry) = cache.entries.remove(&old) {
                        cache.bytes -= entry.response.body.len();
                    }
                } else {
                    break;
                }
            }
        }
        *flight
            .result
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(response.clone());
        flight.ready.notify_all();
        self.cache
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .in_flight
            .remove(&url);
        response
    }
    fn fetch_uncached(&self, ctx: &Context, initial: &str, deadline: Instant) -> Response {
        let mut url = initial.to_owned();
        for redirects in 0..=MAX_REDIRECTS {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return refusal(504, "timeout");
            }
            let result = ctx.transport.stream(HttpRequest {
                method: "GET".into(),
                url: url.clone(),
                headers: BTreeMap::from([
                    (
                        "accept".into(),
                        "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9".into(),
                    ),
                    (
                        "user-agent".into(),
                        "Codevalanche-Desktop/1.0 (image preview)".into(),
                    ),
                ]),
                body: Vec::new(),
                timeout_ms: remaining.as_millis().min(u64::MAX as u128) as u64,
                max_bytes: MAX_BYTES,
                purpose: "artifact_download",
            });
            let mut response = match result {
                Ok(response) => response,
                Err(error) => {
                    return match error {
                        TransportError::AddressForbidden => refusal(403, "address_forbidden"),
                        TransportError::Timeout | TransportError::Cancelled => {
                            refusal(504, "timeout")
                        }
                        TransportError::TooLarge => refusal(413, "too_large"),
                        TransportError::Busy => refusal(503, "busy"),
                        TransportError::Upstream => refusal(502, "upstream_failed"),
                    }
                }
            };
            if matches!(response.status, 301 | 302 | 303 | 307 | 308)
                && response.headers.contains_key("location")
            {
                if redirects == MAX_REDIRECTS {
                    return refusal(502, "upstream_failed");
                }
                let next = response
                    .headers
                    .get("location")
                    .and_then(|location| url::Url::parse(&url).ok()?.join(location).ok());
                let Some(next) = next.filter(|url| {
                    url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
                }) else {
                    return refusal(502, "upstream_failed");
                };
                url = next.into();
                continue;
            }
            if response
                .headers
                .get("content-encoding")
                .is_some_and(|value| {
                    !value.trim().is_empty() && !value.trim().eq_ignore_ascii_case("identity")
                })
            {
                return refusal(502, "upstream_failed");
            }
            let declared = response
                .headers
                .get("content-length")
                .and_then(|value| value.parse::<usize>().ok());
            if declared.is_some_and(|size| size > MAX_BYTES) {
                return refusal(413, "too_large");
            }
            if !(200..300).contains(&response.status) {
                return refusal(502, "upstream_status");
            }
            let content_type = response
                .headers
                .get("content-type")
                .map(|value| {
                    value
                        .split(';')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase()
                })
                .unwrap_or_default();
            if content_type.contains("svg")
                || !(content_type.is_empty()
                    || content_type.starts_with("image/")
                    || matches!(
                        content_type.as_str(),
                        "application/octet-stream" | "binary/octet-stream"
                    ))
            {
                return refusal(415, "type_forbidden");
            }
            let mut bytes =
                Vec::with_capacity(declared.unwrap_or(0).min(MAX_BYTES).saturating_add(1));
            if let Err(error) = response
                .reader
                .by_ref()
                .take(MAX_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
            {
                return if error.kind() == std::io::ErrorKind::TimedOut {
                    refusal(504, "timeout")
                } else if error.to_string() == "response_body_too_large" {
                    refusal(413, "too_large")
                } else {
                    refusal(502, "upstream_failed")
                };
            }
            if bytes.len() > MAX_BYTES {
                return refusal(413, "too_large");
            }
            if Instant::now() > deadline {
                return refusal(504, "timeout");
            }
            let Some(kind) = sniff_type(&bytes) else {
                return refusal(415, "type_forbidden");
            };
            return success(bytes, kind);
        }
        refusal(502, "upstream_failed")
    }
}
