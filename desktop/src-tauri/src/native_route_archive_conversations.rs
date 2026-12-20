//! GET archive/conversations: `tryReadNativeArchiveConversations`, with the
//! kernel host's archive handler (prepare, scan, publish, discard) called
//! in-process and the two inputs Node supplies it answered here:
//!
//! * each workspace's `archive-deletions.json` path, from the Projects
//!   authority. The row exists only while FN-1's composed host answers
//!   Projects, so no Node process holds a sidecar binding or a retired root
//!   for an app-storage workspace; a deletion file that is not a plain file
//!   (and, for a cursor page, a workspace or `.creator` that is not a plain
//!   directory) is a case Node's resolver decides, and relays;
//! * the collation of the snapshot's sort values: `String.localeCompare`,
//!   answered only for the runtime and default collator the ICU subset was
//!   pinned against (`icu_subset`), as the one the proxy's live state holds,
//!   and only when every value is printable ASCII. Any other value relays.
//!
//! The snapshots a first page publishes live in this process, as Node's live
//! in its kernel host: a cursor this process does not hold relays (409), and
//! Node answers it from its own. Every other refusal, an operational 500 and
//! any frame Node would turn into a throw relay too.
use super::{answer, Inputs, JSON};
use crate::proxy::http_ingress::{
    extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse},
    icu_subset,
    live_state::{self, LiveKey},
    storage_paths,
};
use codevalanche_desktop_route_domains::studio_app_ui_state::js_json::{self, JsValue as J};
use codevalanche_native_host::archive_conversations as archive;
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    fs,
    path::Path,
    sync::Arc,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

pub const PATH: &str = "/api/codevalanche-desktop/archive/conversations";
/// FN-1's row flag: the Projects authority this route reads is native only
/// under it, with the composed host.
const PROJECTS_FLAG: &str = "CODEVALANCHE_DESKTOP_RUST_PROJECTS";

/// The row, while Projects is answered by FN-1's composed host.
pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    let projects = environment.get(PROJECTS_FLAG).copied() == Some("1")
        && crate::native_composition::projects::factory(environment).is_some();
    build_with(environment, projects)
}

/// The row over the caller's knowledge of the Projects host (the census
/// composes that host itself).
pub fn build_with(
    environment: &HashMap<&str, &str>,
    projects_native: bool,
) -> Option<Arc<dyn ExtensionHandler>> {
    if !projects_native {
        return None;
    }
    Inputs::from_values(environment)
        .filter(|inputs| inputs.workspace_root.is_some())
        .map(|inputs| Arc::new(ArchiveConversations { inputs }) as _)
}

pub struct ArchiveConversations {
    pub inputs: Inputs,
}
impl ExtensionHandler for ArchiveConversations {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "desktop.settings_read")]
    }
    fn matches(&self, path: &str) -> bool {
        path == PATH
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        // The proxy's register is keyed by its origin, which the admitted
        // Host names; any other spelling finds no profile and relays.
        let host = request
            .headers
            .get("host")
            .and_then(|host| host.to_str().ok())
            .ok_or("archive_icu_profile_absent")?;
        let profile = live_state::register_for(&format!("http://{host}"))
            .read(LiveKey::IcuProfile, Instant::now())
            .ok_or("archive_icu_profile_absent")?
            .value;
        let session = request.session;
        self.list(&session.tenant_id, &session.user_id, request.uri.query(), &profile)
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|at| at.as_millis() as u64)
        .unwrap_or(0)
}

fn units(value: &str) -> Value {
    value.encode_utf16().collect::<Vec<u16>>().into()
}

/// `searchParamsInput(request.url)`: each key's first value.
fn query_input(query: Option<&str>) -> Map<String, Value> {
    let mut input = Map::new();
    for (key, value) in url::form_urlencoded::parse(query.unwrap_or("").as_bytes()) {
        input.entry(key.into_owned()).or_insert(Value::String(value.into_owned()));
    }
    input
}

/// The handler's plan, discarded on every way out, as Node's `finally` does.
struct Plan<'a>(&'a str);
impl Plan<'_> {
    fn call(&self, mut input: Value) -> Value {
        input["token"] = json!(self.0);
        archive::handle(&input)
    }
}
impl Drop for Plan<'_> {
    fn drop(&mut self) {
        self.call(json!({"operation": "discard"}));
    }
}

/// `finish`, for the frames Node answers as they are.
fn finish(frame: &Value) -> Result<ExtensionResponse, &'static str> {
    let body = frame["bodyJson"].as_str().ok_or("archive_frame")?;
    match frame["status"].as_u64() {
        Some(status @ (200 | 400 | 503)) => {
            Ok(answer(status as u16, &[("content-type", JSON)], body.as_bytes().to_vec()))
        }
        Some(409) => Err("archive_snapshot_not_held"),
        Some(500) => Err("archive_unavailable"),
        _ => Err("archive_frame"),
    }
}

