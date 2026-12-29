use crate::{Automation, DomainError, Result, Workspace};
use codevalanche_fs_atomic::{atomic::{replace_writable_file, AtomicWriteOptions}, FsLimits};
use fs2::FileExt;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const MAX_LEDGER_BYTES: u64 = 32 * 1024 * 1024;
#[derive(Clone, Debug)]
pub struct WorkspaceStore {
    root: PathBuf,
}
pub struct WorkspaceGuard {
    root: PathBuf,
    _lock: File,
}
impl WorkspaceStore {
    /// The root is resolved and tenant-authorized by Projects. Never derive .creator.
    pub fn open(w: &Workspace) -> Result<Self> {
        if !w.metadata_root.is_absolute() {
            return Err(DomainError::new(503, "projects_metadata_root_invalid"));
        }
        fs::create_dir_all(&w.metadata_root)?;
        let metadata = fs::canonicalize(&w.metadata_root)?;
        let root = metadata.join("automations");
        if fs::symlink_metadata(&root).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(DomainError::new(500, "automation_storage_symlink_refused"));
        }
        fs::create_dir_all(&root)?;
        let root = fs::canonicalize(root)?;
        if !root.starts_with(metadata) {
            return Err(DomainError::new(500, "automation_storage_escape"));
        }
        Ok(Self { root })
    }
    pub fn lock(&self) -> Result<WorkspaceGuard> {
        let path = self.root.join(".native-domain.lock");
        reject_link(&path)?;
        let lock = codevalanche_fs_atomic::atomic::open_lock_file(&path)?;
        let start = Instant::now();
        loop {
            match lock.try_lock_exclusive() {
                Ok(()) => break,
                Err(e)
                    if (e.kind() == std::io::ErrorKind::WouldBlock
                        || e.raw_os_error() == fs2::lock_contended_error().raw_os_error())
                        && start.elapsed() < Duration::from_secs(5) =>
                {
                    std::thread::sleep(Duration::from_millis(10))
                }
                Err(_) => return Err(DomainError::new(503, "automation_workspace_busy")),
            }
        }
        Ok(WorkspaceGuard {
            root: self.root.clone(),
            _lock: lock,
        })
    }
}
fn reject_link(p: &Path) -> Result<()> {
    if fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(DomainError::new(500, "automation_storage_symlink_refused"));
    }
    Ok(())
}
impl WorkspaceGuard {
    pub fn read<T: DeserializeOwned>(&self, name: &str) -> Result<Vec<T>> {
        let path = self.path(name)?;
        reject_link(&path)?;
        let mut file = match File::open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(e.into()),
        };
        if !file.metadata()?.is_file() || file.metadata()?.len() > MAX_LEDGER_BYTES {
            return Err(DomainError::new(500, "automation_ledger_oversize"));
        }
        let mut bytes = Vec::new();
        Read::by_ref(&mut file)
            .take(MAX_LEDGER_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_LEDGER_BYTES {
            return Err(DomainError::new(500, "automation_ledger_oversize"));
        }
        Ok(serde_json::from_slice(&bytes)?)
    }
    pub fn write<T: Serialize>(&self, name: &str, rows: &[T]) -> Result<()> {
        let path = self.path(name)?;
        reject_link(&path)?;
        let mut bytes = serde_json::to_vec_pretty(rows)?;
        bytes.push(b'\n');
        if bytes.len() as u64 > MAX_LEDGER_BYTES {
            return Err(DomainError::new(500, "automation_ledger_oversize"));
        }
        if path.parent().is_none() {
            return Err(DomainError::new(500, "automation_path_invalid"));
        }
        let options = AtomicWriteOptions {
            preserve_permissions: false,
            ..AtomicWriteOptions::durable()
        };
        let limits = FsLimits {
            max_file_bytes: u64::MAX,
            ..FsLimits::default()
        };
        replace_writable_file(&path, &bytes, &options, &limits)
            .map_err(|_| DomainError::new(500, "automation_storage_unavailable"))?;
        if fs::read(&path)? != bytes {
            return Err(DomainError::new(500, "automation_write_unconfirmed"));
        }
        Ok(())
    }
    fn path(&self, name: &str) -> Result<PathBuf> {
        if name.is_empty()
            || name.contains(['/', '\\'])
            || !name.ends_with(".json")
            || name.contains("..")
        {
            return Err(DomainError::new(500, "automation_ledger_name_invalid"));
        }
        Ok(self.root.join(name))
    }
    pub fn definitions(&self) -> Result<Vec<Automation>> {
        let raw: Vec<Value> = self.read("automations.json")?;
        let mut rows = Vec::with_capacity(raw.len());
        for mut value in raw {
            normalize_legacy_policy(&mut value)?;
            rows.push(serde_json::from_value::<Automation>(value)?);
        }
        if rows.len() > 100 {
            return Err(DomainError::new(
                500,
                "automation_definition_capacity_exhausted",
            ));
        }
        for a in &rows {
            if a.id.is_empty()
                || a.id.len() > 128
                || a.id
                    .bytes()
                    .any(|c| !c.is_ascii_alphanumeric() && !b"_.-".contains(&c))
                || a.name.trim().is_empty()
                || a.instructions.trim().is_empty()
                || a.revision == 0
            {
                return Err(DomainError::new(500, "automation_definition_invalid"));
            }
            crate::normalize_trigger(&a.trigger)?;
        }
        Ok(rows)
    }
    pub fn write_definitions(&self, rows: &[Automation]) -> Result<()> {
        if rows.len() > 100 {
            return Err(DomainError::new(
                400,
                "codevalanche_desktop_automation_limit_reached:100",
            ));
        }
        self.write("automations.json", rows)
    }
    pub fn runs(&self) -> Result<Vec<Value>> {
        let mut rows: Vec<Value> = self.read("runs.json")?;
        for r in &mut rows {
            // Older versions saved every retention run as "propose"; it worked in the project itself.
            if r["mode"] == "propose" {
                r["mode"] = json!("local");
            }
            if ["runId", "automationId", "startedAt"]
                .iter()
                .any(|k| r[*k].as_str().is_none_or(|s| s.is_empty()))
                || !matches!(
                    r["outcome"].as_str(),
                    Some(
                        "running"
                            | "success"
                            | "waiting_review"
                            | "failed"
                            | "canceled"
                            | "no_findings"
                            | "skipped"
                    )
                )
                || !matches!(
                    r["triggerFired"].as_str(),
                    Some("manual" | "schedule" | "catch_up" | "retry")
                )
                || !matches!(r["mode"].as_str(), Some("local" | "worktree"))
                || r["findings"].as_array().is_none_or(|findings| {
                    findings.iter().any(|f| {
                        ["id", "title"]
                            .iter()
                            .any(|k| f[*k].as_str().is_none_or(|s| s.is_empty()))
                            || !matches!(
                                f["severity"].as_str(),
                                Some("high" | "medium" | "low" | "info")
                            )
                    })
                })
                || r["changedPaths"]
                    .as_array()
                    .is_none_or(|paths| paths.iter().any(|p| !p.is_string()))
            {
                return Err(DomainError::new(500, "automation_run_invalid"));
            }
        }
        for row in &mut rows {
            if let Some(definition) = row.get_mut("definition") {
                normalize_legacy_policy(definition)?;
                if definition.get("kind").is_none() {
                    definition["kind"] = json!("agent");
                }
            }
        }
        rows.sort_by(|a, b| b["startedAt"].as_str().cmp(&a["startedAt"].as_str()));
        Ok(rows)
    }
    pub fn upsert_run(&self, run: Value) -> Result<()> {
        let mut rows = self.runs()?;
        rows.retain(|r| r["runId"] != run["runId"]);
        rows.push(run);
        rows.sort_by(|a, b| b["startedAt"].as_str().cmp(&a["startedAt"].as_str()));
        let running = rows.iter().filter(|r| r["outcome"] == "running").count();
        if running > 120 {
            return Err(DomainError::new(
                500,
                "automation_active_run_capacity_exhausted",
            ));
        }
        let mut settled_left = 120 - running;
        rows.retain(|r| {
            if r["outcome"] == "running" {
                true
            } else if settled_left > 0 {
                settled_left -= 1;
                true
            } else {
                false
            }
        });
        self.write("runs.json", &rows)
    }
    pub fn cache_definition(
        &self,
        store_id: &str,
        authority_id: &str,
        fingerprint: &str,
        definition: &Value,
        referenced: &std::collections::BTreeSet<String>,
    ) -> Result<()> {
        if store_id.len() != 24 || !store_id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(DomainError::new(
                500,
                "automation_definition_store_identity_invalid",
            ));
        }
        let name = format!("native-definitions-{store_id}.json");
        let mut rows: Vec<Value> = self.read(&name)?;
        rows.retain(|r| {
            r["authorityId"] != authority_id
                || r["definitionFingerprint"]
                    .as_str()
                    .is_some_and(|f| referenced.contains(f))
        });
        if let Some(found) = rows
            .iter()
            .find(|r| r["authorityId"] == authority_id && r["definitionFingerprint"] == fingerprint)
        {
            if found["definition"] != *definition {
                return Err(DomainError::new(
                    409,
                    "automation_definition_fingerprint_conflict",
                ));
            }
            return Ok(());
        }
        if rows.len() >= 1024 {
            return Err(DomainError::new(
                503,
                "codevalanche_desktop_automation_native_definition_capacity_exhausted",
            ));
        }
        rows.push(json!({"nativeStoreId":store_id,"authorityId":authority_id,"definitionFingerprint":fingerprint,"definition":definition}));
        self.write(&name, &rows)
    }
    pub fn cached_definition(
        &self,
        store_id: &str,
        authority_id: &str,
        fingerprint: &str,
    ) -> Result<Value> {
        for name in [
            format!("native-definitions-{store_id}.json"),
            "native-definitions.json".into(),
        ] {
            let rows: Vec<Value> = self.read(&name)?;
            if let Some(r) = rows.into_iter().find(|r| {
                r["authorityId"] == authority_id && r["definitionFingerprint"] == fingerprint
            }) {
                return Ok(r["definition"].clone());
            }
        }
        Err(DomainError::new(
            503,
            "codevalanche_desktop_automation_native_definition_unavailable",
        ))
    }
}
fn normalize_legacy_policy(value: &mut Value) -> Result<()> {
    if let Some(policy) = value.get("retryPolicy") {
        if !policy.is_object()
            || !matches!(
                policy["strategy"].as_str(),
                Some("none" | "fixed" | "exponential")
            )
            || ["maxAttempts", "baseDelayMs", "maxDelayMs"]
                .iter()
                .any(|k| !policy[*k].is_number())
        {
            return Err(DomainError::new(500, "automation_retry_policy_invalid"));
        }
        value["retryPolicy"] = serde_json::to_value(crate::normalized_retry(policy))?;
    }
    if let Some(policy) = value.get("cooldown") {
        if !policy["enabled"].is_boolean()
            || !policy["afterConsecutiveFailures"].is_number()
            || !policy["cooldownMs"].is_number()
        {
            return Err(DomainError::new(500, "automation_cooldown_invalid"));
        }
        value["cooldown"] = serde_json::to_value(crate::normalized_cooldown(policy))?;
    }
    // V7: an agent automation saved before permission modes, for an agent that
    // has them, runs on the CLI's own mode (no flag), as a new one does when
    // nothing is picked; a run snapshot of one retries the same way. Never a
    // retention job.
    if value.get("nativePermission").is_none_or(Value::is_null)
        && value.get("kind").and_then(Value::as_str).unwrap_or("agent") == "agent"
    {
        let field = match value.get("harnessId").and_then(Value::as_str) {
            Some("codex") => Some("permissions"),
            Some("claude-code") => Some("permissionMode"),
            Some("zcode") => Some("mode"),
            _ => None,
        };
        if let Some(field) = field {
            const OWN_MODE: &str = "codevalanche:harness-default";
            value["nativePermission"] = json!({"contractId": value["harnessId"], "value": OWN_MODE, "native": {field: OWN_MODE}});
        }
    }
    if let Some(permission) = value.get("nativePermission").filter(|p| !p.is_null()) {
        if crate::normalize_permission(permission["contractId"].as_str(), Some(permission))
            .is_none()
        {
            return Err(DomainError::new(
                500,
                "automation_native_permission_invalid",
            ));
        }
    }
    Ok(())
}
