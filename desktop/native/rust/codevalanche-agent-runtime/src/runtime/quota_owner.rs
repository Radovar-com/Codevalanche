//! FN-3's production `QuotaNativeOwner`: where a run's subscription-quota
//! checkpoint lives, what the interrupted turn did to the project, and
//! whether the same subscription is ready again after its reset.
//!
//! - Roots (`workspaceSubscriptionQuotaCheckpointFiles.ts`): the checkpoint's
//!   metadata is the project's `.creator` (its registered sidecar when FN-1
//!   binds one); the signed authority sits under the app's own state root,
//!   one folder per project named by a digest of the project's path, except a
//!   checkpoint already anchored at the pre-#181 sibling folder. Without the
//!   app's state root nothing is named and the checkpoint fails closed.
//! - Watermark (`workspaceSubscriptionQuotaEffectSnapshot.ts`): the turn only
//!   notes the clock; a pause walks the project's metadata and asks whether
//!   anything was written since the provider could first have acted.
//! - Readiness (`workspaceSubscriptionQuotaReadiness.ts`): built only from
//!   server-owned provider and sign-in state (FN-2), never from the client.
use super::{
    quota::{QuotaEffectMark, QuotaNativeOwner, QuotaRoots},
    RunScope,
};
use crate::{AgentContext, AgentError, AgentResult};
use codevalanche_agent_control::canonical_json;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

fn fail(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}
fn hash_text(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

const AUTHORITY_DIRECTORY: &str = "subscription-quota-authority";
const AUTHORITY_ROOT_DIGEST_DOMAIN: &str = "codevalanche-workspace-subscription-quota-authority-root/v1";
const LEGACY_AUTHORITY_ROOT_SUFFIX: &str = ".creator-subscription-quota-authority";
const CHECKPOINT_STATE_FILES: [&str; 3] = ["state-pointer.json", "journal.jsonl", "transaction.wal.json"];

/// `path.resolve(root)` as Node spells a local path: no verbatim prefix.
fn node_path(root: &Path) -> String {
    let text = root.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

/// `resolveCodevalancheWorkspaceSubscriptionQuotaAuthorityRoot`.
pub fn authority_root(user_data: &Path, workspace_root: &Path) -> PathBuf {
    let normalized = node_path(workspace_root).replace('\\', "/");
    let normalized = normalized.trim_end_matches('/');
    // Case-folded on Windows, as the filesystem the old sibling path relied on is.
    let key = if cfg!(windows) {
        normalized.to_lowercase()
    } else {
        normalized.to_owned()
    };
    user_data
        .join(AUTHORITY_DIRECTORY)
        .join(hash_text(&format!("{AUTHORITY_ROOT_DIGEST_DOMAIN}\0{key}")))
}

/// `resolveCheckpointAuthorityRoot`: the app's root, unless this checkpoint
/// already exists with its authority journal at the pre-#181 location only.
pub fn checkpoint_authority_root(
    user_data: Option<&Path>,
    workspace_root: &Path,
    metadata_root: &Path,
    checkpoint_id: &str,
) -> Option<PathBuf> {
    let current = user_data.map(|data| authority_root(data, workspace_root));
    let journal = format!("{checkpoint_id}.jsonl");
    if let Some(current) = &current {
        if current.join(&journal).exists() {
            return Some(current.clone());
        }
    }
    let legacy = PathBuf::from(format!("{}{LEGACY_AUTHORITY_ROOT_SUFFIX}", node_path(workspace_root)));
    if legacy.join(&journal).exists() {
        let checkpoint = metadata_root
            .join("subscription-quota")
            .join("checkpoints")
            .join(checkpoint_id);
        if CHECKPOINT_STATE_FILES.iter().any(|name| checkpoint.join(name).exists()) {
            return Some(legacy);
        }
    }
    current
}

/// The run's live provider and sign-in facts, as FN-2 owns them.
pub trait ReadinessFacts: Send + Sync {
    /// None means the original account could not be verified. An empty
    /// collection means a verified sign-in with no fresh usage readings.
    fn codex_windows(&self, _run: &str, _proof: &str) -> Option<Vec<Value>> {
        None
    }
    /// The provider's runtime status (`status`, `authMode`, `message`,
    /// `capabilities`), or `None` when it cannot be read.
    fn runtime(&self, provider: &str) -> Option<Value>;
    /// The default Claude account's sign-in (`detectCodevalancheDesktopClaudeCliStatus`).
    fn claude(&self) -> Option<ClaudeSignIn>;
    /// A signed-in, runnable Claude source matching the paused request.
    fn bound_claude(&self, _run: &str, _proof: &str) -> Option<ClaudeSignIn> {
        None
    }
    /// `CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH`.
    fn authority_epoch(&self) -> Option<String>;
}
pub struct ClaudeSignIn {
    pub signed_in: bool,
    pub credential_fingerprint: Option<String>,
    pub verification_state: String,
}

pub struct NativeQuotaOwner {
    /// `CODEVALANCHE_DESKTOP_USER_DATA_DIR`; `None` names no authority.
    pub user_data: Option<PathBuf>,
    pub facts: Arc<dyn ReadinessFacts>,
}

/// `getCodevalancheSubscriptionQuotaProviderPolicy(...).authRoute`.
fn policy_auth_route(provider: &str) -> AgentResult<&'static str> {
    match provider {
        "codex" => Ok("codex_chatgpt_subscription"),
        "anthropic-cli" => Ok("claude_subscription"),
        "zai-plan" => Ok("zai_coding_plan_subscription"),
        other => Err(AgentError::new(
            409,
            "codevalanche_subscription_quota_policy_missing",
            &format!("codevalanche_subscription_quota_policy_missing:{other}"),
        )),
    }
}
fn instant(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|time| time.timestamp_millis())
}

