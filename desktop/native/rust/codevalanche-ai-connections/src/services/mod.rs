//! Native owners for connected services, OAuth connectors, plugin custody and Supabase.
//! Workspace/principal admission is supplied by the existing ingress in process.
use crate::{Context, Request, Response};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};
mod catalog;
mod figma;
mod verified;
mod history;
mod import;
mod launch;
mod local_mcp;
mod oauth;
mod registry;
mod public_catalog;
pub use public_catalog::plugin_snapshot_contract;
mod supabase;
pub use history::ServiceScope;
pub use launch::{codex_home_mcp_server_keys, codex_toml_mcp_server_keys, normalize_registry, project_launch};
pub use oauth::ConnectorDefinition;
pub use supabase::{
    consume_service_approval, request_service_approval, ServiceApproval, SupabaseToolOptions,
};

/// Implemented by the native authenticated workspace/conversation authorities.
/// No model-supplied principal or arbitrary folder is accepted by HTTP handlers.
pub trait NativeServicesAuthority: Send + Sync {
    fn workspace_root(&self, workspace_id: &str) -> Result<PathBuf, String>;
    fn conversation_scope(
        &self,
        workspace_id: &str,
        conversation_id: &str,
    ) -> Result<Option<ServiceScope>, String>;
}
pub(crate) struct Shared {
    pub pending: Mutex<BTreeMap<String, Arc<oauth::Pending>>>,
    pub epochs: Mutex<BTreeMap<PathBuf, u64>>,
    pub results: Mutex<BTreeMap<String, supabase::LocalResult>>,
}
#[derive(Clone)]
pub struct Services {
    pub(crate) shared: Arc<Shared>,
    pub(crate) authority: Option<Arc<dyn NativeServicesAuthority>>,
    pub(crate) definitions: Option<Vec<ConnectorDefinition>>,
    /// How long a sign-in waits for the browser.
    pub(crate) sign_in_ms: i64,
}
impl Default for Services {
    fn default() -> Self {
        Self::new()
    }
}
impl Services {
    pub fn new() -> Self {
        // One live owner per process, shared across route adapters and launches.
        static SHARED: OnceLock<Arc<Shared>> = OnceLock::new();
        Self {
            shared: SHARED
                .get_or_init(|| {
                    Arc::new(Shared {
                        pending: Mutex::new(BTreeMap::new()),
                        epochs: Mutex::new(BTreeMap::new()),
                        results: Mutex::new(BTreeMap::new()),
                    })
                })
                .clone(),
            authority: None,
            definitions: None,
            sign_in_ms: 600_000,
        }
    }
    pub fn with_authority(mut self, authority: Arc<dyn NativeServicesAuthority>) -> Self {
        self.authority = Some(authority);
        self
    }
    pub fn with_definitions(mut self, definitions: Vec<ConnectorDefinition>) -> Self {
        self.definitions = Some(definitions);
        self
    }
    pub fn handle(&self, c: &Context, r: &Request) -> Option<Response> {
        self.handle_for_client(c, r, None)
    }
    pub(crate) fn handle_for_client(
        &self,
        c: &Context,
        r: &Request,
        client_gone: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) -> Option<Response> {
        let route = r.path.trim_end_matches('/');
        let owner = route.strip_prefix("/api/codevalanche-desktop/")?;
        if !["plugins", "connectors", "supabase", "connected-services"].contains(&owner) {
            return None;
        }
        if !["GET", "POST"].contains(&r.method.as_str())
            || owner == "connected-services" && r.method != "GET"
        {
            return Some(Response::error(405, "method_not_allowed"));
        }
        Some(match owner {
            "plugins" => self.plugins(c, r, client_gone),
            "connectors" => self.connectors(c, r, client_gone),
            "supabase" => self.supabase_route(c, r),
            _ => self.connected_services(c, r),
        })
    }
    pub(crate) fn scope_root(&self, id: &str) -> Result<PathBuf, String> {
        self.authority
            .as_ref()
            .ok_or("workspace_authority_unavailable")?
            .workspace_root(id)
    }
}
pub(crate) fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
pub(crate) fn stamp(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub(crate) fn millis(v: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(v.as_str()?)
        .ok()
        .map(|d| d.timestamp_millis())
}
pub(crate) fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}
pub(crate) fn short(v: &str, max: usize) -> String {
    let mut used = 0;
    v.chars()
        .take_while(|ch| {
            used += ch.len_utf16();
            used <= max
        })
        .collect()
}
pub(crate) fn lock_for(key: impl AsRef<Path>) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<BTreeMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry(key.as_ref().to_path_buf())
        .or_default()
        .clone()
}
pub(crate) fn seal(c: &Context, plain: &str) -> Result<Value, String> {
    if !c.custody.available() {
        return Ok(Value::String(plain.into()));
    }
    if !c.secret_authority_current() {
        return Err("secret_authority_changed".into());
    }
    let bytes = c.custody.encrypt(plain)?;
    if c.custody.decrypt(&bytes)? != plain || !c.secret_authority_current() {
        return Err("secret_verification_failed".into());
    }
    Ok(json!({"encryptedBase64":STANDARD.encode(bytes)}))
}
pub(crate) fn open(c: &Context, value: &Value) -> Result<String, String> {
    if let Some(s) = value.as_str() {
        return Ok(s.into());
    }
    if !c.custody.available() || !c.secret_authority_current() {
        return Err("secret_unavailable".into());
    }
    let bytes = STANDARD
        .decode(
            value["encryptedBase64"]
                .as_str()
                .ok_or("secret_unreadable")?,
        )
        .map_err(|_| "secret_unreadable")?;
    let clear = c.custody.decrypt(&bytes)?;
    if !c.secret_authority_current() {
        return Err("secret_authority_changed".into());
    }
    Ok(clear)
}
pub(crate) fn remove_file(path: &Path) -> Result<(), String> {
    // Validate the same path/handle policy as reads before removing a document.
    crate::storage::read_bytes(path, 32 * 1024 * 1024)?;
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("profile_write_failed".into()),
    }
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/plugins/fn2-services.rs"
    ));
}
