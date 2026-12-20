//! Canonical workspace reads and metadata resolution for browser composition.
use crate::{Context, Result, now, s};
use serde_json::{Map, Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug)]
pub(crate) struct Workspace {
    pub manifest: Value,
    pub metadata: PathBuf,
    pub root: PathBuf,
    pub registry: PathBuf,
    pub external: bool,
    pub legacy: bool,
}
pub(crate) fn tenant_segment(v: &str) -> bool {
    if v.is_empty()
        || v.encode_utf16().count() > 128
        || v.trim() != v
        || v == "."
        || v == ".."
        || v.ends_with(['.', ' '])
        || v.chars().any(|c| c < ' ' || "<>:\"/\\|?*".contains(c))
    {
        return false;
    }
    let stem = v.split('.').next().unwrap_or("").to_lowercase();
    !["con", "prn", "aux", "nul", "conin$", "conout$"].contains(&stem.as_str())
        && !((stem.starts_with("com") || stem.starts_with("lpt"))
            && stem[3..].chars().count() == 1
            && "0123456789¹²³".contains(&stem[3..]))
}
fn resource_id(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 128
        && v.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        && !v.ends_with(['.', ' '])
        && tenant_segment(v)
}
fn tenant_root(c: &Context) -> PathBuf {
    if c.storage_root
        .file_name()
        .is_some_and(|f| f.to_string_lossy().eq_ignore_ascii_case(&c.tenant_id))
    {
        c.storage_root.clone()
    } else {
        c.storage_root.join(&c.tenant_id)
    }
}
fn comparable_path(path:&Path)->String {
    let absolute=if path.is_absolute(){path.to_path_buf()}else{std::env::current_dir().unwrap_or_default().join(path)};
    let mut normalized=PathBuf::new();
    for component in absolute.components(){match component {
        std::path::Component::CurDir=>{},
        std::path::Component::ParentDir=>{normalized.pop();},
        other=>normalized.push(other.as_os_str()),
    }}
    let value=normalized.to_string_lossy().replace('\\',"/").trim_end_matches('/').to_owned();
    #[cfg(windows)]let value=value.to_lowercase();
    value
}
pub(crate) fn checked(path: &Path) -> Result<()> {
    for ancestor in path.ancestors() {
        match fs::symlink_metadata(ancestor) {
            Ok(m) => {
                let mut unsafe_path = m.file_type().is_symlink();
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    unsafe_path |= m.file_attributes() & 0x400 != 0;
                }
                if unsafe_path {
                    return Err("Workspace path traverses a symbolic link.".into());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(())
}
pub(crate) fn read(path: &Path) -> Result<Option<Value>> {
    checked(path)?;
    if path.is_file()
        && codevalanche_contained_fs::hard_link::link_count(path).map_err(|e| e.to_string())? > 1
    {
        return Err("Metadata hard link refused".into());
    }
    match fs::read_to_string(path) {
        Ok(v) => serde_json::from_str(&v)
            .map(Some)
            .map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
pub(crate) fn write(path: &Path, value: &Value) -> Result<()> {
    checked(path)?;
    let parent = path.parent().ok_or("no parent")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    checked(parent)?;
    let bytes = format!(
        "{}\n",
        serde_json::to_string_pretty(value).map_err(|e| e.to_string())?
    );
    codevalanche_fs_journal::atomic::write_atomic(
        path,
        bytes.as_bytes(),
        &codevalanche_fs_journal::atomic::AtomicWriteOptions::durable(),
        &codevalanche_fs_journal::FsLimits::default(),
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}
pub(crate) fn list(c: &Context) -> Result<Vec<Workspace>> {
    checked(&c.storage_root)?;
    fs::create_dir_all(&c.storage_root).map_err(|e| e.to_string())?;
    let tenant = tenant_root(c);
    let mut ids = vec![];
    let mut roots = vec![tenant.clone(), tenant.join(&c.tenant_id)];
    if c.tenant_id == "local-dev" {
        roots.push(c.storage_root.clone())
    }
    for root in roots {
        checked(&root)?;
        match fs::read_dir(root) {
            Ok(entries) => {
                let mut names: Vec<_> = entries
                    .filter_map(|e| e.ok())
                    .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect();
                names.sort();
                for id in names {
                    if id.starts_with("cws_") && resource_id(&id) && !ids.contains(&id) {
                        ids.push(id)
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    let mut workspaces = vec![];
    for id in ids {
        let slot = tenant.join(&id);
        if slot
            .join("registry-removed.json")
            .try_exists()
            .unwrap_or(false)
        {
            continue;
        }
        let missing_path = slot.join(".creator/registry-missing.json");
        let pointer = read(&slot.join(".creator/workspace-root.json"))
            .ok()
            .flatten();
        if let Some(pointer) = pointer.as_ref().filter(|p| {
            Path::new(s(&p["rootDir"])).is_absolute()
                && (p.get("schemaVersion").is_none() || p["schemaVersion"] == 2)
        }) {
            let external = Path::new(s(&pointer["rootDir"]));
            let absent = fs::symlink_metadata(external)
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
            if absent {
                if !missing_path.exists() {
                    let _ = write(
                        &missing_path,
                        &json!({"schemaVersion":1,"workspaceId":id,"tenantId":c.tenant_id,"rootDir":external.to_string_lossy(),"firstSeenMissingAt":now(c)}),
                    );
                }
                continue;
            } else if let Ok(Some(marker)) = read(&missing_path)
                && marker["schemaVersion"] == 1
                && marker["workspaceId"] == id
                && comparable_path(Path::new(s(&marker["rootDir"])))==comparable_path(Path::new(s(&pointer["rootDir"])))
                && checked(&missing_path).is_ok()
            {
                let _ = fs::remove_file(&missing_path);
            }
        }
        match load(&id, c, false) {
            Ok(mut w) => {
                let unreadable = slot.join(".creator/registry-unreadable.json");
                if unreadable.exists() {
                    checked(&unreadable)?;
                    let _ = fs::remove_file(unreadable);
                }
                if s(&w.manifest["lifecycle"]) == "creating" || !allowed(&w, c)? {
                    continue;
                }
                if w.manifest["reservedRole"].is_null()
                    && s(&w.manifest["gitManagement"]) == "codevalanche"
                    && (s(&w.manifest["slug"]) == "tasks" || s(&w.manifest["name"]) == "Tasks")
                {
                    w.manifest["reservedRole"] = json!("tasks_home");
                    let _ = write(&w.metadata.join("workspace.json"), &w.manifest);
                }
                workspaces.push(w)
            }
            Err(error) => {
                let marker = slot.join(".creator/registry-unreadable.json");
                if !marker.exists() && slot.is_dir() {
                    let _ = write(
                        &marker,
                        &json!({"schemaVersion":1,"workspaceId":id,"tenantId":c.tenant_id,"reason":error.chars().take(300).collect::<String>(),"firstSeenUnreadableAt":now(c)}),
                    );
                }
            }
        }
    }
    workspaces.sort_by(|a, b| s(&b.manifest["updatedAt"]).cmp(s(&a.manifest["updatedAt"])));
    Ok(workspaces)
}
fn load(id: &str, c: &Context, migrate: bool) -> Result<Workspace> {
    if !resource_id(id) {
        return Err("Workspace not found.".into());
    }
    let slot = tenant_root(c).join(id);
    checked(&slot)?;
    let pointer = read(&slot.join(".creator/workspace-root.json"))?;
    let mut moved_legacy = false;
    let (root, metadata, external, legacy) = if let Some(pointer) = pointer {
        let root = PathBuf::from(s(&pointer["rootDir"]));
        if !root.is_absolute()
            || (pointer.get("schemaVersion").is_some() && pointer["schemaVersion"] != 2)
            || (pointer.get("schemaVersion").is_none()
                && slot.join(".creator/workspace.json").exists())
        {
            return Err("Invalid workspace root pointer".into());
        }
        checked(&root)?;
        let identity = root_identity(&root)?;
        if pointer["schemaVersion"] == 2 && pointer["rootIdentity"] != identity {
            return Err("Workspace root identity changed".into());
        }
        if migrate && pointer["schemaVersion"] != 2 {
            write(
                &slot.join(".creator/workspace-root.json"),
                &json!({"schemaVersion":2,"rootDir":root.to_string_lossy(),"rootIdentity":identity}),
            )?
        }
        let metadata = if slot.join(".creator/workspace.json").exists() {
            slot.join(".creator")
        } else {
            root.join(".creator")
        };
        if migrate && metadata != slot.join(".creator") {
            let manifest =
                read(&metadata.join("workspace.json"))?.ok_or("Workspace manifest missing")?;
            if s(&manifest["id"]) != id {
                return Err("manifest id mismatch".into());
            }
            copy_metadata(&metadata, &slot.join(".creator"), 0, &mut (0usize, 0u64))?;
            (root, slot.join(".creator"), true, false)
        } else {
            (root, metadata, true, false)
        }
    } else if slot.join(".creator/workspace.json").exists() {
        (slot.clone(), slot.join(".creator"), false, false)
    } else {
        let nested = tenant_root(c).join(&c.tenant_id).join(id);
        let root = if nested.join(".creator/workspace.json").exists() {
            nested
        } else if c.tenant_id == "local-dev"
            && c.storage_root
                .join(id)
                .join(".creator/workspace.json")
                .exists()
        {
            c.storage_root.join(id)
        } else {
            slot.clone()
        };
        if migrate && root != slot {
            checked(&root)?;
            if slot.exists() {
                return Err("Legacy workspace migration destination exists".into());
            }
            let raw = read(&root.join(".creator/workspace.json"))?.ok_or("manifest missing")?;
            parse_manifest(&raw, id, &root, false, c)?;
            fs::create_dir_all(slot.parent().unwrap()).map_err(|e| e.to_string())?;
            checked(slot.parent().unwrap())?;
            codevalanche_fs_journal::atomic::move_entry(&root, &slot).map_err(|e| e.to_string())?;
            moved_legacy = true;
            (slot.clone(), slot.join(".creator"), false, false)
        } else {
            let legacy = root != slot;
            (root.clone(), root.join(".creator"), false, legacy)
        }
    };
    checked(&root)?;
    checked(&metadata)?;
    if metadata.join("workspace.json").is_file() {
        register_identity(&root)?;
    }
    inspect_durability(&metadata, c);
    let raw = read(&metadata.join("workspace.json"))?.ok_or("Workspace manifest missing")?;
    if !external && s(&raw["gitManagement"]) == "external_read_only" {
        return Err("External workspace pointer missing".into());
    }
    if !external
        && !moved_legacy
        && root == slot
        && ["codevalanche", "creator"].contains(&s(&raw["gitManagement"]))
        && comparable_path(Path::new(s(&raw["rootDir"])))!=comparable_path(&root)
    {
        return Err("External workspace pointer missing".into());
    }
    let manifest = parse_manifest(&raw, id, &root, external, c)?;
    if migrate {
        let canonical = manifest.as_object().unwrap();
        let original = raw.as_object().ok_or("manifest object")?;
        let parsed_tenant = raw.get("tenantId").map(s).unwrap_or("local-dev");
        let parsed_owner = raw.get("ownerId").map(s).unwrap_or("local-user");
        let old_git = if s(&raw["gitManagement"]) == "creator" {
            "codevalanche"
        } else {
            s(&raw["gitManagement"])
        };
        if s(&manifest["rootDir"]) != s(&raw["rootDir"])
            || parsed_tenant != s(&manifest["tenantId"])
            || parsed_owner != s(&manifest["ownerId"])
            || old_git != s(&manifest["gitManagement"])
            || original.keys().any(|k| !canonical.contains_key(k))
            || raw["templateId"] != manifest["templateId"]
        {
            write(&metadata.join("workspace.json"), &manifest)?;
        }
    }
    Ok(Workspace {
        manifest,
        metadata,
        root,
        registry: slot,
        external,
        legacy,
    })
}
pub(crate) fn canonicalize_selected(w: &mut Workspace, c: &Context) -> Result<()> {
    *w = load(s(&w.manifest["id"]), c, true)?;
    Ok(())
}
pub(crate) fn resolve(c: &Context, id: &str) -> Result<Workspace> {
    if !c.storage_root.is_absolute() || c.user_id.is_empty() || !tenant_segment(&c.tenant_id) {
        return Err("invalid identity".into());
    }
    let candidate = load(id, c, false)?;
    if s(&candidate.manifest["lifecycle"]) == "creating" || !allowed(&candidate, c)? {
        return Err("Workspace not found.".into());
    }
    let canonical = load(id, c, true)?;
    if s(&canonical.manifest["lifecycle"]) == "creating" || !allowed(&canonical, c)? {
        return Err("Workspace not found.".into());
    }
    Ok(canonical)
}
fn register_identity(root: &Path) -> Result<()> {
    use std::{
        collections::HashMap,
        sync::{Mutex, OnceLock},
    };
    static IDENTITIES: OnceLock<Mutex<HashMap<PathBuf, Value>>> = OnceLock::new();
    let current = root_identity(root)?;
    let mut identities = IDENTITIES
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| "root identity cache poisoned")?;
    if let Some(previous) = identities.get(root) {
        if previous != &current {
            return Err("Workspace physical root identity changed".into());
        }
    } else {
        identities.insert(root.to_owned(), current);
    }
    Ok(())
}
fn copy_metadata(from: &Path, to: &Path, depth: usize, budget: &mut (usize, u64)) -> Result<()> {
    fn collect(
        from: &Path,
        to: &Path,
        depth: usize,
        budget: &mut (usize, u64),
        plan: &mut Vec<(PathBuf, Vec<u8>)>,
    ) -> Result<()> {
        if depth > 64 {
            return Err("metadata depth exceeded".into());
        }
        checked(from)?;
        checked(to)?;
        for entry in fs::read_dir(from).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let src = entry.path();
            let dst = to.join(entry.file_name());
            checked(&src)?;
            checked(&dst)?;
            if src.is_dir() {
                if dst.exists() && !dst.is_dir() {
                    return Err("metadata destination directory invalid".into());
                }
                collect(&src, &dst, depth + 1, budget, plan)?
            } else {
                let metadata = fs::metadata(&src).map_err(|e| e.to_string())?;
                if !metadata.is_file()
                    || codevalanche_contained_fs::hard_link::link_count(&src)
                        .map_err(|e| e.to_string())?
                        > 1
                {
                    return Err("metadata source is not a private regular file".into());
                }
                let size = metadata.len();
                budget.0 += 1;
                budget.1 += size;
                if size > 64 * 1024 * 1024 || budget.0 > 10000 || budget.1 > 512 * 1024 * 1024 {
                    return Err("metadata migration budget exceeded".into());
                }
                if dst.exists() && !dst.is_file() {
                    return Err("metadata destination file invalid".into());
                }
                if dst.file_name().is_some_and(|v| v == "agent-tools.json")
                    && dst
                        .with_file_name("agent-tools.json.lock")
                        .join("protocol.json")
                        .try_exists()
                        .unwrap_or(true)
                {
                    return Err("workspace_share_lease_cutover_active".into());
                }
                plan.push((dst, fs::read(&src).map_err(|e| e.to_string())?));
            }
        }
        Ok(())
    }
    let mut plan = vec![];
    collect(from, to, depth, budget, &mut plan)?;
    let mut ancestor = to;
    while !ancestor.exists() {
        ancestor = ancestor.parent().ok_or("migration ancestor missing")?;
    }
    if fs2::available_space(ancestor).map_err(|e| e.to_string())? < budget.1 {
        return Err("metadata migration insufficient free space".into());
    }
    plan.sort_by(|(a, _), (b, _)| {
        let am = a == &to.join("workspace.json");
        let bm = b == &to.join("workspace.json");
        am.cmp(&bm).then_with(|| a.cmp(b))
    });
    for (dst, bytes) in plan {
        checked(&dst)?;
        fs::create_dir_all(dst.parent().ok_or("migration parent")?).map_err(|e| e.to_string())?;
        checked(&dst)?;
        codevalanche_fs_journal::atomic::write_atomic(
            &dst,
            &bytes,
            &codevalanche_fs_journal::atomic::AtomicWriteOptions::durable(),
            &codevalanche_fs_journal::FsLimits::default(),
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}
fn parse_manifest(
    raw: &Value,
    id: &str,
    root: &Path,
    external: bool,
    c: &Context,
) -> Result<Value> {
    let mut validated = raw.clone();
    if let Some(name) = validated.get_mut("name")
        && let Some(v) = name.as_str()
    {
        *name = json!(v.trim())
    }
    validated["templateId"] = json!("general_code_project");
    if s(&validated["gitManagement"]) == "creator" {
        validated["gitManagement"] = json!("codevalanche")
    }
    crate::schema::parse("CodevalancheWorkspaceManifestSchema", &validated)?;
    let o = raw
        .as_object()
        .ok_or("Workspace manifest must be an object")?;
    for key in ["id", "name", "slug", "createdAt", "updatedAt", "rootDir"] {
        if s(&raw[key]).is_empty() {
            return Err(format!("Invalid workspace manifest {key}"));
        }
    }
    if s(&raw["id"]) != id {
        return Err("Workspace manifest id mismatch".into());
    }
    if raw["gitInitialized"].as_bool().is_none() {
        return Err("Invalid workspace gitInitialized".into());
    }
    for key in ["createdAt", "updatedAt"] {
        if chrono::DateTime::parse_from_rfc3339(s(&raw[key])).is_err() {
            return Err(format!("Invalid date {key}"));
        }
    }
    let mut out = Map::new();
    for key in [
        "id",
        "tenantId",
        "ownerId",
        "name",
        "slug",
        "templateId",
        "brief",
        "fidelityMode",
        "intakeCreatedAt",
        "createdAt",
        "updatedAt",
        "rootDir",
        "gitInitialized",
        "gitManagement",
        "latestCommitSha",
        "projectContextId",
        "primarySource",
        "selectedDemoReference",
        "imageReference",
        "figmaReference",
        "specReference",
        "startRequestId",
        "lifecycle",
        "reservedRole",
    ] {
        if key == "gitManagement" && !o.contains_key(key) {
            continue;
        }
        let val = match key {
            "tenantId" => json!(c.tenant_id),
            "ownerId" => o.get(key).cloned().unwrap_or(json!("local-user")),
            "templateId" => json!("general_code_project"),
            "name" => {
                let name = s(&raw[key]).trim();
                if name.is_empty() || name.encode_utf16().count() > 120 {
                    return Err("Invalid workspace name".into());
                }
                json!(name)
            }
            "rootDir" => json!(root.to_string_lossy()),
            "gitManagement" => {
                let value = if external {
                    "external_read_only"
                } else {
                    match s(&raw[key]) {
                        "creator" | "codevalanche" => "codevalanche",
                        "external_read_only" => "external_read_only",
                        "" => "codevalanche",
                        _ => return Err("Invalid git management".into()),
                    }
                };
                json!(value)
            }
            "fidelityMode" => {
                let value = o.get(key).map(s).unwrap_or("close");
                if !["exact", "close", "inspired"].contains(&value) {
                    return Err("Invalid fidelity".into());
                }
                json!(value)
            }
            "brief" | "intakeCreatedAt" | "latestCommitSha" | "projectContextId" => {
                o.get(key).cloned().unwrap_or(Value::Null)
            }
            _ => match o.get(key) {
                Some(v) => v.clone(),
                None => continue,
            },
        };
        if [
            "brief",
            "intakeCreatedAt",
            "latestCommitSha",
            "projectContextId",
            "primarySource",
            "selectedDemoReference",
            "imageReference",
            "figmaReference",
            "specReference",
            "startRequestId",
            "reservedRole",
        ]
        .contains(&key)
            && !val.is_null()
            && !val.is_string()
        {
            return Err(format!("Invalid {key}"));
        }
        if key == "reservedRole"
            && !val.is_null()
            && !["tasks_home", "projectless_task"].contains(&s(&val))
        {
            return Err("Invalid role".into());
        }
        if key == "lifecycle" && !["creating", "ready"].contains(&s(&val)) {
            return Err("Invalid lifecycle".into());
        }
        let val = if [
            "selectedDemoReference",
            "imageReference",
            "figmaReference",
            "specReference",
        ]
        .contains(&key)
            && val.is_string()
        {
            json!(s(&val).trim())
        } else {
            val
        };
        out.insert(key.into(), val);
    }
    if !out.contains_key("gitManagement") {
        out.insert(
            "gitManagement".into(),
            json!(if external {
                "external_read_only"
            } else {
                "codevalanche"
            }),
        );
    }
    Ok(Value::Object(out))
}
pub(crate) fn summary(w: &Value) -> Value {
    let mut out = Map::new();
    for key in [
        "id",
        "tenantId",
        "ownerId",
        "name",
        "slug",
        "templateId",
        "fidelityMode",
        "createdAt",
        "updatedAt",
        "gitInitialized",
        "gitManagement",
        "latestCommitSha",
        "projectContextId",
        "rootDir",
        "reservedRole",
    ] {
        out.insert(key.into(), w.get(key).cloned().unwrap_or(Value::Null));
    }
    Value::Object(out)
}
pub(crate) fn allowed(w: &Workspace, c: &Context) -> Result<bool> {
    if !c.browser_policy {
        return Ok(true);
    }
    let Some(profile) = &c.profile_dir else {
        return Ok(false);
    };
    if checked(&w.root).is_err() {
        return Ok(false);
    }
    let Ok(actual) = fs::canonicalize(&w.root) else {
        return Ok(false);
    };
    let Ok(private) = fs::canonicalize(profile) else {
        return Ok(false);
    };
    if !actual.starts_with(&private) && !private.starts_with(&actual) {
        return Ok(true);
    }
    if actual == private {
        return Ok(false);
    }
    Ok(
        actual.starts_with(&private)
            && fs::canonicalize(&w.registry).is_ok_and(|expected| expected == actual)
            && !w.external
            && !w.legacy,
    )
}
fn inspect_durability(metadata: &Path, c: &Context) {
    use sha2::{Digest, Sha256};
    let Some(root) = metadata.parent() else {
        return;
    };
    let time = chrono::DateTime::parse_from_rfc3339(&now(c))
        .map(|t| t.timestamp_millis())
        .unwrap_or_else(|_| chrono::Utc::now().timestamp_millis());
    // Agent turns are restored only when the person asks (the turn row's
    // "Restore files" action); opening a workspace never replays one.
    // Identical first-party recovery mechanism used by the existing kernel
    // host. Read-only workspace opens retain its best-effort failure policy.
    let _ = codevalanche_fs_journal::sweep::sweep_atomic_temp_files(root, time);
    let recovered = codevalanche_fs_journal::recovery::recover(
        root,
        &metadata.join("mutations"),
        time,
        &codevalanche_fs_journal::FsLimits::default(),
    );
    if let Ok(report) = recovered
        && let Some(latest) = report.completed.iter().map(|t| t.committed_at_ms).max()
        && let Ok(Some(mut manifest)) = read(&metadata.join("workspace.json"))
    {
        let prior = chrono::DateTime::parse_from_rfc3339(s(&manifest["updatedAt"]))
            .map(|t| t.timestamp_millis())
            .unwrap_or(-1);
        if prior < latest
            && let Some(date) = chrono::DateTime::from_timestamp_millis(latest)
        {
            manifest["updatedAt"] =
                json!(date.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            let _ = write(&metadata.join("workspace.json"), &manifest);
        }
    }
    if let Ok(Some(journal)) = read(&metadata.join("mutation-journal.json")) {
        let Some(files) = journal["files"].as_array() else {
            return;
        };
        if files.is_empty() || journal["version"] != 1 {
            return;
        }
        let mut complete = true;
        let mut rolled_back = true;
        for item in files {
            let relative = s(&item["relativePath"]);
            if relative.is_empty()
                || relative.contains(':')
                || Path::new(relative).is_absolute()
                || relative.replace('\\', "/").split('/').any(|v| v == "..")
            {
                return;
            }
            let target = root.join(relative);
            if checked(&target).is_err() {
                return;
            }
            let hash = match fs::read(&target) {
                Ok(v) => json!(format!("{:x}", Sha256::digest(v))),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Null,
                Err(_) => return,
            };
            complete &= hash
                == if s(&item["action"]) == "delete" {
                    Value::Null
                } else {
                    item["contentSha256"].clone()
                };
            rolled_back &= hash == item["previousContentSha256"];
        }
        if complete {
            let Ok(Some(mut manifest)) = read(&metadata.join("workspace.json")) else {
                return;
            };
            if manifest["id"] != journal["workspaceId"] {
                return;
            }
            if s(&manifest["updatedAt"]) < s(&journal["createdAt"]) {
                manifest["updatedAt"] = journal["createdAt"].clone();
                if write(&metadata.join("workspace.json"), &manifest).is_err() {
                    return;
                }
            }
        }
        if complete || rolled_back {
            let path = metadata.join("mutation-journal.json");
            if checked(&path).is_ok() {
                let _ = fs::remove_file(path);
            }
        }
    }
}
pub(crate) fn root_identity(root: &Path) -> Result<Value> {
    checked(root)?;
    let real = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let real = real
        .to_string_lossy()
        .trim_start_matches("\\\\?\\")
        .to_owned();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, GetFileInformationByHandle,
        };
        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(root)
            .map_err(|e| e.to_string())?;
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let m = file.metadata().map_err(|e| e.to_string())?;
        let birth = (m.creation_time() / 10000).saturating_sub(11644473600000);
        Ok(
            json!({"schemaVersion":1,"realPath":real,"device":info.dwVolumeSerialNumber.to_string(),"inode":(((info.nFileIndexHigh as u64)<<32)|info.nFileIndexLow as u64).to_string(),"birthtimeMs":birth.to_string()}),
        )
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let m = fs::metadata(root).map_err(|e| e.to_string())?;
        let birth = m
            .created()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);
        Ok(
            json!({"schemaVersion":1,"realPath":real,"device":m.dev().to_string(),"inode":m.ino().to_string(),"birthtimeMs":birth.to_string()}),
        )
    }
}
