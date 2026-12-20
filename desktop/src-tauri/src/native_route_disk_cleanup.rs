//! `/api/codevalanche-desktop/disk-cleanup` answered by the process's one
//! cleanup owner (`fn7_host::cleanup`), the same service its schedule runs.
//! Without that owner the row is absent and Node keeps the route.
use crate::fn7_host::cleanup;
use crate::proxy::{
    cookies,
    http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse},
};
use codevalanche_desktop_host_domain::cleanup::CleanupService;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};

pub const PATH: &str = "/api/codevalanche-desktop/disk-cleanup";
pub const MAX_BODY: usize = 1024 * 1024;

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if environment.get(cleanup::FLAG).copied() != Some("1") {
        return None;
    }
    cleanup::service().map(|service| Arc::new(DiskCleanupRoute { service }) as _)
}

pub struct DiskCleanupRoute {
    pub service: Arc<CleanupService>,
}

fn json_answer(status: u16, body: Value, no_store: bool) -> ExtensionResponse {
    let mut headers = vec![("content-type".to_owned(), "application/json".to_owned())];
    if no_store {
        headers.push(("cache-control".into(), "no-store".into()));
    }
    ExtensionResponse {
        status,
        headers,
        body: serde_json::to_vec(&body).expect("JSON value"),
    }
}

impl DiskCleanupRoute {
    /// Node's `getDiskCleanupState`.
    pub fn get(&self, now_ms: i64) -> ExtensionResponse {
        if !self.service.enabled() {
            return json_answer(200, json!({"ok":true,"enabled":false}), false);
        }
        let Some(usage) = self.service.usage(now_ms) else {
            // `nativeSmallToolsHttp`: the in-process core failed to answer.
            let code = "native_small_tools_transport_failed";
            return json_answer(
                500,
                json!({"ok":false,"error":code,"errorInfo":{"code":code,"supportCode":"CV-ACTION-001","messageKey":"studio.failure.generic","retryable":true}}),
                true,
            );
        };
        json_answer(
            200,
            json!({"ok":true,"enabled":true,"usage":usage,"last":self.service.last_report()}),
            false,
        )
    }
    /// Node's `postDiskCleanupRun`.
    pub fn post(&self, body: &[u8], now_ms: i64) -> ExtensionResponse {
        let action = serde_json::from_slice::<Value>(body)
            .ok()
            .and_then(|body| body.get("action").cloned());
        if action.as_ref().and_then(Value::as_str) != Some("run") {
            return json_answer(400, json!({"ok":false,"error":"unsupported_action"}), false);
        }
        match self.service.run_now(now_ms) {
            Some(report) => json_answer(200, json!({"ok":true,"report":report}), false),
            None => json_answer(409, json!({"ok":false,"error":"unavailable"}), false),
        }
    }
}

impl ExtensionHandler for DiskCleanupRoute {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[
            ("GET", "desktop.settings_read"),
            ("POST", "desktop.settings_write"),
        ]
    }
    fn matches(&self, path: &str) -> bool {
        path == PATH
    }
    fn max_body(&self, method: &http::Method, _: &'static str) -> usize {
        if *method == http::Method::POST {
            MAX_BODY
        } else {
            0
        }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let _in_flight = cleanup::InFlight::enter();
        let now_ms = cookies::now_ms().min(i64::MAX as u64) as i64;
        match *request.method {
            http::Method::GET => Ok(self.get(now_ms)),
            http::Method::POST => Ok(self.post(request.body, now_ms)),
            _ => Err("disk_cleanup_method"),
        }
    }
}
