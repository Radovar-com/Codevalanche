//! `endDeviceConnections` (opus/dispozitive-17d): what a revoked device still
//! holds open ends now, not at its next poll.
//!
//! Every authenticated request registers under its device id for as long as
//! it is answered (the handler's future and, for streams, the response body).
//! A revocation fires that device's signal: a request still waiting on the
//! engine answers 401 `unauthorized` at once, and a stream ends. Another
//! device's requests are never touched. A keep-alive socket between requests
//! needs nothing: its next request fails the signature check.
use std::collections::HashMap;
use std::pin::Pin;
use std::sync::Mutex;
use std::task::{Context, Poll};

use bytes::Bytes;
use hyper::body::{Body, Frame};
use tokio::sync::watch;

use crate::registry::DeviceConnections;

/// Revocation signals per device.
#[derive(Default)]
pub struct DeviceConnectionTracker {
    devices: Mutex<HashMap<String, watch::Sender<bool>>>,
}

impl DeviceConnectionTracker {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, watch::Sender<bool>>> {
        self.devices.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// A signal that turns `true` when this device is revoked.
    pub fn subscribe(&self, device_id: &str) -> watch::Receiver<bool> {
        let mut devices = self.lock();
        // Devices nobody is waiting on are forgotten, so the map stays small.
        devices.retain(|_, sender| sender.receiver_count() > 0);
        devices
            .entry(device_id.to_owned())
            .or_insert_with(|| watch::channel(false).0)
            .subscribe()
    }

    /// Requests currently registered (tests).
    pub fn open_for(&self, device_id: &str) -> usize {
        self.lock().get(device_id).map_or(0, watch::Sender::receiver_count)
    }
}

impl DeviceConnections for DeviceConnectionTracker {
    fn end_device_connections(&self, device_id: &str) {
        if let Some(sender) = self.lock().remove(device_id) {
            let _ = sender.send(true);
        }
    }
}

/// Resolves when the signal fires (or its sender is gone after firing).
pub async fn revoked(mut signal: watch::Receiver<bool>) {
    loop {
        if *signal.borrow_and_update() {
            return;
        }
        if signal.changed().await.is_err() {
            // Sender dropped without firing: only `end_device_connections`
            // drops a sender that has receivers, and it fires first.
            if *signal.borrow() {
                return;
            }
            std::future::pending::<()>().await;
        }
    }
}

/// A response body that ends when its device is revoked.
pub struct RevocableBody<B> {
    inner: B,
    signal: Pin<Box<dyn std::future::Future<Output = ()> + Send + Sync>>,
    ended: bool,
}

impl<B> RevocableBody<B> {
    pub fn new(inner: B, signal: watch::Receiver<bool>) -> Self {
        Self { inner, signal: Box::pin(revoked(signal)), ended: false }
    }
}

impl<B> Body for RevocableBody<B>
where
    B: Body<Data = Bytes> + Unpin,
{
    type Data = Bytes;
    type Error = B::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, B::Error>>> {
        if self.ended {
            return Poll::Ready(None);
        }
        if self.signal.as_mut().poll(cx).is_ready() {
            self.ended = true;
            return Poll::Ready(None);
        }
        Pin::new(&mut self.inner).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.ended || self.inner.is_end_stream()
    }
}
