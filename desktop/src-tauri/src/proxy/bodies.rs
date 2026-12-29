//! Bounded, streamed request and response bodies.
//!
//! WHY THIS IS NOT `read_to_end`. The spike proxy buffered every request body into
//! a `Vec<u8>` before forwarding it (finding #1). That makes a workspace upload
//! the shell's memory problem, gives an unauthenticated loopback client a trivial
//! way to exhaust the process, and destroys streaming semantics in both
//! directions. Nothing in this module ever holds a whole body.
//!
//! BACKPRESSURE. `LimitedBody` is a pass-through `Body`: it only produces a frame
//! when the consumer polls for one. The consumer is the upstream connection, so
//! when the sidecar stops reading, the shell stops polling the browser body, the
//! socket receive window closes, and the browser stops sending. No queue in
//! between means no queue to grow.
//!
//! THE LIMIT. Request bodies are bounded because the shell must survive a hostile
//! or looping caller. Response bodies are NOT bounded: they carry model
//! downloads, transcript exports and SSE streams whose length is legitimately
//! unknown, and they are streamed frame by frame rather than accumulated, so an
//! unbounded response costs one frame of memory.
//!
//! The one exception is a later lot's native route that takes a body
//! (`http_ingress::extensions`): it reads at most its own small bound, under a
//! shared byte budget, and a request it then declines resumes here through
//! [`ReadPrefix`], with the bytes already read sent first.

use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};

use bytes::Bytes;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Frame, SizeHint};
use tokio::sync::OwnedSemaphorePermit;
use super::http_ingress::extensions::{StreamCheck, StreamDelivery, StreamProgress};

/// 256 MiB. Large enough for the workspace and attachment uploads Studio makes,
/// small enough that a runaway request fails fast instead of swapping the host.
pub const DEFAULT_MAX_REQUEST_BYTES: u64 = 256 * 1024 * 1024;

/// The environment override, read once at bootstrap.
pub const MAX_REQUEST_BYTES_ENV: &str = "CODEVALANCHE_DESKTOP_TAURI_MAX_REQUEST_BYTES";

#[derive(Debug, thiserror::Error)]
pub enum ProxyBodyError {
    #[error("request_body_too_large")]
    RequestBodyTooLarge,
    #[error("body_stream_failed:{0}")]
    Stream(String),
}

/// The body type every proxied response is expressed in.
pub type ProxyBody = BoxBody<Bytes, ProxyBodyError>;

/// A complete, already-known body — errors, refusals, empty responses.
pub fn full_body(bytes: impl Into<Bytes>) -> ProxyBody {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed()
}

/// An empty body, for the statuses that forbid one.
pub fn empty_body() -> ProxyBody {
    full_body(Bytes::new())
}

/// Re-frame an upstream body into the shell's error type without buffering it.
pub fn stream_body<B>(body: B) -> ProxyBody
where
    B: Body<Data = Bytes> + Send + Sync + 'static,
    B::Error: std::fmt::Display,
{
    body.map_err(|error| ProxyBodyError::Stream(error.to_string()))
        .boxed()
}

/// Keep a request-concurrency permit alive for exactly as long as the response
/// body can still produce bytes. Streaming responses may live for hours, so
/// releasing the permit when the response head is returned would make the
/// configured concurrency limit count handlers rather than requests.
pub fn hold_permit(body: ProxyBody, permit: OwnedSemaphorePermit) -> ProxyBody {
    PermitBody {
        inner: body,
        _permit: permit,
    }
    .boxed()
}

/// The server may retire only after the complete response/stream has stopped
/// using it. A body dropped on client disconnect releases the same lease.
pub fn hold_node_demand(
    body: ProxyBody,
    lease: Option<crate::sidecar_supervisor::demand::RequestLease>,
) -> ProxyBody {
    DemandBody {
        inner: body,
        _lease: lease,
    }
    .boxed()
}

struct DemandBody {
    inner: ProxyBody,
    _lease: Option<crate::sidecar_supervisor::demand::RequestLease>,
}

