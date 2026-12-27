//! Read-only native projection of the already admitted tenant's workspace index.
//!
//! Disk contracts: workspaceStoragePaths.ts, workspaceStoreManifest.ts,
//! workspaceExternalMetadataSidecar.ts, workspaceRootIdentity.ts and the
//! conversation index (codevalanche-conversations). This does not admit sessions or execute agents.
//! The shell supplies its existing absolute workspace storage root; no profile,
//! machine path, project-name lookup, directory census, or Node call is needed.
use codevalanche_ai_connections::json::Value;
use codevalanche_ai_connections::services::{NativeServicesAuthority, ServiceScope};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

const DENIED: &str = "workspace_forbidden";
const HISTORY: &str = "service_history_unavailable";
const LOCAL_TENANT: &str = "local-dev";
const LOCAL_USER: &str = "local-user";
const MAX_METADATA_BYTES: usize = 32 * 1024 * 1024;

/// The principal comes from ingress admission, never request JSON or metadata.
pub fn authority(
    environment: &BTreeMap<String, String>,
    tenant_id: &str,
    user_id: &str,
) -> Arc<dyn NativeServicesAuthority> {
    let storage = environment
        .get("CODEVALANCHE_WORKSPACE_ROOT")
        .map(|s| PathBuf::from(s.trim()))
        .filter(|p| p.is_absolute());
    Arc::new(Authority {
        storage,
        tenant: tenant_id.into(),
        user: user_id.into(),
        identities: Mutex::new(BTreeMap::new()),
    })
}

struct Authority {
    storage: Option<PathBuf>,
    tenant: String,
    user: String,
    identities: Mutex<BTreeMap<PathBuf, Identity>>,
}
struct Workspace {
    root: PathBuf,
    metadata: PathBuf,
    registry: PathBuf,
}
#[derive(Clone, PartialEq, Eq)]
struct Identity {
    real: PathBuf,
    device: String,
    inode: String,
    birth_ms: String,
}

