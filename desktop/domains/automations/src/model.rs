use chrono::{DateTime, SecondsFormat, Utc};
use codevalanche_automation_delivery::{
    AuthorityIdV1, AuthorityProjectionV1, MisfirePolicyV1, RetryPolicyV1, RetryStrategyV1,
    SchedulePresetV1, ScheduleSpecV1,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{fmt, path::PathBuf};
use unicode_normalization::UnicodeNormalization;

const AUTOMATION_NAME_SCALARS: usize = 120;
const AUTOMATION_DESCRIPTION_SCALARS: usize = 500;
const AUTOMATION_STOP_CONDITION_SCALARS: usize = 2000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DomainError {
    pub status: u16,
    pub code: String,
    delivery: bool,
}
impl DomainError {
    pub fn new(status: u16, code: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            delivery: false,
        }
    }
    pub fn wire_error(&self) -> String {
        if self.delivery {
            format!(
                "codevalanche_desktop_automation_delivery_{}:{}",
                if self.status == 409 {
                    "conflict"
                } else {
                    "unavailable"
                },
                self.code
            )
        } else {
            self.code.clone()
        }
    }
}
impl fmt::Display for DomainError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.code)
    }
}
impl std::error::Error for DomainError {}
impl From<codevalanche_automation_delivery::AuthorityError> for DomainError {
    fn from(e: codevalanche_automation_delivery::AuthorityError) -> Self {
        let conflict = [
            "active_lease_exists",
            "activation_required",
            "authority_disabled",
            "authority_identity_mismatch",
            "authority_not_found",
            "fingerprint_invalid",
            "legacy_reconciliation_required",
            "lease_expired",
            "projection_fingerprint_mismatch",
            "projection_not_found",
            "projection_regressed",
            "stale_fence",
        ]
        .contains(&e.code());
        Self {
            status: if conflict { 409 } else { 503 },
            code: e.code().to_owned(),
            delivery: true,
        }
    }
}
impl From<std::io::Error> for DomainError {
    fn from(_: std::io::Error) -> Self {
        Self::new(500, "automation_storage_unavailable")
    }
}
impl From<serde_json::Error> for DomainError {
    fn from(_: serde_json::Error) -> Self {
        Self::new(500, "automation_ledger_invalid")
    }
}
pub type Result<T> = std::result::Result<T, DomainError>;