impl Body for DemandBody {
    type Data = Bytes;
    type Error = ProxyBodyError;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        Pin::new(&mut self.inner).poll_frame(context)
    }
    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }
    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

struct PermitBody<B> {
    inner: B,
    _permit: OwnedSemaphorePermit,
}

impl<B> Body for PermitBody<B>
where
    B: Body + Unpin,
{
    type Data = B::Data;
    type Error = B::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        Pin::new(&mut self.inner).poll_frame(context)
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

/// A body that refuses to relay more than `limit` bytes.
///
/// The overflow is reported as a body error rather than a status, because by the
/// time the limit is reached the request line and headers are long gone upstream.
/// The caller checks `Content-Length` first (see
/// [`declared_length_exceeds`]) so the common case is refused before the sidecar
/// is contacted at all, and only a chunked body that lies about its size reaches
/// this path.
pub struct LimitedBody<B> {
    inner: B,
    limit: u64,
    seen: u64,
    overflowed: std::sync::Arc<std::sync::atomic::AtomicBool>,
    prefix: Option<ReadPrefix>,
}

/// What a native route read of a request body before declining it: sent
/// upstream first, then the rest of the body, then the trailers or the read
/// error it stopped on, so Node receives exactly the bytes the caller sent.
#[derive(Clone, Debug, Default)]
pub struct ReadPrefix {
    pub data: Bytes,
    pub trailers: Option<http::HeaderMap>,
    pub error: Option<String>,
    /// The read's share of the routes' byte budget, released once `data` is
    /// handed upstream.
    pub reservation: Option<std::sync::Arc<OwnedSemaphorePermit>>,
}

impl<B> LimitedBody<B> {
    pub fn new(inner: B, limit: u64) -> Self {
        Self::with_flag(inner, limit, std::sync::Arc::default())
    }

    /// The shared flag exists because the overflow happens long after the
    /// response status has to be chosen. The upstream request fails with a
    /// generic transport error; this flag is how the handler knows the cause was
    /// the shell's own limit and answers 413 instead of 502.
    pub fn with_flag(
        inner: B,
        limit: u64,
        overflowed: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> Self {
        Self::resuming(inner, None, limit, overflowed)
    }

    /// As [`Self::with_flag`], after `prefix` was read from `inner`; its bytes
    /// count toward the limit.
    pub fn resuming(
        inner: B,
        prefix: Option<ReadPrefix>,
        limit: u64,
        overflowed: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> Self {
        Self {
            inner,
            limit,
            seen: prefix.as_ref().map_or(0, |prefix| prefix.data.len() as u64),
            overflowed,
            prefix,
        }
    }
}

impl<B> Body for LimitedBody<B>
where
    B: Body<Data = Bytes> + Unpin,
    B::Error: std::fmt::Display,
{
    type Data = Bytes;
    type Error = ProxyBodyError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let this = &mut *self;
        if let Some(prefix) = this.prefix.as_mut() {
            if this.seen > this.limit {
                this.prefix = None;
                this.overflowed
                    .store(true, std::sync::atomic::Ordering::Release);
                return Poll::Ready(Some(Err(ProxyBodyError::RequestBodyTooLarge)));
            }
            if !prefix.data.is_empty() {
                prefix.reservation = None;
                return Poll::Ready(Some(Ok(Frame::data(std::mem::take(&mut prefix.data)))));
            }
            if let Some(error) = prefix.error.take() {
                this.prefix = None;
                return Poll::Ready(Some(Err(ProxyBodyError::Stream(error))));
            }
            if let Some(trailers) = prefix.trailers.take() {
                this.prefix = None;
                return Poll::Ready(Some(Ok(Frame::trailers(trailers))));
            }
            this.prefix = None;
        }
        match Pin::new(&mut this.inner).poll_frame(context) {
            Poll::Ready(Some(Ok(frame))) => {
                if let Some(data) = frame.data_ref() {
                    this.seen = this.seen.saturating_add(data.len() as u64);
                    if this.seen > this.limit {
                        this.overflowed
                            .store(true, std::sync::atomic::Ordering::Release);
                        return Poll::Ready(Some(Err(ProxyBodyError::RequestBodyTooLarge)));
                    }
                }
                Poll::Ready(Some(Ok(frame)))
            }
            Poll::Ready(Some(Err(error))) => {
                Poll::Ready(Some(Err(ProxyBodyError::Stream(error.to_string()))))
            }
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }

    fn is_end_stream(&self) -> bool {
        self.prefix.is_none() && self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        let ahead = self
            .prefix
            .as_ref()
            .map_or(0, |prefix| prefix.data.len() as u64);
        let inner = self.inner.size_hint();
        let mut hint = SizeHint::new();
        hint.set_lower(inner.lower().saturating_add(ahead));
        if let Some(upper) = inner.upper() {
            hint.set_upper(upper.saturating_add(ahead));
        }
        hint
    }
}

/// True when the request declares more bytes than the shell will relay.
///
/// This is the cheap refusal: a declared `Content-Length` over the limit is a 413
/// before a single byte is read and before the sidecar is contacted.
pub fn declared_length_exceeds(content_length: Option<&str>, limit: u64) -> bool {
    match content_length.and_then(|value| value.trim().parse::<u64>().ok()) {
        Some(declared) => declared > limit,
        None => false,
    }
}

/// Read the configured request-body limit from the environment, falling back to
/// [`DEFAULT_MAX_REQUEST_BYTES`]. A zero or unparsable value keeps the default:
/// a typo must not silently disable the bound.
pub fn resolve_max_request_bytes(raw: Option<&str>) -> u64 {
    raw.and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_MAX_REQUEST_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::convert::Infallible;

    /// A body that hands back exactly the frames it was given, so the limit is
    /// exercised without a socket or an extra dependency.
    struct FrameBody {
        frames: std::collections::VecDeque<Vec<u8>>,
    }

    impl FrameBody {
        fn new(chunks: Vec<Vec<u8>>) -> Self {
            Self {
                frames: chunks.into_iter().collect(),
            }
        }
    }

    impl Body for FrameBody {
        type Data = Bytes;
        type Error = Infallible;

        fn poll_frame(
            mut self: Pin<&mut Self>,
            _context: &mut Context<'_>,
        ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
            Poll::Ready(
                self.frames
                    .pop_front()
                    .map(|chunk| Ok(Frame::data(Bytes::from(chunk)))),
            )
        }

        fn is_end_stream(&self) -> bool {
            self.frames.is_empty()
        }
    }

    #[test]
    fn declared_length_is_refused_before_the_sidecar_is_contacted() {
        assert!(declared_length_exceeds(Some("1025"), 1024));
        assert!(!declared_length_exceeds(Some("1024"), 1024));
        assert!(!declared_length_exceeds(None, 1024));
        // A malformed header is not a refusal; the streamed limit still applies.
        assert!(!declared_length_exceeds(Some("not-a-number"), 1024));
    }

    #[test]
    fn a_typo_in_the_override_keeps_the_shipped_bound() {
        assert_eq!(resolve_max_request_bytes(None), DEFAULT_MAX_REQUEST_BYTES);
        assert_eq!(
            resolve_max_request_bytes(Some("0")),
            DEFAULT_MAX_REQUEST_BYTES
        );
        assert_eq!(
            resolve_max_request_bytes(Some("nonsense")),
            DEFAULT_MAX_REQUEST_BYTES
        );
        assert_eq!(resolve_max_request_bytes(Some(" 4096 ")), 4096);
    }

    #[tokio::test]
    async fn a_chunked_body_that_exceeds_the_limit_fails_mid_stream() {
        let mut body =
            LimitedBody::new(FrameBody::new(vec![vec![b'a'; 600], vec![b'b'; 600]]), 1000);

        let first = std::future::poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await;
        assert!(matches!(first, Some(Ok(_))));

        let second = std::future::poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await;
        assert!(matches!(
            second,
            Some(Err(ProxyBodyError::RequestBodyTooLarge))
        ));
    }

    #[tokio::test]
    async fn a_body_inside_the_limit_streams_every_frame_through() {
        let mut body = LimitedBody::new(FrameBody::new(vec![vec![b'a'; 10], vec![b'b'; 10]]), 1000);
        let mut total = 0_usize;
        while let Some(frame) =
            std::future::poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await
        {
            total += frame.unwrap().into_data().unwrap().len();
        }
        assert_eq!(total, 20);
    }

    #[tokio::test]
    async fn generated_frame_sequences_never_emit_more_data_than_the_limit() {
        for limit in 0_u64..=16 {
            for first in 0_usize..=16 {
                for second in 0_usize..=16 {
                    let mut body = LimitedBody::new(
                        FrameBody::new(vec![vec![b'a'; first], vec![b'b'; second]]),
                        limit,
                    );
                    let mut emitted = 0_u64;
                    let mut overflowed = false;
                    while let Some(frame) =
                        std::future::poll_fn(|context| Pin::new(&mut body).poll_frame(context))
                            .await
                    {
                        match frame {
                            Ok(frame) => {
                                emitted += frame.into_data().unwrap().len() as u64;
                            }
                            Err(ProxyBodyError::RequestBodyTooLarge) => {
                                overflowed = true;
                                break;
                            }
                            Err(error) => panic!("unexpected body error: {error}"),
                        }
                    }
                    assert!(
                        emitted <= limit,
                        "limit={limit} first={first} second={second}"
                    );
                    assert_eq!(
                        overflowed,
                        (first + second) as u64 > limit,
                        "limit={limit} first={first} second={second}",
                    );
                }
            }
        }
    }

    async fn drain<B: Body<Data = Bytes, Error = ProxyBodyError> + Unpin>(
        body: &mut B,
    ) -> Vec<Result<Frame<Bytes>, String>> {
        let mut frames = Vec::new();
        while let Some(frame) =
            std::future::poll_fn(|context| Pin::new(&mut *body).poll_frame(context)).await
        {
            let failed = frame.is_err();
            frames.push(frame.map_err(|error| error.to_string()));
            if failed {
                break;
            }
        }
        frames
    }

    fn prefix(data: &'static [u8]) -> ReadPrefix {
        ReadPrefix {
            data: Bytes::from_static(data),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn a_resumed_body_sends_the_read_bytes_first_and_counts_them() {
        let budget = std::sync::Arc::new(tokio::sync::Semaphore::new(4));
        let mut read = prefix(b"ab");
        read.reservation = Some(std::sync::Arc::new(
            budget.clone().try_acquire_many_owned(4).unwrap(),
        ));
        let flag = std::sync::Arc::default();
        let mut body = LimitedBody::resuming(
            FrameBody::new(vec![b"cd".to_vec(), b"e".to_vec()]),
            Some(read),
            5,
            std::sync::Arc::clone(&flag),
        );
        assert!(!body.is_end_stream());
        assert_eq!(body.size_hint().lower(), 2);
        let data: Vec<_> = drain(&mut body)
            .await
            .into_iter()
            .map(|frame| frame.unwrap().into_data().unwrap())
            .collect();
        assert_eq!(data, ["ab", "cd", "e"]);
        assert_eq!(budget.available_permits(), 4, "released once handed on");
        assert!(body.is_end_stream());

        // The read bytes count toward the bound: one more byte overflows.
        let mut body = LimitedBody::resuming(
            FrameBody::new(vec![b"cdef".to_vec()]),
            Some(prefix(b"ab")),
            5,
            std::sync::Arc::clone(&flag),
        );
        let frames = drain(&mut body).await;
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[1].as_ref().unwrap_err(), "request_body_too_large");
        assert!(flag.load(std::sync::atomic::Ordering::Acquire));
    }

    #[tokio::test]
    async fn a_prefix_over_the_bound_is_refused_before_a_byte_is_sent() {
        let flag = std::sync::Arc::default();
        let mut body = LimitedBody::resuming(
            FrameBody::new(vec![]),
            Some(prefix(b"abcdef")),
            5,
            std::sync::Arc::clone(&flag),
        );
        let frames = drain(&mut body).await;
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].as_ref().unwrap_err(), "request_body_too_large");
        assert!(flag.load(std::sync::atomic::Ordering::Acquire));
    }

    #[tokio::test]
    async fn the_read_error_or_trailers_follow_the_read_bytes() {
        let mut failed = prefix(b"ab");
        failed.error = Some("reset".into());
        let mut body = LimitedBody::resuming(
            FrameBody::new(vec![]),
            Some(failed),
            64,
            std::sync::Arc::default(),
        );
        let frames = drain(&mut body).await;
        assert_eq!(frames[0].as_ref().unwrap().data_ref().unwrap(), "ab");
        assert_eq!(frames[1].as_ref().unwrap_err(), "body_stream_failed:reset");

        let mut trailed = prefix(b"ab");
        let mut trailers = http::HeaderMap::new();
        trailers.insert("x-sum", http::HeaderValue::from_static("1"));
        trailed.trailers = Some(trailers);
        let mut body = LimitedBody::resuming(
            FrameBody::new(vec![]),
            Some(trailed),
            64,
            std::sync::Arc::default(),
        );
        let frames = drain(&mut body).await;
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].as_ref().unwrap().data_ref().unwrap(), "ab");
        assert_eq!(
            frames[1].as_ref().unwrap().trailers_ref().unwrap()["x-sum"],
            "1"
        );
        assert!(body.is_end_stream());
    }
}