impl Authority {
    fn resolve(&self, id: &str) -> Result<Workspace, String> {
        if !tenant_segment(&self.tenant)
            || self.user.trim().is_empty()
            || self.user.encode_utf16().count() > 512
            || !resource_id(id)
        {
            return Err(DENIED.into());
        }
        let storage = self.storage.as_ref().ok_or(DENIED)?;
        let tenant = if storage
            .file_name()
            .is_some_and(|s| s.to_string_lossy().to_lowercase() == self.tenant.to_lowercase())
        {
            storage.clone()
        } else {
            storage.join(&self.tenant)
        };
        let registry = tenant.join(id);
        // Removal is part of the existing authorized-root resolver. Even an
        // unreadable/redirected marker cannot restore admission in this reader.
        if codevalanche_ai_connections::storage::read_bytes(
            &registry.join("registry-removed.json"),
            MAX_METADATA_BYTES,
        )
        .map_err(|_| DENIED)?
        .is_some()
        {
            return Err(DENIED.into());
        }
        let pointer = document(
            &registry.join(".creator/workspace-root.json"),
            64 * 1024,
            false,
        )
        .map_err(|_| DENIED)?;
        if let Some(pointer) = pointer {
            let raw = pointer["rootDir"].as_str().ok_or(DENIED)?.trim();
            let external = PathBuf::from(raw);
            if raw.is_empty() || !external.is_absolute() || !pointer.is_object() {
                return Err(DENIED.into());
            }
            let identity = self.physical(&external)?;
            let version = pointer.get("schemaVersion");
            if version.is_some() && version != Some(&Value::from(2)) {
                return Err(DENIED.into());
            }
            let sidecar = document(
                &registry.join(".creator/workspace.json"),
                MAX_METADATA_BYTES,
                false,
            )
            .map_err(|_| DENIED)?;
            if version.is_some() {
                let expected = &pointer["rootIdentity"];
                if expected["schemaVersion"] != 1
                    || expected["device"].as_str() != Some(&identity.device)
                    || expected["inode"].as_str() != Some(&identity.inode)
                    || expected["birthtimeMs"].as_str() != Some(&identity.birth_ms)
                {
                    return Err(DENIED.into());
                }
                let expected_path = PathBuf::from(expected["realPath"].as_str().ok_or(DENIED)?);
                if !expected_path.is_absolute()
                    || self.physical(&expected_path)?.real != identity.real
                {
                    return Err(DENIED.into());
                }
            } else if sidecar.is_some() {
                // Node refuses a downgraded legacy pointer beside a registry manifest.
                return Err(DENIED.into());
            }
            if let Some(manifest) = sidecar {
                let sidecar_root = self.physical(&registry)?.real;
                if sidecar_root.starts_with(&identity.real) {
                    return Err(DENIED.into());
                }
                self.manifest(&manifest, id)?;
                self.physical(&external)?;
                return Ok(Workspace {
                    root: identity.real,
                    metadata: sidecar_root,
                    registry,
                });
            }
            if let Some(manifest) = document(
                &external.join(".creator/workspace.json"),
                MAX_METADATA_BYTES,
                false,
            )
            .map_err(|_| DENIED)?
            {
                self.manifest(&manifest, id)?;
                self.physical(&external)?;
                return Ok(Workspace {
                    root: identity.real.clone(),
                    metadata: identity.real,
                    registry,
                });
            }
        }
        // The order is the existing read-only legacy resolver, not a search.
        let mut candidates = vec![registry.clone(), tenant.join(&self.tenant).join(id)];
        if self.tenant == LOCAL_TENANT {
            candidates.push(storage.join(id));
        }
        for (index, candidate) in candidates.into_iter().enumerate() {
            let Some(manifest) = document(
                &candidate.join(".creator/workspace.json"),
                MAX_METADATA_BYTES,
                false,
            )
            .map_err(|_| DENIED)?
            else {
                continue;
            };
            self.manifest(&manifest, id)?;
            let root = self.physical(&candidate)?.real;
            if index == 0 {
                let management = manifest["gitManagement"].as_str().unwrap_or("");
                if management == "external_read_only"
                    || (["codevalanche", "creator"].contains(&management)
                        && !same_path(
                            Path::new(manifest["rootDir"].as_str().ok_or(DENIED)?),
                            &root,
                        ))
                {
                    return Err(DENIED.into());
                }
            }
            return Ok(Workspace {
                root: root.clone(),
                metadata: root,
                registry,
            });
        }
        Err(DENIED.into())
    }

    fn physical(&self, path: &Path) -> Result<Identity, String> {
        let identity = capture(path)?;
        let mut known = self.identities.lock().unwrap_or_else(|p| p.into_inner());
        if known
            .get(&identity.real)
            .is_some_and(|before| before != &identity)
        {
            return Err(DENIED.into());
        }
        known
            .entry(identity.real.clone())
            .or_insert_with(|| identity.clone());
        Ok(identity)
    }

