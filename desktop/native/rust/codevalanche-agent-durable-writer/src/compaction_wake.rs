//! A one-shot wake from the acknowledged signed head. No file reads and no blocking sends.
use crate::CommittedHead;
use std::io;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    mpsc::{self, Receiver, SyncSender},
    OnceLock,
};

#[derive(Default)]
pub(super) struct CompactionWake {
    at_bytes: AtomicU64,
    wake: OnceLock<SyncSender<()>>,
}

pub(super) fn live_bytes(head: &CommittedHead) -> Option<u64> {
    let document = head.document();
    Some(
        document["eventsBytes"]
            .as_u64()?
            .saturating_add(document["auditBytes"].as_u64()?),
    )
}

impl CompactionWake {
    pub fn subscribe(&self) -> io::Result<Receiver<()>> {
        let (send, receive) = mpsc::sync_channel(1);
        self.wake
            .set(send)
            .map_err(|_| io::Error::from(io::ErrorKind::AlreadyExists))?;
        Ok(receive)
    }

    pub fn arm(&self, threshold: u64, head: Option<&CommittedHead>) {
        self.at_bytes.store(threshold, Ordering::Release);
        if let Some(head) = head {
            self.observe(head);
        }
    }

    pub fn observe(&self, head: &CommittedHead) {
        let target = self.at_bytes.load(Ordering::Acquire);
        if target > 0
            && live_bytes(head).is_some_and(|bytes| bytes >= target)
            && self
                .at_bytes
                .compare_exchange(target, 0, Ordering::AcqRel, Ordering::Relaxed)
                .is_ok()
        {
            if let Some(wake) = self.wake.get() {
                let _ = wake.try_send(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn head(events: u64, audit: u64) -> CommittedHead {
        CommittedHead {
            log_id: "pressure-fixture".into(),
            key_id: "pressure-fixture".into(),
            document: json!({ "eventsBytes": events, "auditBytes": audit }),
        }
    }

    #[test]
    fn compaction_wake_uses_both_durable_lengths_and_coalesces_until_rearmed() {
        let wake = CompactionWake::default();
        let receive = wake.subscribe().unwrap();
        assert!(wake.subscribe().is_err());
        wake.arm(12, Some(&head(8, 3)));
        assert_eq!(receive.try_recv(), Err(mpsc::TryRecvError::Empty));
        wake.observe(&head(8, 4));
        assert_eq!(receive.try_recv(), Ok(()));
        wake.observe(&head(50, 50));
        assert_eq!(receive.try_recv(), Err(mpsc::TryRecvError::Empty));
        wake.arm(80, Some(&head(50, 50)));
        assert_eq!(receive.try_recv(), Ok(()));
        wake.arm(0, Some(&head(50, 50)));
        assert_eq!(receive.try_recv(), Err(mpsc::TryRecvError::Empty));
    }
}