/// Limit queued static data to small frames. A single Full frame moves the
/// entire allocation into Hyper before its permit can apply backpressure.
pub fn static_file_body(bytes: Vec<u8>, permit: OwnedSemaphorePermit) -> ProxyBody {
    StaticFileBody { bytes: Bytes::from(bytes), _permit: permit }.boxed()
}
struct StaticFileBody {
    bytes: Bytes,
    _permit: OwnedSemaphorePermit,
}
impl Body for StaticFileBody {
    type Data = Bytes;
    type Error = ProxyBodyError;
    fn poll_frame(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, ProxyBodyError>>> {
        if self.bytes.is_empty() { return Poll::Ready(None); }
        let count = self.bytes.len().min(64 * 1024);
        Poll::Ready(Some(Ok(Frame::data(self.bytes.split_to(count)))))
    }
    fn is_end_stream(&self) -> bool { self.bytes.is_empty() }
    fn size_hint(&self) -> SizeHint { SizeHint::with_exact(self.bytes.len() as u64) }
}

/// How long the pump waits on a native stream before it checks whether the
/// client is still reading.
const NATIVE_STREAM_WAIT: std::time::Duration = std::time::Duration::from_millis(250);

/// B (1.1.85.3, Linux): WebKitGTK's network stack (libsoup) hands the page the
/// first 128 bytes of an HTTP chunk (with its size line) and the rest of it only
/// when more bytes reach the socket later. Measured 17 Dec 2026 on 1.1.85.2: the
/// running-work stream's last delta (the run has ended) stayed cut after its
/// first 123 bytes until that stream's 40 s idle reconnect, so the composer kept
/// "Working" 46-88 s after every answer and after Stop. An event stream
/// therefore follows each burst of frames with this SSE comment: its arrival
/// releases the held rest, and every SSE reader ignores a comment.
const EVENT_STREAM_NUDGE: &[u8] = b":\n\n";
/// The pauses before each nudge after a burst (25 ms, then 100 ms, 250 ms ...
/// 4 s after its last frame). One nudge was not always enough (18 Dec 2026,
/// diagnostic 1.1.85.3-8, still 3 in 41 answers/Stops "Working" 43-46 s):
/// - an arrival that reaches the socket before WebKit has read the previous
///   one counts as none, and WebKit's own reads lagged 70 ms behind a burst;
/// - each arrival releases one held rest, and two frames close together hold two;
/// - the nudge came from the thread that pulls the frames, which sat up to 2 s
///   inside the running-work stream's own re-read, with the last rest held.
/// So the nudges now run on the response's own timer, several times, further
/// apart each time, and stop until the next frame.
const EVENT_STREAM_NUDGE_PAUSES_MS: [u64; 7] = [25, 75, 150, 250, 500, 1000, 2000];

/// Only WebKitGTK holds a chunk's rest, and only text/event-stream bodies
/// may carry a comment.
pub fn nudges_event_stream(content_type: Option<&str>) -> bool {
    cfg!(target_os = "linux")
        && content_type.is_some_and(|value| {
            value.trim_start().to_ascii_lowercase().starts_with("text/event-stream")
        })
}

/// [`nudges_event_stream`] for a response's headers: never a compressed body,
/// which a comment would corrupt.
pub fn nudges_response(headers: &http::HeaderMap) -> bool {
    let encoded = headers
        .get(http::header::CONTENT_ENCODING)
        .is_some_and(|value| !value.as_bytes().eq_ignore_ascii_case(b"identity"));
    !encoded
        && nudges_event_stream(
            headers.get(http::header::CONTENT_TYPE).and_then(|value| value.to_str().ok()),
        )
}

/// `body` as is, or nudged (see [`EVENT_STREAM_NUDGE`]) when the response's
/// headers say so ([`nudges_response`]). Every event stream the page reads goes
/// through here: native routes, state notifications, and Node.
pub fn event_stream_for_webkit(headers: &http::HeaderMap, body: ProxyBody) -> ProxyBody {
    if nudges_response(headers) { nudge_event_stream(body) } else { body }
}

/// Follows every burst of data frames of `body` with [`EVENT_STREAM_NUDGE`] at
/// each of [`EVENT_STREAM_NUDGE_PAUSES_MS`], on the response's own timer. Never
/// inside an event: a large one arrives in pieces ([`native_stream_body`]), and
/// a comment's blank line between two of them would cut that event in two.
pub fn nudge_event_stream(body: ProxyBody) -> ProxyBody {
    NudgedEventStream { inner: body, timer: None, next: 0, tail: EventTail::default() }.boxed()
}

struct NudgedEventStream {
    inner: ProxyBody,
    timer: Option<Pin<Box<tokio::time::Sleep>>>,
    /// Index of the pause the timer is running.
    next: usize,
    tail: EventTail,
}

/// Both kinds of SSE comments must respect blank lines split across chunks.
#[derive(Default)]
struct EventTail(Vec<u8>);

impl EventTail {
    fn push(&mut self, data: &[u8]) {
        self.0.extend_from_slice(&data[data.len().saturating_sub(4)..]);
        self.0.drain(..self.0.len().saturating_sub(4));
    }