    fn manifest(&self, v: &Value, id: &str) -> Result<(), String> {
        let tenant = v
            .get("tenantId")
            .and_then(Value::as_str)
            .unwrap_or(LOCAL_TENANT);
        let owner = v
            .get("ownerId")
            .and_then(Value::as_str)
            .unwrap_or(LOCAL_USER);
        if !v.is_object()
            || v["id"].as_str() != Some(id)
            || tenant != self.tenant
            || owner.is_empty()
            || !string(&v["name"], 1, 120, true)
            || !string(&v["slug"], 1, usize::MAX, false)
            || !string(&v["rootDir"], 1, usize::MAX, false)
            || !timestamp(&v["createdAt"])
            || !timestamp(&v["updatedAt"])
            || !v["gitInitialized"].is_boolean()
            || v.get("lifecycle")
                .is_some_and(|v| v.as_str() != Some("ready"))
            || !optional_enum(v, "fidelityMode", &["exact", "close", "inspired"], false)
            || !optional_enum(
                v,
                "gitManagement",
                &["codevalanche", "creator", "external_read_only"],
                false,
            )
            || !optional_string(v, "tenantId", 1, usize::MAX, false)
            || !optional_string(v, "ownerId", 1, usize::MAX, false)
            || !optional_string(v, "brief", 0, usize::MAX, true)
            || !optional_string(v, "latestCommitSha", 7, usize::MAX, true)
            || !optional_string(v, "projectContextId", 1, usize::MAX, true)
            || !optional_enum(
                v,
                "primarySource",
                &[
                    "src_prompt",
                    "src_template",
                    "src_demo",
                    "src_image",
                    "src_figma",
                    "src_github",
                ],
                true,
            )
            || !optional_enum(v, "reservedRole", &["tasks_home", "projectless_task"], true)
            || !optional_timestamp(v, "intakeCreatedAt")
        {
            return Err(DENIED.into());
        }
        for (key, max) in [
            ("selectedDemoReference", 1000),
            ("imageReference", 1000),
            ("figmaReference", 2000),
            ("specReference", 1000),
        ] {
            if v.get(key)
                .is_some_and(|v| !v.is_null() && !string(v, 0, max, true))
            {
                return Err(DENIED.into());
            }
        }
        if let Some(request) = v.get("startRequestId").filter(|v| !v.is_null()) {
            let valid = request
                .as_str()
                .and_then(|s| s.trim().strip_prefix("csr_"))
                .is_some_and(|s| {
                    (8..=64).contains(&s.len())
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
                });
            if !valid {
                return Err(DENIED.into());
            }
        }
        Ok(())
    }
}

impl NativeServicesAuthority for Authority {
    fn workspace_root(&self, workspace_id: &str) -> Result<PathBuf, String> {
        Ok(self.resolve(workspace_id)?.root)
    }
    fn conversation_scope(
        &self,
        workspace_id: &str,
        conversation_id: &str,
    ) -> Result<Option<ServiceScope>, String> {
        let ws = self.resolve(workspace_id)?;
        if !string(&Value::String(conversation_id.into()), 1, 256, false) {
            return Err(HISTORY.into());
        }
        // Tombstones are account-scoped even when old metadata remains in the
        // external project. This matches getExactWorkspaceConversation.
        if let Some(tombstones) = document(
            &ws.registry.join(".creator/archive-deletions.json"),
            MAX_METADATA_BYTES,
            false,
        )
        .map_err(|_| HISTORY)?
        {
            let rows = tombstones.as_array().ok_or(HISTORY)?;
            for row in rows {
                if !string(&row["conversationId"], 1, 96, false)
                    || !row["projectId"].is_string()
                    || !timestamp(&row["deletedAt"])
                    || !row["runIds"]
                        .as_array()
                        .is_some_and(|a| a.iter().all(Value::is_string))
                {
                    return Err(HISTORY.into());
                }
                if row["conversationId"].as_str() == Some(conversation_id) {
                    return Err(HISTORY.into());
                }
            }
        }
        let Some(index) = document(
            &ws.metadata.join(".creator/conversations.json"),
            MAX_METADATA_BYTES,
            true,
        )
        .map_err(|_| HISTORY)?
        else {
            return Ok(None);
        };
        if index["workspaceId"].as_str() != Some(workspace_id) {
            return Err(HISTORY.into());
        }
        let rows = index["conversations"].as_array().ok_or(HISTORY)?;
        if rows.iter().any(|row| {
            !conversation_valid(row) || row["workspaceId"].as_str() != Some(workspace_id)
        }) {
            return Err(HISTORY.into());
        }
        // Exact lookup preserves archived/internal rows and never uses default.
        let found = rows.iter().find(|row| {
            row["id"].as_str() == Some(conversation_id)
                && row.get("deletedAt").is_none_or(Value::is_null)
        });
        self.physical(&ws.root)?;
        self.physical(&ws.metadata)?;
        Ok(found.map(|_| ServiceScope {
            tenant_id: self.tenant.clone(),
            user_id: self.user.clone(),
            workspace_id: workspace_id.into(),
            conversation_id: conversation_id.into(),
        }))
    }
}

