//! Process-local counts only. No subject, credentials, URL or unbounded labels.
use super::{AccountService, ServiceRequest, ServiceResponse};
use std::cell::Cell;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

#[derive(Clone, Copy)]
pub(crate) enum Reason {
    Request,
    Admission,
    Refresh,
    StreamWait,
    StreamData,
    Follow,
    Queue,
    Quota,
    Draft,
    Power,
    Approvals,
    Badge,
    Account,
    Logout,
    Provider,
    Background,
    Watch,
}

const LABELS: [&str; 17] = [
    "request",
    "admission",
    "refresh",
    "stream_wait",
    "stream_data",
    "follow",
    "queue",
    "quota",
    "draft",
    "power",
    "approvals",
    "badge",
    "account",
    "logout",
    "provider",
    "background",
    "watch",
];

thread_local! {
    static REASON: Cell<Reason> = const { Cell::new(Reason::Request) };
}

pub(crate) fn current() -> Reason {
    REASON.get()
}

/// Only scoped across synchronous calls. Worker jobs copy the label at creation.
pub(crate) fn during<T>(reason: Reason, f: impl FnOnce() -> T) -> T {
    struct Reset(Reason);
    impl Drop for Reset {
        fn drop(&mut self) {
            REASON.set(self.0)
        }
    }
    let _reset = Reset(REASON.replace(reason));
    f()
}

pub(crate) fn route(path: &str) -> Reason {
    if path.ends_with("/prompt-queue/tick") {
        Reason::Queue
    } else if path.ends_with("/agent-coordination") {
        Reason::Draft
    } else if path.contains("automation") {
        Reason::Power
    } else if path.contains("approval") {
        Reason::Approvals
    } else if path.contains("unread") {
        Reason::Badge
    } else if ["usage", "inventory", "accounts"]
        .iter()
        .any(|key| path.contains(key))
    {
        Reason::Quota
    } else if path.contains("background") {
        Reason::Background
    } else {
        Reason::Request
    }
}

#[derive(Default)]
struct Counts {
    cached: AtomicU64,
    joined: AtomicU64,
    started: AtomicU64,
    ok: AtomicU64,
    refused: AtomicU64,
    limited: AtomicU64,
    failed: AtomicU64,
}

#[derive(Default)]
pub(crate) struct Traffic([Counts; LABELS.len()]);

impl Traffic {
    pub(super) fn cached(&self) {
        self.0[current() as usize].cached.fetch_add(1, Relaxed);
    }
    pub(super) fn joined(&self) {
        self.0[current() as usize].joined.fetch_add(1, Relaxed);
    }

    pub(super) fn send(
        &self,
        reason: Reason,
        door: &dyn AccountService,
        request: &ServiceRequest<'_>,
    ) -> Result<ServiceResponse, ()> {
        let row = &self.0[reason as usize];
        row.started.fetch_add(1, Relaxed);
        let reply = door.send(request);
        match reply.as_ref().map(|r| r.status) {
            Ok(200..=299) => &row.ok,
            Ok(401 | 403) => &row.refused,
            Ok(429) => &row.limited,
            _ => &row.failed,
        }
        .fetch_add(1, Relaxed);
        reply
    }

    #[cfg(any(test, feature = "account-idle-probe"))]
    pub(crate) fn snapshot(&self) -> serde_json::Value {
        let mut output = serde_json::json!({});
        for (label, row) in LABELS.iter().zip(&self.0) {
            output[*label] = serde_json::json!({
                "cached": row.cached.load(Relaxed), "joined": row.joined.load(Relaxed),
                "started": row.started.load(Relaxed), "ok": row.ok.load(Relaxed),
                "refused": row.refused.load(Relaxed), "limited": row.limited.load(Relaxed),
                "failed": row.failed.load(Relaxed)
            });
        }
        output
    }
}