    fn partial(&self) -> bool {
        !self.0.is_empty() && !self.0.ends_with(b"\n\n") && !self.0.ends_with(b"\r\n\r\n")
    }
}

impl NudgedEventStream {
    fn arm(&mut self, index: usize) {
        self.next = index;
        self.timer = EVENT_STREAM_NUDGE_PAUSES_MS.get(index).map(|ms| {
            Box::pin(tokio::time::sleep(std::time::Duration::from_millis(*ms)))
        });
    }
}

impl Body for NudgedEventStream {
    type Data = Bytes;
    type Error = ProxyBodyError;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        match Pin::new(&mut self.inner).poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => {
                if let Some(data) = frame.data_ref().filter(|data| !data.is_empty()) {
                    self.tail.push(data);
                    if !self.tail.partial() {
                        self.arm(0);
                    } else {
                        self.timer = None;
                    }
                }
                Poll::Ready(Some(Ok(frame)))
            }
            Poll::Ready(other) => {
                self.timer = None;
                Poll::Ready(other)
            }
            Poll::Pending => {
                let Some(timer) = self.timer.as_mut() else { return Poll::Pending };
                if timer.as_mut().poll(cx).is_pending() {
                    return Poll::Pending;
                }
                let following = self.next + 1;
                self.arm(following);
                Poll::Ready(Some(Ok(Frame::data(Bytes::from_static(EVENT_STREAM_NUDGE)))))
            }
        }
    }
    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }
}