impl QuotaNativeOwner for NativeQuotaOwner {
    fn roots(&self, ctx: &AgentContext, scope: &RunScope, checkpoint_id: &str) -> AgentResult<QuotaRoots> {
        let root = scope
            .workspace_root
            .to_str()
            .ok_or_else(|| fail("workspace_subscription_quota_root_unavailable"))?;
        let metadata_root =
            crate::http::runs::recovery_attempts::metadata_root_for(ctx, &scope.workspace_id, root)
                .join(".creator");
        let authority_root = checkpoint_authority_root(
            self.user_data.as_deref(),
            &scope.workspace_root,
            &metadata_root,
            checkpoint_id,
        )
        .ok_or_else(|| fail("workspace_subscription_quota_authority_root_unavailable"))?;
        Ok(QuotaRoots {
            metadata_root,
            authority_root,
        })
    }
    fn watermark(&self, _: &AgentContext, scope: &RunScope) -> AgentResult<Box<dyn QuotaEffectMark>> {
        Ok(Box::new(EffectWatermark {
            workspace_root: scope.workspace_root.clone(),
            turn_started_at_ms: now_ms(),
        }))
    }
    fn readiness(&self, ctx: &AgentContext, _: &RunScope, checkpoint: &Value) -> AgentResult<Value> {
        let observed_at = ctx.now.clone();
        let provider = checkpoint["provider"].as_str().unwrap_or("");
        let auth_route = policy_auth_route(provider)?;
        if checkpoint["authRoute"] != auth_route {
            return Err(fail("workspace_subscription_quota_readiness_auth_route_mismatch"));
        }
        let unknown = || fail("workspace_subscription_quota_readiness_reset_unknown");
        let latest = checkpoint["attempts"]
            .as_array()
            .and_then(|attempts| attempts.last())
            .ok_or_else(unknown)?;
        let reset_at = &latest["resetAt"];
        let reset = reset_at.as_str().and_then(instant).ok_or_else(unknown)?;
        let rejected = latest["observedAt"].as_str().and_then(instant).ok_or_else(unknown)?;
        let now = instant(&observed_at).ok_or_else(unknown)?;
        // A reset already past when this attempt was rejected cannot schedule
        // another automatic attempt, even if the machine clock later changes.
        if reset <= rejected {
            return Err(unknown());
        }
        if now < reset {
            return Err(fail("workspace_subscription_quota_readiness_reset_not_reached"));
        }
        let (identity, evidence) = if let Some(binding) = checkpoint.get("codexBinding") {
            let unavailable = || fail("workspace_subscription_quota_readiness_subscription_unavailable");
            let run = binding["run"].as_str().ok_or_else(unavailable)?;
            let proof = binding["proof"].as_str().filter(|_| provider == "codex").ok_or_else(unavailable)?;
            let windows = self.facts.codex_windows(run, proof).ok_or_else(unavailable)?;
            require_reset(&windows, reset, now)?;
            let evidence = json!({
                "format":"codevalanche-subscription-quota-readiness-evidence/v1",
                "provider":provider, "authRoute":auth_route, "authMode":"chatgpt",
                "observedAt":observed_at, "signedIn":true
            });
            (hash_text(proof), evidence)
        } else {
            if provider == "codex" {
                let runtime = self.facts.runtime("codex").unwrap_or(Value::Null);
                if let Some(windows) = runtime["rateLimitWindows"].as_array() {
                    require_reset(windows, reset, now)?;
                }
            }
            self.probe(provider, auth_route, &observed_at, checkpoint.get("claudeBinding"))?
        };
        if !identity.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || identity.len() != 64
        {
            return Err(fail("workspace_subscription_quota_readiness_identity_invalid"));
        }
        let evidence_sha256 = hash_text(&canonical_json(&evidence));
        Ok(json!({
            "format": "codevalanche-workspace-subscription-quota-readiness/v1",
            "provider": checkpoint["provider"],
            "modelId": checkpoint["modelId"],
            "authRoute": checkpoint["authRoute"],
            "subscriptionIdentitySha256": identity,
            "status": "ready",
            "observedAt": observed_at,
            "resetAt": reset_at,
            "evidence": evidence,
            "evidenceSha256": evidence_sha256,
        }))
    }
}
/// The provider can extend a limit before the previous deadline. A fresh
/// report of exhaustion after that deadline still blocks automatic replay.
fn require_reset(windows: &[Value], reset_ms: i64, now_ms: i64) -> AgentResult<()> {
    for window in windows {
        let Some(at) = window["observedAt"].as_f64() else { continue };
        if at > now_ms as f64 {
            return Err(fail("workspace_subscription_quota_readiness_reset_unknown"));
        }
        if !window["usedPercent"].as_f64().is_some_and(|used| used >= 100.0) {
            continue;
        }
        let extended = window["resetsAt"].as_f64().is_some_and(|end| end * 1000.0 > now_ms as f64);
        if at >= reset_ms as f64 || extended {
            return Err(fail("workspace_subscription_quota_readiness_reset_not_reached"));
        }
    }
    Ok(())
}

