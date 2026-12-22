//! "Once this answer has left": a one-shot signal a response carries, so an
//! action that would cut the answer's own way out (a device removing itself
//! drops its relay keys and ends its streams) waits until the answer is out.
//!
//! On the home connection the response body fires it when hyper has taken
//! its last frame; over the relay the relay runtime fires it after the
//! sealed reply frame was sent (the in-process relay handler disarms the
//! body trigger first, since it reads the body long before sending).
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use bytes::Bytes;
use hyper::body::{Body, Frame};
use tokio::sync::oneshot;

struct State {
    sender: Option<oneshot::Sender<()>>,
    body_armed: bool,
}

/// Cloneable handle; the first [`AfterSent::fire`] wins.
#[derive(Clone)]
pub struct AfterSent(Arc<Mutex<State>>);

impl AfterSent {
    pub fn new() -> (Self, oneshot::Receiver<()>) {
        let (sender, receiver) = oneshot::channel();
        (Self(Arc::new(Mutex::new(State { sender: Some(sender), body_armed: true }))), receiver)
    }

    pub fn fire(&self) {
        if let Some(sender) = self.0.lock().unwrap_or_else(|e| e.into_inner()).sender.take() {
            let _ = sender.send(());
        }
    }

    /// The relay sends the answer later than it reads the body: from now on
    /// only an explicit [`Self::fire`] counts.
    pub fn disarm_body(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).body_armed = false;
    }

    fn fire_from_body(&self) {
        let armed = self.0.lock().unwrap_or_else(|e| e.into_inner()).body_armed;
        if armed {
            self.fire();
        }
    }
}

impl std::fmt::Debug for AfterSent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AfterSent")
    }
}

impl PartialEq for AfterSent {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for AfterSent {}

/// A body that fires its [`AfterSent`] once its last frame has been taken.
pub struct FiresWhenTaken<B> {
    inner: B,
    after: AfterSent,
}

impl<B> FiresWhenTaken<B> {
    pub fn new(inner: B, after: AfterSent) -> Self {
        Self { inner, after }
    }
}

impl<B> Body for FiresWhenTaken<B>
where
    B: Body<Data = Bytes> + Unpin,
{
    type Data = Bytes;
    type Error = B::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, B::Error>>> {
        let polled = Pin::new(&mut self.inner).poll_frame(cx);
        if matches!(polled, Poll::Ready(None)) || (matches!(polled, Poll::Ready(Some(_))) && self.inner.is_end_stream()) {
            self.after.fire_from_body();
        }
        polled
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }
}

impl<B> Drop for FiresWhenTaken<B> {
    /// A connection that closes before the end still lets the action run.
    fn drop(&mut self) {
        self.after.fire_from_body();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::{BodyExt, Full};

    #[tokio::test]
    async fn the_body_fires_once_read_and_a_disarmed_body_waits_for_the_explicit_fire() {
        let (after, mut fired) = AfterSent::new();
        let body = FiresWhenTaken::new(Full::new(Bytes::from_static(b"{}")), after.clone());
        assert!(fired.try_recv().is_err());
        assert_eq!(body.collect().await.unwrap().to_bytes(), Bytes::from_static(b"{}"));
        assert!(fired.try_recv().is_ok());

        let (after, mut fired) = AfterSent::new();
        after.disarm_body();
        let body = FiresWhenTaken::new(Full::new(Bytes::from_static(b"{}")), after.clone());
        let _ = body.collect().await.unwrap();
        assert!(fired.try_recv().is_err(), "the relay has not sent it yet");
        after.fire();
        assert!(fired.try_recv().is_ok());
    }
}
