//! `GET /api/codevalanche-desktop/storage`: Settings > Storage and the Studio's
//! low-disk warning. `?scope=disk` answers only the drive's free space (cheap,
//! for the warning's check); the full answer walks the profile by category
//! (`storage_usage`) and is kept for a minute unless `refresh=1` asks again.
//! Read only: this route never deletes anything. The same row answers
//! `GET /api/codevalanche-desktop/host-load` (`native_route_host_load.rs`):
//! the computer's load, the other read of what this computer has.
#[path = "storage_usage.rs"]
pub mod storage_usage;

use crate::proxy::{
    cookies,
    http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse},
};
use serde::Serialize;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

pub const PATH: &str = "/api/codevalanche-desktop/storage";
/// The same switch as the other routes whose domain runs in Rust.
pub const FLAG: &str = super::rust_domains::FLAG;
const USER_DATA_DIR: &str = "CODEVALANCHE_DESKTOP_USER_DATA_DIR";
const CACHE_FOR: Duration = Duration::from_secs(60);

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if environment.get(FLAG).copied() != Some("1") {
        return None;
    }
    let profile = PathBuf::from(environment.get(USER_DATA_DIR)?.trim());
    if !profile.is_absolute() {
        return None;
    }
    crate::host_load::note_profile(profile.clone());
    let model_store = ["CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE", "CREATOR_MANAGED_ENGINE_MODEL_STORE"]
        .into_iter()
        .filter_map(|key| environment.get(key).map(|v| v.trim()))
        .find(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute());
    Some(Arc::new(StorageRoute::new(profile, model_store)))
}

pub struct StorageRoute {
    profile: PathBuf,
    model_store: Option<PathBuf>,
    /// The last full measurement; held while one runs, so two dialogs share it.
    last: Mutex<Option<(Instant, storage_usage::StorageReport)>>,
}

fn answer(body: &impl Serialize) -> ExtensionResponse {
    ExtensionResponse {
        status: 200,
        headers: vec![
            ("content-type".to_owned(), "application/json".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned()),
        ],
        body: serde_json::to_vec(body).expect("JSON value"),
    }
}

fn query_flag(query: Option<&str>, key: &str, value: &str) -> bool {
    query
        .unwrap_or("")
        .split('&')
        .any(|pair| pair.split_once('=').is_some_and(|(k, v)| k == key && v == value))
}

impl StorageRoute {
    pub fn new(profile: PathBuf, model_store: Option<PathBuf>) -> Self {
        Self { profile, model_store, last: Mutex::new(None) }
    }

    pub fn get(&self, query: Option<&str>, now_ms: i64) -> ExtensionResponse {
        if query_flag(query, "scope", "disk") {
            let disk = storage_usage::disk_value(storage_usage::disk_space(&self.profile));
            return answer(&storage_usage::DiskAnswer { ok: true, disk });
        }
        let refresh = query_flag(query, "refresh", "1");
        let mut last = self.last.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, value)) = last.as_ref() {
            if !refresh && at.elapsed() < CACHE_FOR {
                return answer(value);
            }
        }
        let value = storage_usage::measure(
            &self.profile,
            self.model_store.as_deref(),
            now_ms,
            storage_usage::WALK_BUDGET,
        );
        *last = Some((Instant::now(), value.clone()));
        answer(&value)
    }
}

impl ExtensionHandler for StorageRoute {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "desktop.settings_read")]
    }
    fn matches(&self, path: &str) -> bool {
        path == PATH || path == super::host_load::PATH
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        if *request.method != http::Method::GET {
            return Err("storage_method");
        }
        if request.uri.path() == super::host_load::PATH {
            return Ok(super::host_load::HostLoadRoute.get());
        }
        let now_ms = cookies::now_ms().min(i64::MAX as u64) as i64;
        Ok(self.get(request.uri.query(), now_ms))
    }
}

#[cfg(test)]
#[path = "native_route_storage_tests.rs"]
mod tests;