impl NativeQuotaOwner {
    /// `probeDefaultSubscriptionIdentity`.
    fn probe(
        &self, provider: &str, auth_route: &str, observed_at: &str, claude_binding: Option<&Value>,
    ) -> AgentResult<(String, Value)> {
        let unavailable = || fail("workspace_subscription_quota_readiness_subscription_unavailable");
        if provider == "anthropic-cli" {
            let status = if let Some(binding) = claude_binding {
                let run = binding["run"].as_str().ok_or_else(unavailable)?;
                let proof = binding["proof"].as_str().ok_or_else(unavailable)?;
                self.facts.bound_claude(run, proof)
            } else {
                let runtime = self.facts.runtime(provider).ok_or_else(unavailable)?;
                if runtime["status"] != "ready" {
                    return Err(unavailable());
                }
                self.facts.claude()
            }.ok_or_else(unavailable)?;
            let fingerprint = status
                .credential_fingerprint
                .filter(|_| status.signed_in)
                .ok_or_else(unavailable)?;
            let evidence = json!({
                "format": "codevalanche-subscription-quota-readiness-evidence/v1",
                "provider": provider,
                "authRoute": auth_route,
                "observedAt": observed_at,
                "runtimeStatus": "ready",
                "verificationState": status.verification_state,
                "credentialFingerprint": fingerprint,
            });
            let identity = json!({"provider":provider,"authRoute":auth_route,"credentialFingerprint":fingerprint});
            return Ok((hash_text(&canonical_json(&identity)), evidence));
        }
        let runtime = self.facts.runtime(provider).ok_or_else(unavailable)?;
        if runtime["status"] != "ready"
            || (provider == "codex" && runtime["authMode"] != "chatgpt")
            || runtime["authMode"] == "api_key"
        {
            return Err(unavailable());
        }
        let epoch = self
            .facts
            .authority_epoch()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "verified-runtime-session".into());
        let auth_mode = runtime.get("authMode").cloned().unwrap_or(Value::Null);
        let identity = json!({
            "provider": provider,
            "authRoute": auth_route,
            "authMode": auth_mode,
            "authorityEpoch": epoch,
            "runtimeIdentity": runtime.get("message").cloned().unwrap_or(Value::Null),
        });
        let mut evidence = json!({"format":"codevalanche-subscription-quota-readiness-evidence/v1"});
        for (key, value) in identity.as_object().into_iter().flatten() {
            evidence[key] = value.clone();
        }
        evidence["observedAt"] = json!(observed_at);
        evidence["runtimeStatus"] = runtime["status"].clone();
        evidence["capabilities"] = runtime.get("capabilities").cloned().unwrap_or(Value::Null);
        Ok((hash_text(&canonical_json(&identity)), evidence))
    }
}