/// A native route's streamed answer body (`http_ingress::extensions::
/// ExtensionStream`): frames are pulled on a dedicated thread, never on the
/// async executor. At most eight 64 KiB pieces are queued. When the
/// client stops reading, the pump drops the producer, which detaches it.
pub fn native_stream_body(
    mut source: Box<dyn super::http_ingress::extensions::ExtensionStream>,
) -> ProxyBody {
    use super::http_ingress::extensions::StreamFrame;
    let delivery = source.delivery();
    let (sender, receiver) = tokio::sync::mpsc::channel::<Bytes>(8);
    // Keep the original eight-piece budget even with one chunk awaiting
    // authorization outside the channel. The pump owns and releases the permit.
    let delivery_slot = if delivery.is_some() {
        let Ok(slot) = sender.clone().try_reserve_owned() else { return empty_body() };
        Some(slot)
    } else {
        None
    };
    let body = ChannelBody::new(receiver, delivery);
    let spawned = std::thread::Builder::new()
        .name("native-stream-body".into())
        .spawn(move || {
            let _slot = delivery_slot;
            'pump: while !sender.is_closed() {
                match source.next_frame(NATIVE_STREAM_WAIT) {
                    StreamFrame::Data(bytes) => {
                        const CHUNK: usize = 64 * 1024;
                        if bytes.len() <= CHUNK {
                            if sender.blocking_send(Bytes::from(bytes.into_boxed_slice())).is_err() {
                                break;
                            }
                        } else {
                            // Offsets into one Bytes would pin the entire original
                            // allocation while the consumer holds its last piece.
                            for part in bytes.chunks(CHUNK) {
                                if sender.blocking_send(Bytes::copy_from_slice(part)).is_err() {
                                    break 'pump;
                                }
                            }
                        }
                    }
                    StreamFrame::Pending => {}
                    StreamFrame::End => break,
                }
            }
        });
    if spawned.is_err() {
        return empty_body();
    }
    body.boxed()
}