impl ArchiveConversations {
    pub fn list(
        &self,
        tenant_id: &str,
        user_id: &str,
        query: Option<&str>,
        profile: &Value,
    ) -> Result<ExtensionResponse, &'static str> {
        self.inputs.host_present()?;
        // The kernel host Node resolved is the one the shell configured, on
        // the runtime the subset was pinned against.
        let host = self.inputs.kernel_host.to_str().ok_or("archive_icu_profile")?;
        if profile["protocolVersion"] != 1
            || !icu_subset::runtime_pinned(&profile["runtime"])
            || profile["kernelHostPath"].as_str() != Some(host)
        {
            return Err("archive_icu_profile");
        }
        // `getTenantStorageRoot(tenant.tenantId)`; a tenant Node would throw
        // on relays.
        let tenant_root = storage_paths::tenant_storage_root(
            self.inputs.workspace_root.as_deref(),
            &self.inputs.working_directory,
            tenant_id,
        )?;
        let tenant_root_text = tenant_root.to_str().ok_or("archive_tenant_root")?;
        let query = query_input(query);
        let paged = query.get("cursor").and_then(Value::as_str).is_some_and(|cursor| !cursor.is_empty());
        let token = uuid::Uuid::new_v4().to_string();
        let plan = Plan(&token);

        let prepared = plan.call(json!({
            "operation": "prepare",
            "tenantRoot": tenant_root_text,
            "tenantIdUnits": units(tenant_id),
            "userScope": units(user_id),
            "queryJson": Value::Object(query).to_string(),
            "nowMs": now_ms(),
        }));
        if prepared.get("status").is_some() {
            return finish(&prepared);
        }
        let ids = prepared["workspaceIds"].as_array().ok_or("archive_frame")?;
        let mut policies = Vec::with_capacity(ids.len());
        for id in ids {
            let id = id.as_str().ok_or("archive_frame")?;
            policies.push(json!({"workspaceId": id, "path": deletion_path(&tenant_root, id, paged)?}));
        }

        let scanned = plan.call(json!({"operation": "scan", "policies": policies}));
        if scanned.get("status").is_some() {
            return finish(&scanned);
        }
        let values = scanned["sortValuesJson"].as_str().ok_or("archive_frame")?;
        let collation = collation(values, &profile["collator"])?;
        let published = plan.call(json!({
            "operation": "publish",
            "collationJson": collation.to_string(),
            "nowMs": now_ms(),
        }));
        finish(&published)
    }
}

/// The policy path Node's Projects authority gives `workspaceId`:
/// `getTenantWorkspaceDirectory` (an id it refuses is `null`), then the
/// internal metadata path of `.creator/archive-deletions.json`, which is
/// that file when it is absent or a plain file. A first page consults it only
/// after the scan proved the workspace and its `.creator` physical; a cursor
/// page consults it for every workspace on the page, so those must be.
fn deletion_path(tenant_root: &Path, id: &str, paged: bool) -> Result<Value, &'static str> {
    if !codevalanche_projects::context::valid_workspace_id(id) {
        return Ok(Value::Null);
    }
    let workspace = tenant_root.join(id);
    let creator = workspace.join(".creator");
    let file = creator.join("archive-deletions.json");
    let plain_dir = |path: &Path| {
        fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir() && !meta.file_type().is_symlink())
    };
    if paged && !(plain_dir(&workspace) && plain_dir(&creator)) {
        return Err("archive_deletion_path_node");
    }
    match fs::symlink_metadata(&file) {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => {}
        Err(lookup) if lookup.kind() == std::io::ErrorKind::NotFound => {}
        // A first page reaches the path only through a physical `.creator`,
        // where the file's lookup cannot fail otherwise.
        Err(_) if !paged => {}
        _ => return Err("archive_deletion_path_node"),
    }
    Ok(file.to_str().ok_or("archive_deletion_path_node")?.into())
}

/// Node's `values.sort(localeCompare)` with each value's rank, equal values
/// sharing one, inside the pinned subset.
pub fn collation(values_json: &str, collator: &Value) -> Result<Value, &'static str> {
    let parsed = js_json::JsValueGuard::new(js_json::parse(values_json).map_err(|_| "archive_frame")?);
    let J::Array(items) = &*parsed else {
        return Err("archive_frame");
    };
    let values = items
        .iter()
        .map(|item| match item {
            J::String(units) => String::from_utf16(units).map_err(|_| "icu_out_of_subset"),
            _ => Err("archive_frame"),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let groups = if values.len() <= 1 {
        vec![values]
    } else if icu_subset::collator_in_subset(collator) {
        icu_subset::collation_groups(&values).ok_or("icu_out_of_subset")?
    } else {
        return Err("icu_out_of_subset");
    };
    let ranked: Vec<Value> = groups
        .into_iter()
        .enumerate()
        .flat_map(|(rank, group)| group.into_iter().map(move |value| json!([value, rank])))
        .collect();
    Ok(Value::Array(ranked))
}

#[cfg(test)]
#[path = "native_route_archive_conversations_tests.rs"]
mod tests;