/// FN-2's own facts, read in process: the runtime row of its provider
/// inventory and its Claude sign-in detection, under a fresh credential
/// snapshot of the desktop's profile.
pub struct Fn2ReadinessFacts {
    pub owner: Arc<codevalanche_ai_connections::domain::AiConnections>,
    pub context: codevalanche_ai_connections::Context,
}
impl Fn2ReadinessFacts {
    fn current(&self) -> Option<codevalanche_ai_connections::Context> {
        let mut context = self.context.clone();
        context.now_ms = i64::try_from(now_ms()).ok()?;
        let snapshot = self.owner.snapshot(&context).ok()?;
        snapshot.is_current().then_some(snapshot.context)
    }
}
impl ReadinessFacts for Fn2ReadinessFacts {
    fn codex_windows(&self, run: &str, proof: &str) -> Option<Vec<Value>> {
        use codevalanche_ai_connections as fn2;
        let context = self.current()?;
        let key = codex_usage_key(&context, run, proof)?;
        if key == "codex" {
            let runtime = self.runtime("codex")?;
            if runtime["status"] != "ready" || runtime["authMode"] != "chatgpt" {
                return None;
            }
            return Some(runtime["rateLimitWindows"].as_array().cloned().unwrap_or_default());
        }
        let usage = fn2::json_compat::to_host(&fn2::usage::read_bound_snapshot(&context));
        Some(usage[key]["rateLimitWindows"].as_array().cloned().unwrap_or_default())
    }
    fn runtime(&self, provider: &str) -> Option<Value> {
        use codevalanche_ai_connections as fn2;
        let context = self.current()?;
        let response = self.owner.handle(
            &context,
            &fn2::Request::new(
                "GET",
                "/api/codevalanche-desktop/providers/inventory",
                fn2::json_compat::from_host(&Value::Null),
            ),
        )?;
        if response.status != 200 {
            return None;
        }
        let body = fn2::json_compat::to_host(&fn2::json_compat::from_slice(&response.body).ok()?);
        body["inventory"]["providers"]
            .as_array()?
            .iter()
            .find(|row| row["providerId"] == provider)
            .map(|row| row["runtime"].clone())
            .filter(Value::is_object)
            .map(|mut runtime| {
                // The default Codex account's own usage windows, bound to the
                // current credential (another account's rows are dropped).
                if provider == "codex" {
                    let usage = fn2::json_compat::to_host(&fn2::usage::read_bound_snapshot(&context));
                    runtime["rateLimitWindows"] = usage["codex"]["rateLimitWindows"].clone();
                }
                runtime
            })
    }
    fn claude(&self) -> Option<ClaudeSignIn> {
        use codevalanche_ai_connections::accounts::{claude, profiles::Provider};
        let context = self.current()?;
        let home = Provider::Claude.home(&context)?;
        let status = claude::detect(&context, &home);
        Some(ClaudeSignIn {
            signed_in: status.signed_in(),
            credential_fingerprint: status.fingerprint.clone(),
            verification_state: status.state.into(),
        })
    }
    fn bound_claude(&self, run: &str, proof: &str) -> Option<ClaudeSignIn> {
        use codevalanche_ai_connections::{
            accounts::claude, configured::{authentication::resolve_source, guard::RunGuard}, models,
        };
        let context = self.current()?;
        if models::activation_refusal(&context, "anthropic-cli").is_some() {
            return None;
        }
        let (target, current) = claude_source(&context, run, proof)?;
        let mut scoped = context.clone();
        scoped.env.insert("CLAUDE_CONFIG_DIR".into(), current.home.to_str()?.into());
        let guard = RunGuard::capture(&scoped, "anthropic-cli", Some(target.connection_id()));
        if guard.configured_connection_id() != Some(target.connection_id()) || !guard.can_dispatch_new_prompt() {
            return None;
        }
        let status = claude::probe_for_run(&scoped, &current.home).0;
        let after = resolve_source(&context, &target)?;
        if !status.signed_in() || status.account != current.source.subject
            || after.home != current.home || after.source.detached
            || after.source.subject != current.source.subject
            || after.source.fingerprint != current.source.fingerprint
            || !guard.can_dispatch_new_prompt() || !context.secret_authority_current()
        {
            return None;
        }
        Some(ClaudeSignIn {
            signed_in: status.signed_in(),
            credential_fingerprint: status.fingerprint,
            verification_state: status.state.into(),
        })
    }
    fn authority_epoch(&self) -> Option<String> {
        self.context
            .env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH")
            .map(str::to_owned)
    }
}