type WaitingChunk = Pin<Box<dyn Future<Output = Result<Option<Bytes>, ProxyBodyError>> + Send + Sync>>;
type ProducerNotice = Pin<Box<dyn Future<Output = bool> + Send + Sync>>;

/// No idle timer. Only while the producer is inside a blocking authorization
/// do we need to watch local revocation on its behalf.
fn producer_notice(delivery: &StreamDelivery) -> ProducerNotice {
    let mut progress = delivery.progress.subscribe();
    let session = delivery.current.clone();
    Box::pin(async move {
        loop {
            let busy = *progress.borrow() == StreamProgress::Authorizing;
            if busy {
                if !session(StreamCheck::Continuity) {
                    return false;
                }
                tokio::time::sleep(NATIVE_STREAM_WAIT).await;
            } else if progress.changed().await.is_err() {
                return false;
            } else if *progress.borrow() == StreamProgress::KeepAlive {
                return session(StreamCheck::Continuity);
            }
        }
    })
}

/// A slow reader can outlive an authorization, even part way through a single
/// large frame. Only the blocking pool may contact the account service. Watch
/// for a local logout even while that call is still in flight.
async fn revalidate_chunk(
    delivery: StreamDelivery,
    bytes: Bytes,
) -> Result<Option<Bytes>, ProxyBodyError> {
    loop {
        if !delivery.check(StreamCheck::Continuity) {
            return Ok(None);
        }
        let worker = delivery.clone();
        let mut refresh = tokio::task::spawn_blocking(move || worker.check(StreamCheck::Authorize));
        let authorized = loop {
            match tokio::time::timeout(NATIVE_STREAM_WAIT, &mut refresh).await {
                Ok(done) => break done.map_err(|_| ProxyBodyError::Stream("stream_authorization".into()))?,
                Err(_) if !delivery.check(StreamCheck::Continuity) => return Ok(None),
                Err(_) => {}
            }
        };
        let since = std::time::Instant::now();
        loop {
            if !delivery.check(StreamCheck::Continuity) {
                return Ok(None);
            }
            if delivery.check(StreamCheck::Ready) {
                return Ok(Some(bytes));
            }
            // After a first refusal wait locally for the independent watcher.
            // After a success that already aged out, the next attempt is due.
            tokio::time::sleep(NATIVE_STREAM_WAIT).await;
            if authorized || since.elapsed() >= StreamDelivery::RETRY {
                break;
            }
        }
    }
}

