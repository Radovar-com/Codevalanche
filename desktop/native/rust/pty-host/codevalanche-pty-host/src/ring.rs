//! The bound on PTY output, expressed as a type.
//!
//! A PTY child can produce output faster than any client consumes it (`yes`,
//! a build log, a runaway loop). The reader thread must never block on the
//! client — if it did, the ConPTY pipe would back up and the child would stall
//! on a stuck UI. So the reader always drains the pipe into THIS structure,
//! which has a hard capacity: when it is full, the OLDEST bytes are evicted and
//! counted. Memory is bounded by construction rather than by the client
//! behaving well, and the loss is reported to the client instead of hidden.

use std::collections::VecDeque;

#[derive(Debug)]
pub struct BoundedOutputRing {
    capacity: usize,
    buffer: VecDeque<u8>,
    total_bytes: u64,
    dropped_bytes: u64,
    dropped_reported: u64,
    delivered_bytes: u64,
    peak_buffered_bytes: usize,
}

/// What one drain took out of the ring.
#[derive(Debug, PartialEq, Eq)]
pub struct RingChunk {
    pub data: Vec<u8>,
    /// Bytes evicted since the previous drain — the client learns about the
    /// gap immediately before the chunk that follows it.
    pub dropped_before: u64,
}

impl BoundedOutputRing {
    pub fn new(capacity: usize) -> Self {
        assert!(capacity > 0, "a zero-capacity ring would drop everything");
        Self {
            capacity,
            buffer: VecDeque::new(),
            total_bytes: 0,
            dropped_bytes: 0,
            dropped_reported: 0,
            delivered_bytes: 0,
            peak_buffered_bytes: 0,
        }
    }

    /// Accepts child output. NEVER blocks, NEVER grows past `capacity`.
    #[expect(
        clippy::indexing_slicing,
        reason = "discarded is data.len() minus a positive capacity, so the tail begins within data"
    )]
    pub fn push(&mut self, data: &[u8]) {
        self.total_bytes += data.len() as u64;

        // A single write larger than the whole ring: keep only its tail. The
        // most recent bytes are the ones a terminal viewer needs.
        let accepted = if data.len() > self.capacity {
            let discarded = data.len() - self.capacity;
            self.dropped_bytes += discarded as u64 + self.buffer.len() as u64;
            self.buffer.clear();
            &data[discarded..]
        } else {
            data
        };

        let overflow = (self.buffer.len() + accepted.len()).saturating_sub(self.capacity);
        if overflow > 0 {
            self.buffer.drain(..overflow);
            self.dropped_bytes += overflow as u64;
        }
        self.buffer.extend(accepted);

        debug_assert!(self.buffer.len() <= self.capacity);
        if self.buffer.len() > self.peak_buffered_bytes {
            self.peak_buffered_bytes = self.buffer.len();
        }
    }

    /// Takes up to `max_bytes` for delivery. `None` when there is nothing to
    /// send AND nothing to confess.
    pub fn drain(&mut self, max_bytes: usize) -> Option<RingChunk> {
        let dropped_before = self.dropped_bytes - self.dropped_reported;
        if self.buffer.is_empty() && dropped_before == 0 {
            return None;
        }
        self.dropped_reported = self.dropped_bytes;
        let take = max_bytes.min(self.buffer.len());
        let data: Vec<u8> = self.buffer.drain(..take).collect();
        self.delivered_bytes += data.len() as u64;
        Some(RingChunk {
            data,
            dropped_before,
        })
    }

    pub fn is_empty(&self) -> bool {
        self.buffer.is_empty() && self.dropped_bytes == self.dropped_reported
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }
    pub fn total_bytes(&self) -> u64 {
        self.total_bytes
    }
    pub fn dropped_bytes(&self) -> u64 {
        self.dropped_bytes
    }
    pub fn delivered_bytes(&self) -> u64 {
        self.delivered_bytes
    }
    pub fn peak_buffered_bytes(&self) -> usize {
        self.peak_buffered_bytes
    }
    /// Currently held, neither delivered nor dropped. Together with the two
    /// counters above this closes the byte accounting exactly.
    pub fn buffered_bytes(&self) -> usize {
        self.buffer.len()
    }
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "each fixture deliberately buffers bytes before asserting the resulting drain"
)]
mod tests {
    use super::*;

    #[test]
    fn an_infinitely_chatty_child_cannot_grow_memory() {
        let mut ring = BoundedOutputRing::new(1024);
        // 8 MiB pushed through a 1 KiB ring, with no drain at all.
        for _ in 0..8192 {
            ring.push(&[b'x'; 1024]);
        }
        assert_eq!(ring.total_bytes(), 8 * 1024 * 1024);
        assert!(
            ring.peak_buffered_bytes() <= ring.capacity(),
            "peak {} exceeded capacity {}",
            ring.peak_buffered_bytes(),
            ring.capacity()
        );
        assert_eq!(ring.dropped_bytes(), 8 * 1024 * 1024 - 1024);
    }

    #[test]
    fn a_single_write_larger_than_the_ring_keeps_its_tail() {
        let mut ring = BoundedOutputRing::new(4);
        ring.push(b"abcdefghij");
        let chunk = ring.drain(64).unwrap();
        assert_eq!(chunk.data, b"ghij", "the newest bytes survive");
        assert_eq!(chunk.dropped_before, 6);
    }

    #[test]
    fn eviction_is_oldest_first_and_counted_exactly() {
        let mut ring = BoundedOutputRing::new(4);
        ring.push(b"ab");
        ring.push(b"cde");
        let chunk = ring.drain(64).unwrap();
        assert_eq!(chunk.data, b"bcde");
        assert_eq!(chunk.dropped_before, 1);
    }

    #[test]
    fn loss_is_reported_exactly_once() {
        let mut ring = BoundedOutputRing::new(2);
        ring.push(b"abcd");
        assert_eq!(ring.drain(64).unwrap().dropped_before, 2);
        ring.push(b"ef");
        assert_eq!(
            ring.drain(64).unwrap().dropped_before,
            0,
            "already-confessed loss must not be re-reported"
        );
    }

    #[test]
    fn drain_respects_the_frame_chunk_limit() {
        let mut ring = BoundedOutputRing::new(1024);
        ring.push(&[b'y'; 1000]);
        let chunk = ring.drain(256).unwrap();
        assert_eq!(chunk.data.len(), 256);
        assert!(!ring.is_empty());
    }

    #[test]
    fn an_idle_ring_yields_nothing_rather_than_an_empty_frame() {
        let mut ring = BoundedOutputRing::new(16);
        assert!(ring.drain(64).is_none());
        assert!(ring.is_empty());
    }

    #[test]
    fn accounting_adds_up_across_pressure() {
        let mut ring = BoundedOutputRing::new(64);
        for _ in 0..100 {
            ring.push(&[b'z'; 50]);
        }
        // Mid-flight the identity includes what is still held.
        assert_eq!(
            ring.delivered_bytes() + ring.dropped_bytes() + ring.buffered_bytes() as u64,
            ring.total_bytes(),
            "buffered bytes must be accounted for, not treated as lost"
        );
        while let Some(chunk) = ring.drain(16) {
            let _ = chunk;
        }
        assert_eq!(ring.buffered_bytes(), 0);
        assert_eq!(
            ring.delivered_bytes() + ring.dropped_bytes(),
            ring.total_bytes(),
            "every byte is either delivered or confessed"
        );
    }
}
