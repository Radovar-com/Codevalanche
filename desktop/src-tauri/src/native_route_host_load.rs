//! `GET /api/codevalanche-desktop/host-load`: PC resources for a paired phone
//! or another PC, reached through the phone bridge's signed read
//! `/companion/host-load` (in process, `mobile_bridge/rust_host.rs`).
//!
//! Each request renews the bridge's 15 s watcher lease: while requests come
//! in the sampler runs, when they stop it stops by itself. The first request
//! waits up to 1.5 s for the first snapshot. Answers
//! `{ ok: true, snapshot: HostLoadSnapshot | null }`.
//!
//! It has no row of its own: the Storage row (`native_route_storage.rs`),
//! the other read of what this computer has, answers this path too, under
//! the same switch and with the same profile.
use crate::proxy::http_ingress::extensions::ExtensionResponse;
use serde_json::Value;
use serde_json::json;

pub const PATH: &str = "/api/codevalanche-desktop/host-load";

pub struct HostLoadRoute;

fn answer(body: &Value) -> ExtensionResponse {
    ExtensionResponse {
        status: 200,
        headers: vec![
            ("content-type".to_owned(), "application/json".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned()),
        ],
        body: serde_json::to_vec(body).unwrap_or_default(),
    }
}

impl HostLoadRoute {
    pub fn get(&self) -> ExtensionResponse {
        let service = crate::host_load::service();
        service.watch(crate::host_load::BRIDGE_WATCHER, crate::host_load::BRIDGE_LEASE);
        let snapshot = service.latest_within(crate::host_load::FIRST_SNAPSHOT_WAIT);
        answer(&json!({ "ok": true, "snapshot": snapshot }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_read_answers_a_snapshot_and_takes_a_lease() {
        let _shared = crate::host_load::shared_sampler_test_guard();
        let response = HostLoadRoute.get();
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["snapshot"]["v"], 1, "the first read waits for the first snapshot");
        // The read is a lease: the sampler runs now and stops by itself later.
        assert!(crate::host_load::service().watchers() >= 1);
        crate::host_load::service().unwatch(crate::host_load::BRIDGE_WATCHER);
    }
}