struct ChannelBody {
    receiver: Option<tokio::sync::mpsc::Receiver<Bytes>>,
    delivery: Option<StreamDelivery>,
    notice: Option<ProducerNotice>,
    waiting: Option<WaitingChunk>,
    tail: EventTail,
}

impl ChannelBody {
    fn new(receiver: tokio::sync::mpsc::Receiver<Bytes>, delivery: Option<StreamDelivery>) -> Self {
        let notice = delivery.as_ref().map(producer_notice);
        Self { receiver: Some(receiver), delivery, notice, waiting: None, tail: EventTail::default() }
    }

    fn revoke(&mut self, mut revoked: Vec<u8>) -> Frame<Bytes> {
        // Drop queued data and unblock the sender before the one terminal event.
        self.receiver.take();
        if self.tail.partial() {
            revoked.splice(..0, *b"\n\n");
        }
        Frame::data(Bytes::from(revoked))
    }

    fn data(&mut self, bytes: Bytes) -> Frame<Bytes> {
        self.tail.push(&bytes);
        Frame::data(bytes)
    }

    fn fail_closed(&mut self) -> Poll<Option<Result<Frame<Bytes>, ProxyBodyError>>> {
        self.receiver.take();
        Poll::Ready(Some(Err(ProxyBodyError::Stream("stream_authorization".into()))))
    }
}

