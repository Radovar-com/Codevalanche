//! `/api/codevalanche-desktop/disk-cleanup` answered by the process's one
//! cleanup owner (`fn7_host::cleanup`), the same service its schedule runs.
//! Without that owner the row is absent and Node keeps the route.
use crate::commands::shell_reply::Refused;
use crate::fn7_host::cleanup;
use crate::proxy::{
    cookies,
    http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse},
};
use codevalanche_desktop_host_domain::cleanup::CleanupService;
use serde::{Deserialize, Serialize};
use serde_json::Value;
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

const READ_OK: u16 = 200;
const READ_FAILED: u16 = 500;
const TRANSPORT_FAILED: &str = "native_small_tools_transport_failed";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupRow {
    pub id: String,
    pub max_bytes: u64,
    pub max_age_days: u32,
    pub bytes_before: u64,
    pub bytes_after: u64,
    pub files: usize,
    pub removed_files: usize,
    pub removed_bytes: u64,
    pub kept_recent: usize,
    pub kept_in_use: usize,
    pub failed: usize,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReport {
    pub ran_at_ms: f64,
    pub duration_ms: u64,
    pub dry_run: bool,
    pub truncated: bool,
    pub categories: Vec<CleanupRow>,
}

#[derive(Serialize)]
pub struct CleanupDisabled {
    pub ok: bool,
    pub enabled: bool,
}

#[derive(Serialize)]
pub struct CleanupEnabled {
    pub ok: bool,
    pub enabled: bool,
    pub usage: CleanupReport,
    pub last: Option<CleanupReport>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupErrorCard {
    pub code: String,
    pub support_code: String,
    pub message_key: String,
    pub retryable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupUnread {
    pub ok: bool,
    pub error: String,
    pub error_info: CleanupErrorCard,
}

const RUN_ACTION: &str = "run";
const RUN_OK: u16 = 200;
const RUN_BAD_REQUEST: u16 = 400;
const RUN_UNAVAILABLE: u16 = 409;
const UNSUPPORTED_ACTION: &str = "unsupported_action";
const UNAVAILABLE: &str = "unavailable";

#[derive(Deserialize, Serialize)]
pub struct CleanupRequest {
    pub action: String,
}

#[derive(Serialize)]
pub struct CleanupResult {
    pub ok: bool,
    pub report: CleanupReport,
}

fn json_answer(status: u16, body: impl Serialize, no_store: bool) -> ExtensionResponse {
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
            return json_answer(READ_OK, CleanupDisabled { ok: true, enabled: false }, false);
        }
        let Some(usage) = self.service.usage(now_ms).and_then(|v| serde_json::from_value(v).ok()) else {
            return json_answer(
                READ_FAILED,
                CleanupUnread {
                    ok: false,
                    error: TRANSPORT_FAILED.into(),
                    error_info: CleanupErrorCard {
                        code: TRANSPORT_FAILED.into(),
                        support_code: "CV-ACTION-001".into(),
                        message_key: "studio.failure.generic".into(),
                        retryable: true,
                    },
                },
                true,
            );
        };
        json_answer(
            READ_OK,
            CleanupEnabled {
                ok: true,
                enabled: true,
                usage,
                last: self.service.last_report().and_then(|v| serde_json::from_value(v).ok()),
            },
            false,
        )
    }
    /// Node's `postDiskCleanupRun`.
    pub fn post(&self, body: &[u8], now_ms: i64) -> ExtensionResponse {
        // Keep object-only requests, extension fields and the previous duplicate-key rule.
        let action = serde_json::from_slice::<Value>(body)
            .ok()
            .filter(Value::is_object)
            .and_then(|value| serde_json::from_value::<CleanupRequest>(value).ok());
        if action.as_ref().map(|request| request.action.as_str()) != Some(RUN_ACTION) {
            return json_answer(
                RUN_BAD_REQUEST,
                Refused::new(UNSUPPORTED_ACTION),
                false,
            );
        }
        match self.service.run_now(now_ms).and_then(|v| serde_json::from_value(v).ok()) {
            Some(report) => json_answer(RUN_OK, CleanupResult { ok: true, report }, false),
            None => json_answer(
                RUN_UNAVAILABLE,
                Refused::new(UNAVAILABLE),
                false,
            ),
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