use codevalanche_ai_connections::configured::authentication::{Current, Target};

// Resolve only registered sources. The stored proof names neither a path nor
// a free-standing account: it also commits to the configured connection.
fn claude_source(
    context: &codevalanche_ai_connections::Context, run: &str, proof: &str,
) -> Option<(Target, Current)> {
    use codevalanche_ai_connections::{
        accounts::profiles,
        configured::{authentication::resolve_source, identity::{self, Env}},
    };
    let env = Env::new(context.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    let profiles = identity::configured_profiles(&env, "claude-code").into_iter().map(|row| {
        Target::Managed {
            harness: "claude-code", profile_id: row.profile_id, connection_id: row.configured_connection_id,
        }
    });
    let primary = identity::read_slot(&env, "claude-primary")
        .map(|connection_id| Target::Slot { slot: "claude-primary", connection_id });
    for target in profiles.chain(primary) {
        let Some(current) = resolve_source(context, &target) else { continue };
        let Some(subject) = current.source.subject.as_deref() else { continue };
        if current.source.detached || !current.source.credential_present {
            continue;
        }
        let physical = profiles::connection_id("anthropic-cli", subject);
        let source = match &target {
            Target::Managed { profile_id, .. } => profile_id.as_str(),
            Target::Slot { .. } => "primary",
        };
        if [source, "automatic"].iter().any(|mode| {
            super::quota_flow::binding_proof(run, "anthropic-cli", target.connection_id(), mode, &physical) == proof
        }) {
            return Some((target, current));
        }
    }
    None
}

// Match the original profile against FN2's current identity. Never substitute
// the primary usage row for an absent secondary reading.
fn codex_usage_key(context: &codevalanche_ai_connections::Context, run: &str, proof: &str) -> Option<String> {
    use super::quota_flow::codex_proof;
    use codevalanche_ai_connections::{
        accounts::profiles::{self, Provider},
        configured::{authentication::{resolve_source, Target}, identity::{self, Env}},
    };
    let env = Env::new(context.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    for row in profiles::list(context, Provider::Codex) {
        if row["signedIn"] != true {
            continue;
        }
        let profile = row["profileId"].as_str()?;
        let physical = row["connectionId"].as_str()?;
        let key = format!("codex@{physical}");
        if codex_proof(run, physical, profile, physical) == proof {
            return Some(key);
        }
        let Some(connection) = identity::read_account(&env, "codex", profile) else { continue };
        if codex_proof(run, &connection, profile, physical) == proof
            || codex_proof(run, &connection, "automatic", physical) == proof
        {
            let target = Target::Managed {
                harness: "codex", connection_id: connection, profile_id: profile.into(),
            };
            let source = resolve_source(context, &target)?.source;
            return (!source.detached && source.credential_present
                && source.subject.as_deref() == row["accountRef"].as_str()).then_some(key);
        }
    }
    let connection_id = identity::read_slot(&env, "codex-primary")?;
    let target = Target::Slot { slot: "codex-primary", connection_id };
    let source = resolve_source(context, &target)?.source;
    let physical = profiles::connection_id("codex", source.subject.as_deref()?);
    let verified = ["automatic", "primary"].iter().any(|mode| {
        codex_proof(run, target.connection_id(), mode, &physical) == proof
    });
    (!source.detached && source.credential_present && verified).then(|| "codex".into())
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

/// `CODEVALANCHE_WORKSPACE_QUOTA_EFFECT_PROVIDER_LEAD_MS`.
pub const PROVIDER_LEAD_MS: u128 = 100;
pub const CHANGED_SINCE_TURN_START: &str = "workspace_changed_since_turn_start";
pub const WALK_TRUNCATED: &str = "workspace_effect_walk_truncated";

#[derive(Clone, Copy)]
pub struct WalkLimits {
    pub max_entries: usize,
    pub max_depth: usize,
    pub max_directory_children: usize,
}
/// `CODEVALANCHE_WORKSPACE_QUOTA_EFFECT_ASSESSMENT_LIMITS`.
pub const ASSESSMENT_LIMITS: WalkLimits = WalkLimits {
    max_entries: 400_000,
    max_depth: 64,
    max_directory_children: 100_000,
};

/// The start of a turn: only the clock, no filesystem call.
pub struct EffectWatermark {
    pub workspace_root: PathBuf,
    pub turn_started_at_ms: u128,
}
impl QuotaEffectMark for EffectWatermark {
    fn assess(&self) -> AgentResult<(Value, Value)> {
        Ok(assess(self, ASSESSMENT_LIMITS))
    }
}

fn unavailable(reason: &str) -> Value {
    json!({"status":"unavailable","reason":reason})
}

/// `assessCodevalancheWorkspaceQuotaEffectsSince`.
pub fn assess(mark: &EffectWatermark, limits: WalkLimits) -> (Value, Value) {
    let mut walk = Walk {
        hash: Sha256::new(),
        limits,
        changed_at_or_after_ns: (mark.turn_started_at_ms + PROVIDER_LEAD_MS) * 1_000_000,
        file_count: 0,
        total_bytes: 0,
        entries: 0,
        truncated: false,
        changed: false,
    };
    walk.hash.update(b"codevalanche-workspace-quota-effect-snapshot/v2\0");
    let root = PathBuf::from(node_path(&mark.workspace_root));
    if walk.directory(&root, "", 0).is_err() {
        let failed = unavailable("workspace_effect_snapshot_failed");
        return (failed.clone(), failed);
    }
    if walk.changed {
        let changed = unavailable(CHANGED_SINCE_TURN_START);
        return (changed.clone(), changed);
    }
    if walk.truncated {
        walk.hash.update(b"truncated\0");
    }
    let snapshot = json!({
        "status": "available",
        "sha256": format!("{:x}", walk.hash.finalize()),
        "fileCount": walk.file_count,
        "totalBytes": walk.total_bytes,
    });
    if walk.truncated {
        return (unavailable(WALK_TRUNCATED), snapshot);
    }
    (snapshot.clone(), snapshot)
}

/// `isCodevalancheWorkspaceGeneratedDirectoryName` (the Node list, which
/// also names `.creator-worktrees`).
fn generated(name: &str, parent: &str) -> bool {
    const ANY: [&str; 17] = [
        ".angular", ".cache", ".creator", ".creator-worktrees", ".codex-run", ".git", ".next",
        ".nuxt", ".parcel-cache", ".pytest_cache", ".svelte-kit", ".turbo", ".venv", ".vite",
        "__pycache__", "node_modules", "venv",
    ];
    const ROOT: [&str; 5] = ["build", "coverage", "dist", "out", "target"];
    let name = name.trim().to_lowercase();
    ANY.contains(&name.as_str()) || (parent.is_empty() && ROOT.contains(&name.as_str()))
}

fn nanos(time: std::io::Result<SystemTime>) -> u128 {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos())
}
/// `max(mtimeMs, ctimeMs)` in nanoseconds. Windows has no stable change
/// time in std: the modification time alone is read there.
fn written_ns(meta: &std::fs::Metadata) -> u128 {
    let modified = nanos(meta.modified());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let changed = u128::try_from(meta.ctime()).unwrap_or(0) * 1_000_000_000
            + u128::try_from(meta.ctime_nsec()).unwrap_or(0);
        return modified.max(changed);
    }
    #[cfg(not(unix))]
    modified
}

struct Walk {
    hash: Sha256,
    limits: WalkLimits,
    changed_at_or_after_ns: u128,
    file_count: u64,
    total_bytes: u64,
    entries: usize,
    truncated: bool,
    changed: bool,
}
impl Walk {
    fn written_since(&self, meta: &std::fs::Metadata) -> bool {
        written_ns(meta) >= self.changed_at_or_after_ns
    }
    fn flush(&mut self, files: &mut Vec<(String, PathBuf)>) -> std::io::Result<()> {
        for (relative, absolute) in files.drain(..) {
            let meta = std::fs::metadata(&absolute)?;
            if self.written_since(&meta) {
                self.changed = true;
                return Ok(());
            }
            let mtime = nanos(meta.modified()) / 1_000_000;
            self.hash
                .update(format!("file\0{relative}\0{}\0{mtime}\0", meta.len()).as_bytes());
            self.file_count += 1;
            self.total_bytes += meta.len();
        }
        Ok(())
    }
    fn directory(&mut self, absolute: &Path, relative: &str, depth: usize) -> std::io::Result<()> {
        // A create, delete or rename in this directory moves its own times.
        if self.written_since(&std::fs::metadata(absolute)?) {
            self.changed = true;
            return Ok(());
        }
        let mut entries = std::fs::read_dir(absolute)?
            .map(|entry| {
                let entry = entry?;
                Ok((entry.file_name().to_string_lossy().into_owned(), entry.file_type()?))
            })
            .collect::<std::io::Result<Vec<_>>>()?;
        entries.sort_by(|a, b| crate::http::runs::locale_compare(&a.0, &b.0));
        let total = entries.len();
        entries.truncate(self.limits.max_directory_children);
        if entries.len() < total {
            self.truncated = true;
            self.hash
                .update(format!("dir-truncated\0{relative}\0{total}\0").as_bytes());
        }
        let mut files = Vec::new();
        for (name, kind) in entries {
            if self.changed {
                return Ok(());
            }
            if name == ".creator" || name == ".git" || (kind.is_dir() && generated(&name, relative)) {
                continue;
            }
            if self.entries >= self.limits.max_entries {
                self.flush(&mut files)?;
                self.truncated = true;
                self.hash.update(format!("budget\0{relative}\0").as_bytes());
                return Ok(());
            }
            self.entries += 1;
            let child_relative = if relative.is_empty() {
                name.clone()
            } else {
                format!("{relative}/{name}")
            };
            let child = absolute.join(&name);
            if kind.is_file() {
                files.push((child_relative, child));
                continue;
            }
            // Files are hashed in listing order: whatever came before this
            // entry is folded in first.
            self.flush(&mut files)?;
            if self.changed {
                return Ok(());
            }
            if kind.is_symlink() {
                let target = std::fs::read_link(&child)?;
                self.hash.update(
                    format!("link\0{child_relative}\0{}\0", target.to_string_lossy()).as_bytes(),
                );
                continue;
            }
            if !kind.is_dir() {
                continue;
            }
            self.hash.update(format!("dir\0{child_relative}\0").as_bytes());
            if depth + 1 >= self.limits.max_depth {
                self.truncated = true;
                self.hash.update(format!("depth\0{child_relative}\0").as_bytes());
                continue;
            }
            self.directory(&child, &child_relative, depth + 1)?;
        }
        self.flush(&mut files)
    }
}

#[cfg(test)]
#[path = "quota_owner_tests.rs"]
mod tests;