impl Body for ChannelBody {
    type Data = Bytes;
    type Error = ProxyBodyError;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let this = self.as_mut().get_mut();
        let Some(receiver) = this.receiver.as_mut() else { return Poll::Ready(None) };
        let Some(delivery) = this.delivery.as_ref() else {
            return receiver.poll_recv(cx).map(|part| part.map(|bytes| Ok(Frame::data(bytes))));
        };
        if this.waiting.is_none() {
            let bytes = match receiver.poll_recv(cx) {
                Poll::Ready(Some(bytes)) => bytes,
                Poll::Ready(None) => return Poll::Ready(None),
                Poll::Pending => loop {
                    let Some(notice) = this.notice.as_mut() else { return this.fail_closed() };
                    if !std::task::ready!(notice.as_mut().poll(cx)) {
                        return Poll::Ready(Some(Ok(this.revoke((delivery.revoked)()))));
                    }
                    this.notice = Some(producer_notice(delivery));
                    if !this.tail.partial() {
                        return Poll::Ready(Some(Ok(Frame::data(Bytes::from_static(EVENT_STREAM_NUDGE)))));
                    }
                },
            };
            if delivery.check(StreamCheck::Ready) {
                return Poll::Ready(Some(Ok(this.data(bytes))));
            }
            this.waiting = Some(Box::pin(revalidate_chunk(delivery.clone(), bytes)));
        }
        let Some(pending) = this.waiting.as_mut() else { return this.fail_closed() };
        let result = std::task::ready!(pending.as_mut().poll(cx));
        this.waiting = None;
        match result {
            Ok(Some(bytes)) => Poll::Ready(Some(Ok(this.data(bytes)))),
            Ok(None) => Poll::Ready(Some(Ok(this.revoke((delivery.revoked)())))),
            Err(error) => {
                this.receiver.take();
                Poll::Ready(Some(Err(error)))
            }
        }
    }
}

#[cfg(test)]
#[path = "native_body_pressure_tests.rs"]
mod native_body_pressure_tests;
