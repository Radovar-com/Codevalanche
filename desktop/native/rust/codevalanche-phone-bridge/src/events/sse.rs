//! The outbound side of a server-sent-events response: a bounded queue the
//! bridge writes into and the HTTP body (`hyper::body::Body`) the listener
//! serves. The queue plays the role of the Node socket buffer:
//!
//! - [`SseWriter::write_budgeted`] is agent C's `OutboundBudget`: past 1000
//!   queued writes or 8 MB the client is disconnected so it resumes, instead
//!   of memory growing behind a slow or stalled reader.
//! - [`SseWriter::write_paced`] is the paged stream's `await drain`: it waits
//!   until the reader catches up, or until the reader is gone.

use bytes::Bytes;
use hyper::body::{Body, Frame};
use std::collections::VecDeque;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::Duration;
use tokio::sync::Notify;

/// Agent C's budget: at most this many writes, or bytes, waiting per client.
pub const MAX_QUEUED_ITEMS: usize = 1000;
pub const MAX_QUEUED_BYTES: usize = 8 * 1024 * 1024;
/// The paged stream waits for the reader past this many queued bytes (Node's
/// writable high-water mark).
const PACED_HIGH_WATER_BYTES: usize = 16 * 1024;

#[derive(Default)]
struct State {
    items: VecDeque<Bytes>,
    bytes: usize,
    writer_closed: bool,
    reader_closed: bool,
    aborted: bool,
    waker: Option<Waker>,
}

struct Shared {
    state: Mutex<State>,
    reader_progress: Notify,
}

/// The sizes at the moment a client went over budget.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OverBudget {
    pub queued_items: usize,
    pub queued_bytes: usize,
}

/// The writing half; dropping it ends the stream cleanly.
pub struct SseWriter {
    shared: Arc<Shared>,
    max_items: usize,
    max_bytes: usize,
    exceeded: Option<OverBudget>,
}

/// The reading half: the HTTP response body.
pub struct SseBody {
    shared: Arc<Shared>,
}

/// A new stream with agent C's default budget.
pub fn sse_channel() -> (SseWriter, SseBody) {
    sse_channel_with_budget(MAX_QUEUED_ITEMS, MAX_QUEUED_BYTES)
}

pub fn sse_channel_with_budget(max_items: usize, max_bytes: usize) -> (SseWriter, SseBody) {
    let shared = Arc::new(Shared { state: Mutex::new(State::default()), reader_progress: Notify::new() });
    (SseWriter { shared: shared.clone(), max_items, max_bytes, exceeded: None }, SseBody { shared })
}

/// `event: <name>\ndata: <json>\n\n`, with an `id:` line when resuming.
pub fn sse_event(event: &str, data: &serde_json::Value, id: Option<u64>) -> Bytes {
    let data = crate::policy::js::to_json(data);
    let id = id.map(|id| format!("id: {id}\n")).unwrap_or_default();
    Bytes::from(format!("{id}event: {event}\ndata: {data}\n\n"))
}

impl SseWriter {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.shared.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The reader is still there and nothing disconnected it.
    pub fn is_open(&self) -> bool {
        let state = self.lock();
        !state.reader_closed && !state.aborted && !state.writer_closed
    }

    pub fn over_budget(&self) -> Option<OverBudget> {
        self.exceeded
    }

    pub fn queued(&self) -> (usize, usize) {
        let state = self.lock();
        (state.items.len(), state.bytes)
    }

    fn push(&self, chunk: Bytes) -> bool {
        let mut state = self.lock();
        if state.reader_closed || state.aborted || state.writer_closed {
            return false;
        }
        state.bytes += chunk.len();
        state.items.push_back(chunk);
        if let Some(waker) = state.waker.take() {
            waker.wake();
        }
        true
    }

    /// Write one chunk under the budget. `false`: the client is gone, or was
    /// over budget and has just been disconnected.
    pub fn write_budgeted(&mut self, chunk: Bytes) -> bool {
        if self.exceeded.is_some() || !self.push(chunk) {
            return false;
        }
        let mut state = self.lock();
        if state.items.len() > self.max_items || state.bytes > self.max_bytes {
            let sizes = OverBudget { queued_items: state.items.len(), queued_bytes: state.bytes };
            state.aborted = true;
            state.items.clear();
            state.bytes = 0;
            if let Some(waker) = state.waker.take() {
                waker.wake();
            }
            drop(state);
            self.exceeded = Some(sizes);
            return false;
        }
        true
    }

    /// Before a long backlog: wait while more than half the budget is queued
    /// and the reader keeps taking from it. `false`: it took nothing for
    /// `stall`, so the budget alone decides from here.
    pub async fn make_room(&self, stall: Duration) -> bool {
        loop {
            let progressed = self.shared.reader_progress.notified();
            {
                let state = self.lock();
                let roomy = state.items.len() <= self.max_items / 2 && state.bytes <= self.max_bytes / 2;
                if roomy || state.reader_closed || state.aborted {
                    return true;
                }
            }
            if tokio::time::timeout(stall, progressed).await.is_err() {
                return false;
            }
        }
    }

    /// Write one chunk, then wait while the reader is behind ("await drain or
    /// disconnect: never hold an upstream cursor behind a dead socket").
    pub async fn write_paced(&mut self, chunk: Bytes) -> bool {
        if !self.push(chunk) {
            return false;
        }
        loop {
            let progressed = self.shared.reader_progress.notified();
            {
                let state = self.lock();
                if state.reader_closed || state.aborted {
                    return false;
                }
                if state.bytes <= PACED_HIGH_WATER_BYTES {
                    return true;
                }
            }
            progressed.await;
        }
    }

    /// End the stream after what is queued.
    pub fn close(&mut self) {
        let mut state = self.lock();
        state.writer_closed = true;
        if let Some(waker) = state.waker.take() {
            waker.wake();
        }
    }

    /// Resolves when the reader went away (the client closed the socket).
    pub async fn closed(&self) {
        loop {
            let progressed = self.shared.reader_progress.notified();
            if self.lock().reader_closed {
                return;
            }
            progressed.await;
        }
    }
}

impl Drop for SseWriter {
    fn drop(&mut self) {
        self.close();
    }
}

impl SseBody {
    /// The next chunk, for tests and non-hyper consumers.
    pub async fn next_chunk(&mut self) -> Option<Bytes> {
        std::future::poll_fn(|cx| Pin::new(&mut *self).poll_frame(cx)).await.and_then(|frame| frame.ok()).and_then(|frame| frame.into_data().ok())
    }
}

impl Drop for SseBody {
    fn drop(&mut self) {
        let mut state = self.shared.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        state.reader_closed = true;
        state.items.clear();
        state.bytes = 0;
        drop(state);
        self.shared.reader_progress.notify_waiters();
    }
}

impl Body for SseBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, std::io::Error>>> {
        let mut state = self.shared.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(chunk) = state.items.pop_front() {
            state.bytes = state.bytes.saturating_sub(chunk.len());
            drop(state);
            self.shared.reader_progress.notify_waiters();
            return Poll::Ready(Some(Ok(Frame::data(chunk))));
        }
        if state.aborted {
            return Poll::Ready(Some(Err(std::io::Error::new(std::io::ErrorKind::ConnectionAborted, "stream_client_over_budget"))));
        }
        if state.writer_closed {
            return Poll::Ready(None);
        }
        state.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}
