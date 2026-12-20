//! Bounded request bodies: `readBody` and `discardBody` in server.mjs.
//!
//! A body larger than its route's limit is refused before it is buffered, so a
//! phone cannot exhaust memory. After the limit the rest is DRAINED without
//! buffering (a client will not read "your file is too large" until it has
//! finished sending), but only up to as much again: a body that keeps coming
//! far past the limit is treated as abuse and the connection is dropped.

use bytes::{Bytes, BytesMut};
use http_body_util::BodyExt;

use super::handler::RequestBody;

/// `MAX_REQUEST_BODY_BYTES` in server.mjs: the default for any route.
pub const MAX_REQUEST_BODY_BYTES: usize = 4 * 1024;
/// `MAX_WRITE_BODY_BYTES` in server.mjs.
pub const MAX_WRITE_BODY_BYTES: usize = 96 * 1024;
/// `MAX_ATTACHMENT_BODY_BYTES` in server.mjs.
pub const MAX_ATTACHMENT_BODY_BYTES: usize = 14 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BodyError {
    /// Over the limit, drained within bounds: answer `413 body_too_large`.
    TooLarge,
    /// Over the limit and still coming past twice the limit, or the stream
    /// failed: the connection is not worth an answer.
    Aborted,
}

impl BodyError {
    pub fn code(self) -> &'static str {
        match self {
            Self::TooLarge => "body_too_large",
            Self::Aborted => "body_aborted",
        }
    }
}

/// Read the whole body, at most `max_bytes`. Decoded by the caller, once: a
/// multi-byte character split across two frames must not be mangled.
pub async fn read_body_limited(
    mut body: RequestBody,
    max_bytes: usize,
) -> Result<Bytes, BodyError> {
    let mut buffer = BytesMut::new();
    // Counted over the whole body, so the bound does not depend on how the
    // peer happened to split it into frames.
    let mut received = 0usize;
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| BodyError::Aborted)?;
        let Ok(chunk) = frame.into_data() else {
            continue;
        };
        received = received.saturating_add(chunk.len());
        if received > max_bytes.saturating_mul(2) {
            return Err(BodyError::Aborted);
        }
        if received > max_bytes {
            // Over the limit: keep draining, never buffer.
            buffer = BytesMut::new();
            continue;
        }
        buffer.extend_from_slice(&chunk);
    }
    if received > max_bytes {
        return Err(BodyError::TooLarge);
    }
    Ok(buffer.freeze())
}

/// Drain a refused request's body without buffering, bounded at twice the
/// limit (`discardBody`). Returns false when the body ran past that bound.
pub async fn discard_body(mut body: RequestBody, max_bytes: usize) -> bool {
    let mut seen = 0usize;
    while let Some(frame) = body.frame().await {
        let Ok(frame) = frame else {
            return false;
        };
        if let Ok(chunk) = frame.into_data() {
            seen = seen.saturating_add(chunk.len());
            if seen > max_bytes.saturating_mul(2) {
                return false;
            }
        }
    }
    true
}
