use crate::{fs, ProjectsError, ProjectsResult};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::Value;
use std::{path::PathBuf, sync::Arc};

/// The native owner supplies its live canonical resource authorization policy.
/// No role facts or authorization decisions are accepted from request JSON.
pub trait WorkspaceAuthorization: Send + Sync {
    fn authorize(
        &self,
        ctx: &ProjectsContext,
        manifest: &Value,
        action: &str,
    ) -> ProjectsResult<()>;
}
pub struct OwnerUnboundAuthorization;
impl WorkspaceAuthorization for OwnerUnboundAuthorization {
    fn authorize(
        &self,
        ctx: &ProjectsContext,
        manifest: &Value,
        _action: &str,
    ) -> ProjectsResult<()> {
        if manifest["ownerId"] == ctx.owner_id && manifest["projectContextId"].is_null() {
            Ok(())
        } else {
            Err(ProjectsError::new(
                403,
                "",
                "Workspace access denied for current user.",
            ))
        }
    }
}

/// Trusted host context. HTTP payloads cannot construct or override this context.
#[derive(Clone)]
pub struct ProjectsContext {
    pub storage_root: PathBuf,
    pub profile_dir: PathBuf,
    pub home_dir: PathBuf,
    pub tenant_id: String,
    pub owner_id: String,
    pub now: String,
    pub authorization: Option<Arc<dyn WorkspaceAuthorization>>,
}
impl std::fmt::Debug for ProjectsContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProjectsContext")
            .field("storage_root", &self.storage_root)
            .field("profile_dir", &self.profile_dir)
            .field("tenant_id", &self.tenant_id)
            .field("owner_id", &self.owner_id)
            .field("has_authority", &self.authorization.is_some())
            .finish()
    }
}

fn windows_device(value: &str, tenant: bool) -> bool {
    let stem = value.split('.').next().unwrap_or("").to_lowercase();
    if ["con", "prn", "aux", "nul"].contains(&stem.as_str()) {
        return true;
    }
    if tenant && ["conin$", "conout$"].contains(&stem.as_str()) {
        return true;
    }
    for prefix in ["com", "lpt"] {
        if let Some(suffix) = stem.strip_prefix(prefix) {
            let mut chars = suffix.chars();
            if let (Some(digit), None) = (chars.next(), chars.next()) {
                if if tenant {
                    digit.is_ascii_digit() || "¹²³".contains(digit)
                } else {
                    ('1'..='9').contains(&digit)
                } {
                    return true;
                }
            }
        }
    }
    false
}

pub fn valid_tenant(value: &str) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= 128
        && value != "."
        && value != ".."
        && value.trim() == value
        && !value.ends_with(['.', ' '])
        && !windows_device(value, true)
        && !value
            .chars()
            .any(|c| c <= '\u{1f}' || "<>:\"/\\|?*".contains(c))
}

pub fn valid_workspace_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        && !value.contains("..")
        && !value.ends_with('.')
        && !windows_device(value, false)
}

impl ProjectsContext {
    pub fn authorize_workspace(&self, manifest: &Value, action: &str) -> ProjectsResult<()> {
        if manifest["tenantId"] != self.tenant_id {
            return Err(ProjectsError::new(404, "", "Workspace not found."));
        }
        if let Some(provider) = &self.authorization {
            provider.authorize(self, manifest, action)
        } else {
            OwnerUnboundAuthorization.authorize(self, manifest, action)
        }
    }
    pub fn tenant_root(&self) -> ProjectsResult<PathBuf> {
        if !valid_tenant(&self.tenant_id) {
            return Err(ProjectsError::new(
                403,
                "tenant_not_allowed",
                "Tenant is not allowed.",
            ));
        }
        if self
            .storage_root
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case(&self.tenant_id))
        {
            Ok(self.storage_root.clone())
        } else {
            Ok(self.storage_root.join(&self.tenant_id))
        }
    }

    pub fn workspace_dir(&self, id: &str) -> ProjectsResult<PathBuf> {
        if !valid_workspace_id(id) {
            return Err(ProjectsError::new(
                404,
                "workspace_not_found",
                "Workspace not found.",
            ));
        }
        Ok(self.tenant_root()?.join(id))
    }

    pub fn manifest(&self, id: &str) -> ProjectsResult<Value> {
        crate::registry::read_manifest(self, id)
    }

    /// Metadata storage root, without the `.creator` suffix.
    pub fn metadata_root(&self, manifest: &Value) -> ProjectsResult<PathBuf> {
        crate::registry::metadata_root(self, manifest)
    }

    pub fn root(&self, manifest: &Value) -> ProjectsResult<PathBuf> {
        // SOL-24n 0010: a manifest scoped to an agent's own copy
        // (`git::scope_to_agent_copy`) runs code there; its metadata stays the project's.
        let root = if let Some(path) = manifest
            .get(crate::git::AGENT_COPY_ROOT)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            PathBuf::from(path)
        } else if let Some(path) = manifest
            .get("rootDir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            PathBuf::from(path)
        } else {
            self.workspace_dir(manifest.get("id").and_then(Value::as_str).unwrap_or(""))?
        };
        fs::assert_physical_directory(&root)?;
        Ok(root.canonicalize()?)
    }

    pub fn timestamp(&self) -> ProjectsResult<String> {
        Ok(self.parsed_time()?.to_rfc3339_opts(SecondsFormat::Millis, true))
    }

    pub fn timestamp_millis(&self) -> ProjectsResult<i64> {
        Ok(self.parsed_time()?.timestamp_millis())
    }

    fn parsed_time(&self) -> ProjectsResult<DateTime<Utc>> {
        DateTime::parse_from_rfc3339(&self.now)
            .map(|time| time.with_timezone(&Utc))
            .map_err(|_| {
                ProjectsError::new(500, "timestamp_invalid", "Invalid Projects timestamp.")
            })
    }
}
