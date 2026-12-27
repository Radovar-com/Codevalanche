//! n10 H2.5: `/api/codevalanche-desktop/storage/space`, Settings > Disk space.
//! GET: the three rows (old Undo snapshots, journals, working copies), their
//! sizes and what "Delete" would free; it deletes nothing. POST `{"row","revision"?}`:
//! the owner pressed "Delete" twice on that row; only that row's own items go
//! (`codevalanche_agent_runtime::disk_space`, Missions for working copies).
//! Nothing here runs on its own.
use crate::commands::shell_reply::Refused;
use crate::proxy::http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse};
use codevalanche_agent_runtime::disk_space::{self, Checkout, DiskReport};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

pub const PATH: &str = "/api/codevalanche-desktop/storage/space";
pub const FLAG: &str = super::rust_domains::FLAG;
const USER_DATA_DIR: &str = "CODEVALANCHE_DESKTOP_USER_DATA_DIR";

/// The working copies Missions knows, and how to give back the settled ones.
pub trait Checkouts: Send + Sync {
    fn list(&self) -> Vec<(PathBuf, Option<String>)>;
    fn release(&self, reviewed: &HashMap<PathBuf, String>) -> Vec<PathBuf>;
}

struct MissionsCheckouts;
impl Checkouts for MissionsCheckouts {
    fn list(&self) -> Vec<(PathBuf, Option<String>)> {
        let Some(engine) = crate::native_composition::missions::engine() else { return Vec::new() };
        engine.checkout_reviews(|project, agent, path| {
            crate::native_composition::missions_worktrees::review::settled(
                &engine.agent_project(project, &agent.agent_id), agent, Path::new(path))
        }).unwrap_or_default().into_iter().map(|(path, revision)| (PathBuf::from(path), revision)).collect()
    }
    fn release(&self, reviewed: &HashMap<PathBuf, String>) -> Vec<PathBuf> {
        let Some(engine) = crate::native_composition::missions::engine() else { return Vec::new() };
        let Some(ports) = crate::native_composition::missions::ports() else { return Vec::new() };
        engine.release_reviewed_checkouts(|project, path| {
            reviewed.get(Path::new(path)).is_some_and(|id| ports.remove_reviewed_checkout(project, path, id))
        }).unwrap_or_default().into_iter().map(PathBuf::from).collect()
    }
}

fn candidates(list: &[(PathBuf, Option<String>)]) -> (HashMap<PathBuf, String>, String) {
    let reviewed: HashMap<_, _> = list.iter().filter_map(|(path, id)| Some((path.clone(), id.clone()?))).collect();
    let mut ids: Vec<_> = reviewed.values().collect();
    ids.sort_unstable();
    let mut digest = Sha256::new();
    for id in ids {
        digest.update(id.as_bytes());
    }
    let revision = format!("{:x}", digest.finalize());
    (reviewed, revision)
}

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if environment.get(FLAG).copied() != Some("1") {
        return None;
    }
    let profile = PathBuf::from(environment.get(USER_DATA_DIR)?.trim());
    if !profile.is_absolute() {
        return None;
    }
    Some(Arc::new(DiskSpaceRoute::new(profile, Arc::new(MissionsCheckouts))))
}

pub struct DiskSpaceRoute {
    profile: PathBuf,
    checkouts: Arc<dyn Checkouts>,
    /// One delete at a time.
    busy: Mutex<()>,
}

#[derive(Serialize)]
pub struct DiskRequest {
    pub row: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

impl DiskRequest {
    fn read(body: &[u8]) -> Self {
        let request = serde_json::from_slice::<Value>(body).unwrap_or_default();
        Self {
            row: request["row"].as_str().unwrap_or_default().to_owned(),
            revision: request["revision"].as_str().map(str::to_owned),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskCleared {
    #[serde(flatten)]
    pub report: DiskReport,
    pub row: String,
    pub freed_bytes: u64,
}

const UNKNOWN_ROW: &str = "disk_space_row_unknown";
const COPIES_KEPT: &str = "missions_copy_kept";

fn answer(status: u16, body: &impl Serialize) -> ExtensionResponse {
    ExtensionResponse {
        status,
        headers: vec![
            ("content-type".to_owned(), "application/json".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned()),
        ],
        body: serde_json::to_vec(body).expect("JSON value"),
    }
}

impl DiskSpaceRoute {
    pub fn new(profile: PathBuf, checkouts: Arc<dyn Checkouts>) -> Self {
        Self { profile, checkouts, busy: Mutex::new(()) }
    }

    fn report(&self) -> DiskReport {
        let list = self.checkouts.list();
        let (_, revision) = candidates(&list);
        let copies: Vec<_> = list.into_iter().map(|(path, id)| Checkout { path, settled: id.is_some() }).collect();
        let mut report = disk_space::measure(&self.profile, &copies);
        if let Some(row) = report.rows.iter_mut().find(|r| r.id == "worktrees") {
            row.revision = Some(revision);
        }
        report
    }

    pub fn get(&self) -> ExtensionResponse {
        answer(200, &self.report())
    }

    pub fn post(&self, body: &[u8]) -> ExtensionResponse {
        let DiskRequest { row, revision: requested } = DiskRequest::read(body);
        if !disk_space::ROWS.contains(&row.as_str()) {
            return answer(400, &Refused::new(UNKNOWN_ROW));
        }
        let _one = self.busy.lock().unwrap_or_else(|e| e.into_inner());
        let freed = match row.as_str() {
            "worktrees" => {
                let (reviewed, revision) = candidates(&self.checkouts.list());
                if reviewed.is_empty() || requested.as_deref() != Some(revision.as_str()) {
                    return answer(409, &Refused::new(COPIES_KEPT));
                }
                let sizes: HashMap<_, _> = reviewed.keys().map(|p| (p.clone(), disk_space::size_of(p))).collect();
                let released = self.checkouts.release(&reviewed);
                if released.is_empty() {
                    return answer(409, &Refused::new(COPIES_KEPT));
                }
                released.iter().filter_map(|p| sizes.get(p).copied()).sum()
            }
            other => disk_space::clear(&self.profile, other).unwrap_or(0),
        };
        answer(200, &DiskCleared { report: self.report(), row, freed_bytes: freed })
    }

    pub fn profile(&self) -> &Path {
        &self.profile
    }
}

impl ExtensionHandler for DiskSpaceRoute {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "desktop.settings_read"), ("POST", "desktop.settings_write")]
    }
    fn matches(&self, path: &str) -> bool {
        path == PATH
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        match *request.method {
            http::Method::GET => Ok(self.get()),
            http::Method::POST => Ok(self.post(request.body)),
            _ => Err("disk_space_method"),
        }
    }
}

#[cfg(test)]
#[path = "native_route_disk_space_tests.rs"]
mod tests;