struct JsonDocument(Value);
impl std::ops::Deref for JsonDocument {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.0
    }
}
impl Drop for JsonDocument {
    fn drop(&mut self) {
        codevalanche_ai_connections::json_compat::drop_iterative(std::mem::replace(
            &mut self.0,
            Value::Null,
        ));
    }
}
fn document(
    path: &Path,
    limit: usize,
    blank_is_missing: bool,
) -> Result<Option<JsonDocument>, String> {
    let Some(bytes) = codevalanche_ai_connections::storage::read_bytes(path, limit)? else {
        return Ok(None);
    };
    if blank_is_missing
        && std::str::from_utf8(&bytes).is_ok_and(|s| {
            s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                .is_empty()
        })
    {
        return Ok(None);
    }
    codevalanche_ai_connections::json_compat::from_slice(&bytes)
        .map(|value| Some(JsonDocument(value)))
        .map_err(|_| HISTORY.into())
}

fn string(v: &Value, min: usize, max: usize, trim: bool) -> bool {
    v.as_str().is_some_and(|s| {
        let s = if trim { s.trim() } else { s };
        let n = s.encode_utf16().count();
        n >= min && n <= max
    })
}
fn optional_string(v: &Value, key: &str, min: usize, max: usize, nullable: bool) -> bool {
    v.get(key)
        .is_none_or(|v| nullable && v.is_null() || string(v, min, max, false))
}
fn optional_enum(v: &Value, key: &str, choices: &[&str], nullable: bool) -> bool {
    v.get(key)
        .is_none_or(|v| nullable && v.is_null() || v.as_str().is_some_and(|s| choices.contains(&s)))
}
fn timestamp(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.ends_with('Z')
            && time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339)
                .is_ok()
    })
}
fn optional_timestamp(v: &Value, key: &str) -> bool {
    v.get(key).is_none_or(|v| v.is_null() || timestamp(v))
}

fn conversation_valid(v: &Value) -> bool {
    if !v.is_object()
        || !string(&v["id"], 1, 96, false)
        || !string(&v["workspaceId"], 1, usize::MAX, false)
        || !string(&v["title"], 1, 120, false)
        || !timestamp(&v["createdAt"])
        || !timestamp(&v["updatedAt"])
    {
        return false;
    }
    for key in ["pinned", "archived", "sideChat"] {
        if v.get(key).is_some_and(|v| !v.is_boolean()) {
            return false;
        }
    }
    for (key, max) in [
        ("lastRunId", usize::MAX),
        ("lastActivityId", 96),
        ("lastActivityOrder", 160),
        ("modelId", usize::MAX),
        ("reasoningEffort", 64),
        ("permissionMode", 256),
        ("internalVoiceParentConversationId", 96),
        ("forkedFromConversationId", usize::MAX),
        ("forkedFromRunId", usize::MAX),
        ("forkedFromMessageId", usize::MAX),
    ] {
        if !optional_string(v, key, 1, max, true) {
            return false;
        }
    }
    for key in ["readAt", "deletedAt", "forkedAt"] {
        if !optional_timestamp(v, key) {
            return false;
        }
    }
    if !optional_enum(
        v,
        "titleSource",
        &["default", "prompt", "generated", "user"],
        false,
    ) {
        return false;
    }
    if let Some(p) = v.get("automationProvenance").filter(|p| !p.is_null()) {
        if !p.is_object()
            || p["version"] != 1
            || !string(&p["automationId"], 1, 256, true)
            || !p["kind"]
                .as_str()
                .is_some_and(|s| ["standalone", "dedicated", "heartbeat"].contains(&s))
        {
            return false;
        }
    }
    if let Some(p) = v.get("archiveRecord").filter(|p| !p.is_null()) {
        if !p.is_object()
            || !timestamp(&p["archivedAt"])
            || !p["reason"]
                .as_str()
                .is_some_and(|s| ["manual", "auto_inactive"].contains(&s))
            || !string(&p["originWorkspaceId"], 1, 128, false)
            || !optional_string(p, "originWorkspaceName", 0, 200, false)
            || !optional_string(p, "originWorkspaceRootDir", 0, 4096, false)
            || p.get("originProjectless").is_some_and(|v| !v.is_boolean())
            || p.get("inactiveDays")
                .is_some_and(|v| !v.is_null() && !v.as_u64().is_some_and(|n| n > 0))
        {
            return false;
        }
    }
    if let Some(p) = v.get("projectlessTaskBinding").filter(|p| !p.is_null()) {
        if !p.is_object()
            || p["managed"] != true
            || !string(&p["conversationId"], 1, 96, false)
            || !string(&p["workspaceId"], 1, 128, false)
            || !optional_string(p, "workspaceRootDir", 0, 4096, false)
        {
            return false;
        }
    }
    true
}

