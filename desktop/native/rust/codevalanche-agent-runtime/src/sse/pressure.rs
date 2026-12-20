//! Single producer per viewer. A slot alone is not a memory budget.
use super::{protocol::HIGH_WATER_MARK, wake::Wake};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    mpsc::{SyncSender, TrySendError},
};
use std::time::Duration;

const QUEUE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct Pressure {
    bytes: AtomicUsize,
    waiting: AtomicBool,
}

impl Pressure {
    pub(crate) fn release(&self, bytes: usize, queued: &AtomicUsize, wake: &Wake) {
        self.bytes.fetch_sub(bytes, Ordering::SeqCst);
        if queued.fetch_sub(1, Ordering::AcqRel) >= HIGH_WATER_MARK
            || self.waiting.load(Ordering::SeqCst)
        {
            wake.notify();
        }
    }

    /// SSE is a byte stream. An unusually large packet can span several HTTP
    /// writes. Keep UTF-8 intact and finish the packet before the next event.
    pub(crate) fn write(
        &self,
        mut bytes: Vec<u8>,
        sender: &SyncSender<Vec<u8>>,
        queued: &AtomicUsize,
        wake: &Wake,
        detached: &AtomicBool,
        interrupted: impl Fn() -> bool,
    ) -> bool {
        let mut start = 0;
        loop {
            let mut end = (start + QUEUE_BYTES).min(bytes.len());
            while end > start && end < bytes.len() && bytes[end] & 0xc0 == 0x80 {
                end -= 1;
            }
            if end == start && start < bytes.len() {
                end = (start + QUEUE_BYTES).min(bytes.len());
            }
            let len = end - start;
            let has_room = || {
                self.bytes.load(Ordering::SeqCst) <= QUEUE_BYTES - len
                    && queued.load(Ordering::Acquire) < HIGH_WATER_MARK
            };
            // Only the writer increases the counters. The normal case needs
            // neither the wake mutex nor a waiter registration.
            while !has_room() {
                if interrupted() {
                    return false;
                }
                let before = wake.generation();
                self.waiting.store(true, Ordering::SeqCst);
                if !has_room() {
                    wake.wait_since(before, Duration::MAX, &interrupted);
                }
                self.waiting.store(false, Ordering::SeqCst);
            }
            if interrupted() {
                return false;
            }
            let mut packet = if start == 0 && end == bytes.len() {
                std::mem::take(&mut bytes).into_boxed_slice().into_vec()
            } else {
                bytes[start..end].to_vec()
            };
            loop {
                // Reserve before publication. A reader may consume immediately.
                self.bytes.fetch_add(len, Ordering::SeqCst);
                queued.fetch_add(1, Ordering::AcqRel);
                match sender.try_send(packet) {
                    Ok(()) => break,
                    Err(TrySendError::Disconnected(_)) => {
                        self.release(len, queued, wake);
                        detached.store(true, Ordering::Release);
                        return false;
                    }
                    Err(TrySendError::Full(unsent)) => {
                        // Allow a transport smaller than the protocol window.
                        // Roll back before waiting and keep the original packet.
                        self.release(len, queued, wake);
                        packet = unsent;
                        let before = wake.generation();
                        self.waiting.store(true, Ordering::SeqCst);
                        wake.wait_since(before, Duration::from_millis(10), &interrupted);
                        self.waiting.store(false, Ordering::SeqCst);
                        if interrupted() {
                            return false;
                        }
                    }
                }
            }
            if end >= bytes.len() {
                return true;
            }
            start = end;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn smaller_transport_retries_without_losing_the_blocked_packet() {
        let pressure = Pressure::default();
        let queued = AtomicUsize::new(0);
        let detached = AtomicBool::new(false);
        let wake = Wake::default();
        let (sender, receiver) = mpsc::sync_channel(1);
        let publish = |packet| pressure.write(packet, &sender, &queued, &wake, &detached, || false);
        assert!(publish(vec![1]));
        std::thread::scope(|scope| {
            let writer = scope.spawn(|| publish(vec![2; 1024]));
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while !pressure.waiting.load(Ordering::SeqCst) && !writer.is_finished() {
                assert!(std::time::Instant::now() < deadline);
                std::thread::yield_now();
            }
            assert_eq!(receiver.recv().unwrap(), vec![1]);
            pressure.release(1, &queued, &wake);
            assert!(writer.join().unwrap());
        });
        assert_eq!(receiver.try_recv().unwrap(), vec![2; 1024]);
        pressure.release(1024, &queued, &wake);
        assert_eq!(queued.load(Ordering::Acquire), 0);
        assert_eq!(pressure.bytes.load(Ordering::SeqCst), 0);
    }
}