#[derive(Clone, Debug)]
pub struct Workspace {
    pub id: String,
    pub root: String,
    pub metadata_root: PathBuf,
    pub time_zone: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Cooldown {
    pub enabled: bool,
    pub after_consecutive_failures: u32,
    pub cooldown_ms: i64,
}
impl Default for Cooldown {
    fn default() -> Self {
        Self {
            enabled: false,
            after_consecutive_failures: 3,
            cooldown_ms: 1_800_000,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    #[serde(default)]
    pub native_permission: Option<Value>,
    #[serde(default = "agent")]
    pub kind: String,
    pub id: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub instructions: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_condition: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch: Option<crate::ChangeWatch>,
    pub workspace_id: String,
    pub workspace_root: String,
    pub execution_locality: String,
    pub run_mode: String,
    pub trigger: Value,
    pub model_id: String,
    #[serde(default)]
    pub connection_id: Option<String>,
    #[serde(default)]
    pub harness_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    pub enabled: bool,
    #[serde(default = "retry_default")]
    pub retry_policy: RetryPolicyV1,
    #[serde(default = "misfire_default")]
    pub misfire_policy: MisfirePolicyV1,
    #[serde(default)]
    pub cooldown: Cooldown,
    #[serde(default = "revision_default")]
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_ref: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}
fn agent() -> String {
    "agent".into()
}
fn revision_default() -> u64 {
    1
}
fn misfire_default() -> MisfirePolicyV1 {
    MisfirePolicyV1::RunOnce
}
pub fn retry_default() -> RetryPolicyV1 {
    RetryPolicyV1 {
        strategy: RetryStrategyV1::None,
        max_attempts: 1,
        base_delay_ms: 60_000,
        max_delay_ms: 900_000,
        retry_canceled: false,
    }
}
pub fn iso(ms: i64) -> Result<String> {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|t| t.to_rfc3339_opts(SecondsFormat::Millis, true))
        .ok_or_else(|| DomainError::new(400, "invalid_time"))
}
pub fn millis(s: &str) -> Result<i64> {
    DateTime::parse_from_rfc3339(s)
        .map(|t| t.timestamp_millis())
        .map_err(|_| DomainError::new(500, "automation_time_invalid"))
}
pub fn sha256(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
pub fn ordered_fingerprint(v: &Value) -> Result<String> {
    Ok(sha256(&serde_json::to_string(v)?))
}
fn opt_text(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}
fn bad() -> DomainError {
    DomainError::new(
        400,
        "missing_name_instructions_trigger_exact_binding_or_workspace_root",
    )
}
fn clamp(v: &Value, key: &str, default: i64, min: i64, max: i64) -> i64 {
    v.get(key)
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .map(|n| n.floor().clamp(min as f64, max as f64) as i64)
        .unwrap_or(default)
}
pub fn normalized_retry(v: &Value) -> RetryPolicyV1 {
    let mut p = retry_default();
    p.strategy = match v["strategy"].as_str() {
        Some("fixed") => RetryStrategyV1::Fixed,
        Some("exponential") => RetryStrategyV1::Exponential,
        _ => RetryStrategyV1::None,
    };
    p.max_attempts = clamp(v, "maxAttempts", 1, 1, 10) as u16;
    p.base_delay_ms = clamp(v, "baseDelayMs", 60_000, 1000, 3_600_000);
    p.max_delay_ms = clamp(v, "maxDelayMs", 900_000, 1000, 21_600_000).max(p.base_delay_ms);
    p.retry_canceled = v["retryCanceled"].as_bool().unwrap_or(false);
    if p.strategy == RetryStrategyV1::None {
        p.max_attempts = 1
    } else {
        p.max_attempts = p.max_attempts.max(2)
    }
    p
}
pub fn normalized_cooldown(v: &Value) -> Cooldown {
    Cooldown {
        enabled: v["enabled"].as_bool().unwrap_or(false),
        after_consecutive_failures: clamp(v, "afterConsecutiveFailures", 3, 1, 10) as u32,
        cooldown_ms: clamp(v, "cooldownMs", 1_800_000, 60_000, 86_400_000),
    }
}

pub fn normalize_permission(h: Option<&str>, v: Option<&Value>) -> Option<Value> {
    let h = h?;
    let v = v?;
    if v["contractId"].as_str() != Some(h) {
        return None;
    }
    let id = v["value"].as_str()?;
    if id.is_empty() || id.len() > 256 || id != id.trim() || id.chars().any(|c| c.is_control()) {
        return None;
    }
    let field = match h {
        "codex" => "permissions",
        "claude-code" => "permissionMode",
        "zcode" => "mode",
        "gemini-cli" => "approvalMode",
        _ => return None,
    };
    if v["native"][field].as_str() != Some(id) {
        return None;
    }
    if h == "zcode"
        && ![
            "plan",
            "build",
            "edit",
            "yolo",
            "auto",
            "codevalanche:harness-default",
        ]
        .contains(&id)
    {
        return None;
    }
    if h == "gemini-cli"
        && id != "codevalanche:harness-default"
        && (id.len() > 64
            || !id.as_bytes()[0].is_ascii_alphanumeric()
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)))
    {
        return None;
    }
    let mut native = Map::new();
    native.insert(field.into(), json!(id));
    Some(json!({"contractId":h,"value":id,"native":native}))
}
/// The form's own rule (`hasCodevalancheDesktopAutomationPermission`): Codex,
/// Claude Code and Z Code need a mode picked; every other agent of the one
/// list (Gemini, DeepSeek, Grok, ACP, OpenCode, Pi, Muse) runs under its own
/// CLI's permissions with nothing to pick. An unknown agent is never valid.
///
/// Before, this list was copied by hand and stopped at Grok, so an automation
/// on ACP, OpenCode, Pi or Muse was saved by the form and then refused here.
pub fn permission_valid(h: Option<&str>, v: Option<&Value>) -> bool {
    match h {
        Some("codex" | "claude-code" | "zcode") => normalize_permission(h, v).is_some(),
        Some(id) => codevalanche_harness_registry::find(id).is_some(),
        None => false,
    }
}

pub fn normalize_trigger(v: &Value) -> Result<Value> {
    match v["type"].as_str() {
        Some("manual") => Ok(json!({"type":"manual"})),
        Some("schedule") => {
            let preset = v["preset"].as_str().ok_or_else(bad)?;
            if !["hourly", "daily", "weekdays", "weekly"].contains(&preset) {
                return Err(DomainError::new(400, "invalid_schedule"));
            }
            let mut out = json!({"type":"schedule","preset":preset});
            if let Some(t) = v.get("time") {
                let t = t.as_str().ok_or_else(bad)?;
                let parts: Vec<_> = t.split(':').collect();
                if parts.is_empty()
                    || parts.len() > 2
                    || parts[0].is_empty()
                    || parts[0].len() > 2
                    || !parts[0].bytes().all(|b| b.is_ascii_digit())
                    || parts[0].parse::<u8>().unwrap_or(255) > 23
                    || parts.len() == 2
                        && (parts[1].len() != 2
                            || !parts[1].bytes().all(|b| b.is_ascii_digit())
                            || parts[1].parse::<u8>().unwrap_or(255) > 59)
                {
                    return Err(DomainError::new(400, "invalid_schedule_time"));
                }
                out["time"] = json!(t)
            }
            if let Some(day) = v.get("weekday") {
                if !(1..=7).contains(&day.as_u64().unwrap_or(0)) {
                    return Err(DomainError::new(400, "invalid_weekday"));
                }
                out["weekday"] = day.clone()
            };
            Ok(out)
        }
        _ => Err(DomainError::new(400, "invalid_trigger")),
    }
}

/// Edge validation intentionally accepts unknown fields, like Zod passthrough.
pub fn validate_body(v: &Value) -> Result<()> {
    let obj = v
        .as_object()
        .ok_or_else(|| DomainError::new(400, "Invalid request body"))?;
    for (key, max) in [
        ("workspaceRoot", 4096),
        ("name", 2048),
        ("description", 100_000),
        ("instructions", 2_000_000),
        ("stopCondition", AUTOMATION_STOP_CONDITION_SCALARS),
        ("modelId", 512),
        ("connectionId", 512),
        ("harnessId", 512),
        ("reasoningEffort", 64),
    ] {
        if let Some(value) = obj.get(key) {
            if value.is_null()
                && ["connectionId", "harnessId", "reasoningEffort", "stopCondition"].contains(&key)
            {
                continue;
            }
            let text = value.as_str().ok_or_else(bad)?;
            if text.chars().count() > max {
                return Err(bad());
            }
        }
    }
    for key in ["enabled"] {
        if obj.get(key).is_some_and(|v| !v.is_boolean()) {
            return Err(bad());
        }
    }
    for key in ["trigger", "nativePermission", "retryPolicy", "cooldown"] {
        if obj.get(key).is_some_and(|v| !v.is_null() && !v.is_object()) {
            return Err(bad());
        }
    }
    Ok(())
}
pub fn validate_action_body(v: &Value) -> Result<()> {
    let object = v
        .as_object()
        .ok_or_else(|| DomainError::new(400, "Invalid request body"))?;
    for (key, max) in [("workspaceRoot", 4096), ("runId", 512)] {
        if object
            .get(key)
            .is_some_and(|v| v.as_str().is_none_or(|s| s.chars().count() > max))
        {
            return Err(DomainError::new(
                400,
                "missing_workspace_root_automation_id_or_run_id",
            ));
        }
    }
    if object
        .get("useLatestDefinition")
        .is_some_and(|v| !v.is_boolean())
    {
        return Err(DomainError::new(
            400,
            "missing_workspace_root_automation_id_or_run_id",
        ));
    }
    Ok(())
}

pub fn create_definition(
    w: &Workspace,
    d: &Value,
    existing: &[Automation],
    now: i64,
) -> Result<Automation> {
    validate_body(d)?;
    validate_claude_model(d["modelId"].as_str())?;
    let name = opt_text(d, "name").ok_or_else(bad)?;
    let instructions = d["instructions"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(bad)?
        .to_owned();
    let model_id = opt_text(d, "modelId").ok_or_else(bad)?;
    let connection_id = opt_text(d, "connectionId").ok_or_else(bad)?;
    let harness_id = opt_text(d, "harnessId").ok_or_else(bad)?;
    if existing.len() >= 100 {
        return Err(DomainError::new(
            400,
            "codevalanche_desktop_automation_limit_reached:100",
        ));
    }
    if name.chars().count() > AUTOMATION_NAME_SCALARS
        || d["description"]
            .as_str()
            .unwrap_or("")
            .trim()
            .chars()
            .count()
            > AUTOMATION_DESCRIPTION_SCALARS
    {
        return Err(bad());
    }
    let permission = normalize_permission(Some(&harness_id), d.get("nativePermission"));
    let enabled = d["enabled"] != false;
    if enabled && !permission_valid(Some(&harness_id), permission.as_ref()) {
        return Err(DomainError::new(
            400,
            "automation_native_permission_required",
        ));
    }
    let base: String = name
        .nfkd()
        .filter(|c| !('\u{0300}'..='\u{036f}').contains(c))
        .flat_map(char::to_lowercase)
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let base = base
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let base = if base.is_empty() {
        "automation".to_owned()
    } else {
        base
    };
    let mut slug = base.clone();
    let mut i = 2;
    while existing.iter().any(|a| a.slug == slug) {
        slug = format!("{base}-{i}");
        i += 1
    }
    let time = iso(now)?;
    Ok(Automation {
        native_permission: permission,
        kind: "agent".into(),
        id: format!("atm_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]),
        slug,
        name,
        description: d["description"].as_str().unwrap_or("").trim().into(),
        instructions,
        stop_condition: opt_text(d, "stopCondition"),
        watch: None,
        workspace_id: w.id.clone(),
        workspace_root: w.root.clone(),
        execution_locality: "local".into(),
        run_mode: "local".into(),
        trigger: normalize_trigger(&d["trigger"])?,
        model_id,
        connection_id: Some(connection_id),
        harness_id: Some(harness_id),
        reasoning_effort: opt_text(d, "reasoningEffort"),
        enabled,
        retry_policy: normalized_retry(&d["retryPolicy"]),
        misfire_policy: if d["misfirePolicy"] == "skip" {
            MisfirePolicyV1::Skip
        } else {
            MisfirePolicyV1::RunOnce
        },
        cooldown: normalized_cooldown(&d["cooldown"]),
        revision: 1,
        memory_ref: None,
        created_at: time.clone(),
        updated_at: time,
    })
}

pub fn definition_fields(a: &Automation) -> Result<Value> {
    let mut v = Map::new();
    if let Some(p) = &a.native_permission {
        v.insert("nativePermission".into(), p.clone());
    }
    for (k, x) in [
        ("kind", json!(a.kind)),
        ("name", json!(a.name)),
        ("instructions", json!(a.instructions)),
        ("modelId", json!(a.model_id)),
    ] {
        v.insert(k.into(), x);
    }
    for (k, x) in [
        ("stopCondition", &a.stop_condition),
        ("connectionId", &a.connection_id),
        ("harnessId", &a.harness_id),
        ("reasoningEffort", &a.reasoning_effort),
    ] {
        if let Some(s) = x {
            v.insert(k.into(), json!(s));
        }
    }
    for (k, x) in [
        ("runMode", json!(a.run_mode)),
        ("trigger", a.trigger.clone()),
        ("retryPolicy", serde_json::to_value(&a.retry_policy)?),
        ("misfirePolicy", serde_json::to_value(&a.misfire_policy)?),
    ] {
        v.insert(k.into(), x);
    }
    if let Some(watch) = &a.watch {
        v.insert("watchFile".into(), json!(watch.file));
    }
    Ok(Value::Object(v))
}
pub(crate) const STOP_DECISION_PREFIX: &str = "CODEVALANCHE_AUTOMATION_DECISION ";

/// Ask the originally selected model in its already-admitted turn.
pub fn append_automation_stop_instructions(prompt: &mut String, definition: &Value) {
    let Some(condition) = definition["stopCondition"]
        .as_str()
        .filter(|_| definition["trigger"]["type"] == "schedule")
    else {
        return;
    };
    prompt.push_str("\n\nAfter completing the task, assess this stop condition using the run's results. \
        Choose stop only if the results establish the condition. Choose continue if it is unmet \
        or uncertain. Keep your normal answer, then add exactly one final line, without a code \
        fence, in this format: ");
    prompt.push_str(STOP_DECISION_PREFIX);
    prompt.push_str(r#"{"decision":"continue","reason":"Short reason based on the results"}"#);
    prompt.push_str("\nUse either continue or stop for decision. Keep the reason under 500 characters.\nStop condition:\n");
    prompt.push_str(condition);
}

pub fn capture_definition(a: &Automation) -> Result<Value> {
    let fields = definition_fields(a)?;
    let mut behavior = fields.clone();
    behavior["cooldown"] = serde_json::to_value(&a.cooldown)?;
    let digest = ordered_fingerprint(&json!([a.id, a.revision, behavior]))?;
    let mut v = json!({"automationId":a.id,"revision":a.revision,"digest":&digest[..32]});
    for (k, x) in fields.as_object().ok_or_else(bad)? {
        v[k] = x.clone()
    }
    Ok(v)
}
pub fn patch_definition(a: &Automation, p: &Value, now: i64) -> Result<Automation> {
    validate_body(p)?;
    validate_claude_model(p["modelId"].as_str())?;
    let mut b = a.clone();
    let mut raw = serde_json::to_value(&b)?;
    let original = raw.clone();
    for key in ["name", "instructions", "modelId"] {
        if p.get(key)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        {
            raw[key] = if key == "instructions" {
                p[key].clone()
            } else {
                json!(p[key].as_str().unwrap_or_default().trim())
            }
        }
    }
    if let Some(s) = p["description"].as_str() {
        raw["description"] = json!(s.trim())
    }
    let changed_binding = ["modelId", "connectionId", "harnessId"]
        .iter()
        .any(|k| p.get(*k).is_some_and(|v| v != &original[*k]));
    for key in ["connectionId", "harnessId", "reasoningEffort", "stopCondition"] {
        if p.get(key).is_some() {
            raw[key] = json!(opt_text(p, key));
        }
    }
    if p.get("trigger").is_some_and(|v| !v.is_null()) {
        raw["trigger"] = normalize_trigger(&p["trigger"])?
    }
    if let Some(v) = p.get("enabled") {
        raw["enabled"] = v.clone()
    }
    let h = raw["harnessId"].as_str();
    let permission = if p.get("nativePermission").is_some() {
        normalize_permission(h, p.get("nativePermission"))
    } else if changed_binding {
        None
    } else {
        normalize_permission(h, a.native_permission.as_ref())
    };
    raw["nativePermission"] = json!(permission);
    if p["retryPolicy"].is_object() {
        let mut m = serde_json::to_value(&a.retry_policy)?;
        for (k, v) in p["retryPolicy"].as_object().ok_or_else(bad)? {
            m[k] = v.clone()
        }
        raw["retryPolicy"] = serde_json::to_value(normalized_retry(&m))?
    }
    if p.get("misfirePolicy").is_some() {
        raw["misfirePolicy"] = json!(if p["misfirePolicy"] == "run_once" {
            "run_once"
        } else {
            "skip"
        })
    }
    if p["cooldown"].is_object() {
        let mut m = serde_json::to_value(&a.cooldown)?;
        for (k, v) in p["cooldown"].as_object().ok_or_else(bad)? {
            m[k] = v.clone()
        }
        raw["cooldown"] = serde_json::to_value(normalized_cooldown(&m))?
    }
    b = serde_json::from_value(raw)?;
    b.configure_watch(p)?;
    if b.name.chars().count() > AUTOMATION_NAME_SCALARS
        || b.description.chars().count() > AUTOMATION_DESCRIPTION_SCALARS
    {
        return Err(bad());
    }
    if b.kind != "thread_retention"
        && !crate::is_mission_routine_id(&b.id)
        && !permission_valid(b.harness_id.as_deref(), b.native_permission.as_ref())
    {
        if p["enabled"] == true {
            return Err(DomainError::new(
                400,
                "automation_native_permission_required",
            ));
        }
        b.enabled = false
    }
    // For an opted-in schedule, an explicit pause or resume fences off the
    // verdict of a turn that was admitted before the change.
    let stop_control_changed = (a.stop_condition.is_some() || a.watch.is_some()) && a.enabled != b.enabled;
    if definition_fields(a)? != definition_fields(&b)? || a.cooldown != b.cooldown || stop_control_changed {
        // A decision for earlier instructions or a different binding is stale.
        if let Some(watch) = &mut b.watch {
            if a.enabled != b.enabled || a.stop_condition != b.stop_condition || a.trigger != b.trigger {
                watch.dismiss(!b.enabled);
            } else if let Some(token) = &mut watch.pending_id {
                *token = uuid::Uuid::new_v4().to_string();
            }
        }
        b.revision = a
            .revision
            .checked_add(1)
            .ok_or_else(|| DomainError::new(409, "revision_exhausted"))?
    }
    b.updated_at = iso(now)?;
    Ok(b)
}
fn validate_claude_model(value: Option<&str>) -> Result<()> {
    if let Some(value) = value {
        if let Some((prefix, model)) = value.trim().split_once(':') {
            if ["anthropic-cli", "claude-cli", "claude"]
                .contains(&prefix.trim().to_ascii_lowercase().as_str())
                && (model.starts_with('-')
                    || value.chars().any(|c| c.is_whitespace() || c.is_control()))
            {
                return Err(DomainError::new(400, "claude_model_id_invalid"));
            }
        }
    }
    Ok(())
}

pub fn workspace_digest(root: &str) -> String {
    let mut s = root.replace('\\', "/");
    if s.starts_with("//?/") {
        s = s[4..].to_owned()
    }
    if cfg!(windows) && s.as_bytes().get(1) == Some(&b':') {
        s.replace_range(..1, &s[..1].to_ascii_lowercase())
    }
    while s.len() > 3 && s.ends_with('/') {
        s.pop();
    }
    sha256(&s)
}
pub fn projection(
    a: &Automation,
    w: &Workspace,
    definition: &Value,
    cooldown: Option<i64>,
    manual: bool,
) -> Result<AuthorityProjectionV1> {
    let digest = workspace_digest(&a.workspace_root);
    let authority_id = AuthorityIdV1::parse(&format!("adv1:{digest}:{}", a.id))?;
    let mut d = json!({"automationId":definition["automationId"],"revision":definition["revision"],"name":definition["name"],"instructions":definition["instructions"],"modelId":definition["modelId"],"connectionId":definition.get("connectionId").unwrap_or(&Value::Null),"harnessId":definition.get("harnessId").unwrap_or(&Value::Null),"reasoningEffort":definition.get("reasoningEffort").unwrap_or(&Value::Null),"runMode":definition["runMode"],"trigger":definition["trigger"],"retryPolicy":definition["retryPolicy"],"misfirePolicy":definition["misfirePolicy"]});
    if let Some(condition) = definition.get("stopCondition") {
        d["stopCondition"] = condition.clone();
    }
    if let Some(file) = definition.get("watchFile") {
        d["watchFile"] = file.clone();
    }
    let definition_fingerprint = ordered_fingerprint(&d)?;
    let schedule = schedule_spec(&a.trigger)?;
    let enabled = manual || a.enabled;
    d = json!({"authorityId":authority_id,"automationId":a.id,"workspaceRootDigest":digest,"revision":a.revision,"createdAtMs":millis(&a.created_at)?,"enabled":enabled,"timeZone":w.time_zone,"schedule":schedule,"misfirePolicy":a.misfire_policy,"retryPolicy":definition["retryPolicy"],"cooldownUntilMs":cooldown,"definitionFingerprint":definition_fingerprint});
    Ok(AuthorityProjectionV1 {
        authority_id,
        automation_id: a.id.clone(),
        workspace_root_digest: digest,
        revision: a.revision,
        fingerprint: ordered_fingerprint(&d)?,
        created_at_ms: millis(&a.created_at)?,
        enabled,
        time_zone: w.time_zone.clone(),
        schedule,
        misfire_policy: a.misfire_policy.clone(),
        retry_policy: serde_json::from_value(definition["retryPolicy"].clone())?,
        cooldown_until_ms: cooldown,
        definition_fingerprint,
    })
}
pub fn schedule_spec(t: &Value) -> Result<Option<ScheduleSpecV1>> {
    if t["type"] == "manual" {
        return Ok(None);
    }
    let t = normalize_trigger(t)?;
    let preset = t["preset"].as_str().ok_or_else(bad)?;
    let parts: Vec<_> = t["time"]
        .as_str()
        .unwrap_or(if preset == "hourly" { "0:00" } else { "9:00" })
        .split(':')
        .collect();
    let hour = if preset == "hourly" {
        0
    } else {
        parts[0].parse().unwrap_or(9)
    };
    let minute = parts.get(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    Ok(Some(ScheduleSpecV1 {
        preset: match preset {
            "hourly" => SchedulePresetV1::Hourly,
            "daily" => SchedulePresetV1::Daily,
            "weekdays" => SchedulePresetV1::Weekdays,
            _ => SchedulePresetV1::Weekly,
        },
        hour,
        minute,
        weekday: if preset == "weekly" {
            Some(t["weekday"].as_u64().unwrap_or(1) as u8)
        } else {
            None
        },
    }))
}
