//! `GET /api/codevalanche-desktop/host-load`: PC resources for a paired phone
//! or another PC, reached through the phone bridge's signed read
//! `/companion/host-load` (in process, `mobile_bridge/rust_host.rs`).
//!
//! Each request renews the bridge's 15 s watcher lease: while requests come
//! in the sampler runs, when they stop it stops by itself. The first request
//! waits up to 1.5 s for the first snapshot. Answers
//! `{ ok: true, snapshot: HostLoadSnapshot | null }`.
use crate::proxy::http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse};
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf, sync::Arc};

pub const PATH: &str = "/api/codevalanche-desktop/host-load";
/// The same switch as the other routes whose domain runs in Rust.
pub const FLAG: &str = super::rust_domains::FLAG;
const USER_DATA_DIR: &str = "CODEVALANCHE_DESKTOP_USER_DATA_DIR";

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if environment.get(FLAG).copied() != Some("1") {
        return None;
    }
    if let Some(profile) = environment.get(USER_DATA_DIR).map(|p| PathBuf::from(p.trim())).filter(|p| p.is_absolute()) {
        crate::host_load::note_profile(profile);
    }
    Some(Arc::new(HostLoadRoute))
}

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

impl ExtensionHandler for HostLoadRoute {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "desktop.settings_read")]
    }
    fn matches(&self, path: &str) -> bool {
        path == PATH
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        match *request.method {
            http::Method::GET => Ok(self.get()),
            _ => Err("host_load_method"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_route_is_off_without_its_switch_and_answers_a_snapshot_with_it() {
        let _shared = crate::host_load::shared_sampler_test_guard();
        assert!(build(&HashMap::new()).is_none());
        let route = build(&HashMap::from([(FLAG, "1")])).expect("built");
        assert!(route.matches(PATH));
        assert!(!route.matches("/api/codevalanche-desktop/host-load/x"));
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