fn tenant_segment(s: &str) -> bool {
    if s.is_empty()
        || s.encode_utf16().count() > 128
        || s == "."
        || s == ".."
        || s.trim() != s
        || s.ends_with(['.', ' '])
        || s.chars().any(|c| c < '\u{20}' || "<>:\"/\\|?*".contains(c))
    {
        return false;
    }
    let lower = s.to_lowercase();
    let stem = lower.split('.').next().unwrap_or("");
    !["con", "prn", "aux", "nul", "conin$", "conout$"].contains(&stem)
        && !["com", "lpt"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|n| {
                n.chars().count() == 1 && n.chars().all(|c| c.is_ascii_digit() || "¹²³".contains(c))
            })
        })
}
fn resource_id(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(c))
        && !s.contains("..")
        && !s.ends_with('.')
        && tenant_segment(s)
}
fn canonical(path: &Path) -> Result<PathBuf, String> {
    let path = fs::canonicalize(path).map_err(|_| DENIED)?;
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{unc}")));
        }
        if let Some(plain) = text.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(plain));
        }
    }
    Ok(path)
}
fn same_path(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        a.to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase()
            == b.to_string_lossy()
                .replace('/', "\\")
                .trim_end_matches('\\')
                .to_lowercase()
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}
fn capture(path: &Path) -> Result<Identity, String> {
    if !path.is_absolute() {
        return Err(DENIED.into());
    }
    for ancestor in path.ancestors() {
        let metadata = fs::symlink_metadata(ancestor).map_err(|_| DENIED)?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(DENIED.into());
        }
        if codevalanche_platform::paths::is_reparse(&metadata) {
            return Err(DENIED.into());
        }
    }
    let real = canonical(path)?;
    let (device, inode, birth_ms) = platform_identity(path)?;
    Ok(Identity {
        real,
        device,
        inode,
        birth_ms,
    })
}

#[cfg(windows)]
fn platform_identity(path: &Path) -> Result<(String, String, String), String> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x02000000 | 0x00200000)
        .open(path)
        .map_err(|_| DENIED)?;
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: File owns a live handle; the API writes one correctly sized record.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return Err(DENIED.into());
    }
    // SAFETY: Successful API call initialized the entire record.
    let info = unsafe { info.assume_init() };
    if info.dwFileAttributes & 0x400 != 0 || info.dwFileAttributes & 0x10 == 0 {
        return Err(DENIED.into());
    }
    let birth = (u64::from(info.ftCreationTime.dwHighDateTime) << 32)
        | u64::from(info.ftCreationTime.dwLowDateTime);
    let inode = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok((
        info.dwVolumeSerialNumber.to_string(),
        inode.to_string(),
        (birth.saturating_sub(116_444_736_000_000_000) / 10_000).to_string(),
    ))
}
#[cfg(unix)]
fn platform_identity(path: &Path) -> Result<(String, String, String), String> {
    use std::os::unix::fs::MetadataExt;
    let metadata = fs::metadata(path).map_err(|_| DENIED)?;
    let birth = metadata
        .created()
        .map_err(|_| DENIED)?
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| DENIED)?
        .as_millis();
    Ok((
        metadata.dev().to_string(),
        metadata.ino().to_string(),
        birth.to_string(),
    ))
}
