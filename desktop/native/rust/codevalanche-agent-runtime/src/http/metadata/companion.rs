//! The phone relay budget retains complete messages, while preserving all
//! workspace and conversation bootstrap metadata.
use serde_json::{json, Value};
use std::cmp::Ordering;

/// `Date.parse` of a canonical ISO timestamp; None is JavaScript's NaN.
fn js_time(value: &Value) -> Option<i64> {
    value
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|t| t.timestamp_millis())
}
/// A stable merge sort that, unlike `slice::sort_by`, never panics when the
/// incumbent comparator is not a total order (NaN timestamps). For a
/// consistent comparator it equals ECMAScript's stable `Array#sort`; for an
/// inconsistent one ECMAScript leaves the order implementation-defined.
fn stable_sort<T>(rows: Vec<T>, cmp: &dyn Fn(&T, &T) -> Ordering) -> Vec<T> {
    if rows.len() <= 1 {
        return rows;
    }
    let mut left = rows;
    let right = left.split_off(left.len() / 2);
    let (left, right) = (stable_sort(left, cmp), stable_sort(right, cmp));
    let mut out = Vec::with_capacity(left.len() + right.len());
    let (mut left, mut right) = (left.into_iter().peekable(), right.into_iter().peekable());
    while let (Some(a), Some(b)) = (left.peek(), right.peek()) {
        if cmp(b, a) == Ordering::Less {
            out.extend(right.next());
        } else {
            out.extend(left.next());
        }
    }
    out.extend(left);
    out.extend(right);
    out
}

pub fn bound_history(
    mut catalog: Value,
    protocol: &Value,
    max: usize,
    relay_max: usize,
) -> Result<Value, &'static str> {
    if max == 0 || max > relay_max {
        return Err("companion_catalog_budget_invalid");
    }
    // Messages the caller already left out (past the workspace cap).
    let left_out = catalog["messageHistory"]["omittedMessageCount"].as_u64().unwrap_or(0) as usize;
    let conversations = catalog
        .get_mut("conversations")
        .and_then(Value::as_array_mut)
        .ok_or("companion_catalog_invalid")?;
    let mut candidates = Vec::new();
    for (ci, conversation) in conversations.iter_mut().enumerate() {
        let messages = conversation
            .get_mut("messages")
            .and_then(Value::as_array_mut)
            .ok_or("companion_catalog_invalid")?;
        for (si, message) in std::mem::take(messages).into_iter().enumerate() {
            let time = js_time(&message["createdAt"]);
            candidates.push((ci, si, time, message));
        }
    }
    let count = candidates.len() + left_out;
    catalog["messageHistory"] = json!({"maxResponseBytes":max,"maxMessagesPerWorkspace":1000,"truncated":false,"omittedMessageCount":count});
    let mut measured = catalog.clone();
    measured["companionProtocol"] = protocol.clone();
    let mut bytes = codevalanche_projects::fs::json_stringify(&measured, false).len();
    if bytes > max {
        return Err("companion_catalog_metadata_too_large");
    }
    // `Date.parse(b) - Date.parse(a) || b.sourceIndex - a.sourceIndex`: a
    // zero or NaN difference falls through to the source index, descending.
    let candidates = stable_sort(candidates, &|a, b| match (a.2, b.2) {
        (Some(at), Some(bt)) if at != bt => bt.cmp(&at),
        _ => b.1.cmp(&a.1),
    });
    let mut retained = 0;
    for (ci, _, _, message) in candidates {
        let messages = catalog["conversations"][ci]["messages"]
            .as_array_mut()
            .ok_or("companion_catalog_invalid")?;
        let cost = codevalanche_projects::fs::json_stringify(&message, false).len()
            + usize::from(!messages.is_empty());
        if bytes.saturating_add(cost) > max {
            break;
        }
        messages.push(message);
        bytes += cost;
        retained += 1;
    }
    for conversation in catalog["conversations"]
        .as_array_mut()
        .ok_or("companion_catalog_invalid")?
    {
        conversation["messages"]
            .as_array_mut()
            .ok_or("companion_catalog_invalid")?
            .reverse();
    }
    catalog["messageHistory"]["truncated"] = json!(retained < count);
    catalog["messageHistory"]["omittedMessageCount"] = json!(count - retained);
    Ok(catalog)
}

/// Public phone projection of a canonical message; attachment paths and other
/// internal fields never leave the process.
pub fn project_message(message: &Value) -> Result<Value, &'static str> {
    let source = message.as_object().ok_or("companion_message_invalid")?;
    let mut out = serde_json::Map::new();
    for key in ["id", "role", "body", "createdAt", "modelId"] {
        if let Some(value) = source.get(key) {
            out.insert(key.into(), value.clone());
        }
    }
    if source.get("role").and_then(Value::as_str) == Some("assistant")
        && source.get("runStatus").and_then(Value::as_str) == Some("failed")
    {
        out.insert("outcome".into(), json!("failed"));
    }
    for key in ["statusLabel", "promptOrigin"] {
        if let Some(value) = source
            .get(key)
            .filter(|v| !v.is_null() && *v != &json!("") && *v != &json!(false))
        {
            out.insert(key.into(), value.clone());
        }
    }
    if let Some(rows) = source
        .get("attachments")
        .and_then(Value::as_array)
        .filter(|rows| !rows.is_empty())
    {
        let mut attachments = Vec::with_capacity(rows.len());
        for row in rows {
            let object = row.as_object().ok_or("companion_message_invalid")?;
            let mut clean = serde_json::Map::new();
            for key in ["id", "fileName", "mimeType", "sizeBytes", "kind"] {
                if let Some(value) = object.get(key) {
                    clean.insert(key.into(), value.clone());
                }
            }
            clean.insert(
                "origin".into(),
                object
                    .get("origin")
                    .filter(|v| !v.is_null())
                    .cloned()
                    .unwrap_or(json!("user")),
            );
            attachments.push(Value::Object(clean));
        }
        out.insert("attachments".into(), Value::Array(attachments));
    }
    Ok(Value::Object(out))
}

/// FN4 supplies raw read-only conversation facts, not a finished catalog.
/// An unavailable populated ledger must be an error, never an empty list.
pub trait CompanionFacts: Send + Sync {
    fn enabled(&self, ctx: &crate::AgentContext) -> crate::AgentResult<bool>;
    /// Explicit browser access is independent of the phone listener.
    fn browser_enabled(&self, _ctx: &crate::AgentContext) -> bool { false }
    fn browser_root(&self, _ctx: &crate::AgentContext, _root: &str) -> bool { false }
    fn conversations(
        &self,
        ctx: &crate::AgentContext,
        workspace_id: &str,
    ) -> crate::AgentResult<Vec<Value>>;
    fn message_version(
        &self,
        ctx: &crate::AgentContext,
        workspace_id: &str,
    ) -> crate::AgentResult<String>;
    fn messages_versioned(
        &self,
        ctx: &crate::AgentContext,
        workspace_id: &str,
    ) -> crate::AgentResult<(String, Vec<Value>)>;
}
struct CachedMessages {
    version: String,
    by_conversation: std::collections::HashMap<String, Vec<Value>>,
    /// Messages past the workspace cap, per conversation.
    left_out: std::collections::HashMap<String, usize>,
}
/// Which catalog a caller reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CatalogView {
    Full,
    /// Workspaces only (id, name, slug, rootDir, updatedAt, repoKey).
    Placement,
}
impl CatalogView {
    /// Only the exact `view=placement` narrows it; anything else is the full
    /// catalog, as before.
    pub fn of_query(query: &std::collections::BTreeMap<String, String>) -> Self {
        if query.get("view").map(String::as_str) == Some("placement") {
            Self::Placement
        } else {
            Self::Full
        }
    }
}

pub struct CompanionService {
    facts: std::sync::Arc<dyn CompanionFacts>,
    cache: std::sync::Mutex<std::collections::HashMap<(String, String), CachedMessages>>,
}
impl CompanionService {
    pub fn new(facts: std::sync::Arc<dyn CompanionFacts>) -> Self {
        Self {
            facts,
            cache: std::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }
    pub fn handle(
        &self,
        ctx: &crate::AgentContext,
        lease: &dyn crate::http::RequestLease,
    ) -> super::service::MetadataResponse {
        self.answer(ctx, lease, false, CatalogView::Full)
    }
    /// `?view=placement` (several PCs): the workspaces with their `repoKey`
    /// and nothing else, so another PC can choose where a run goes without
    /// reading any conversation or message.
    pub fn handle_view(
        &self,
        ctx: &crate::AgentContext,
        lease: &dyn crate::http::RequestLease,
        view: CatalogView,
    ) -> super::service::MetadataResponse {
        self.answer(ctx, lease, false, view)
    }
    pub fn handle_browser(
        &self,
        ctx: &crate::AgentContext,
        lease: &dyn crate::http::RequestLease,
    ) -> super::service::MetadataResponse {
        self.answer(ctx, lease, true, CatalogView::Full)
    }
    fn answer(
        &self,
        ctx: &crate::AgentContext,
        lease: &dyn crate::http::RequestLease,
        browser: bool,
        view: CatalogView,
    ) -> super::service::MetadataResponse {
        use super::service::MetadataResponse;
        // The incumbent reads the flag before its session wrapper, and
        // `isCodevalanchePhoneCompanionEnabled` turns an unreadable flag
        // into off (`createCodevalancheFeatureDisabledBody()`).
        let enabled = if browser { self.facts.browser_enabled(ctx) } else { matches!(self.facts.enabled(ctx), Ok(true)) };
        if !enabled {
            let feature = if browser { "webRemote" } else { "phoneCompanion" };
            return MetadataResponse::json(
                403,
                json!({"ok":false,"error":"feature_disabled","feature":feature}),
            );
        }
        if lease.assert_current().is_err() {
            return MetadataResponse::json(
                403,
                json!({"ok":false,"error":"codevalanche_agent_run_caller_required"}),
            );
        }
        match self.catalog(ctx, lease, browser, view) {
            Ok(value) => MetadataResponse::json(200, value),
            Err(e) => MetadataResponse::json(
                if e == "companion_catalog_metadata_too_large" {
                    413
                } else {
                    500
                },
                json!({"ok":false,"error":e}),
            ),
        }
    }
    fn catalog(
        &self,
        ctx: &crate::AgentContext,
        lease: &dyn crate::http::RequestLease,
        browser: bool,
        view: CatalogView,
    ) -> Result<Value, String> {
        let mut workspaces =
            codevalanche_projects::registry::list(&ctx.projects).map_err(|e| e.message)?;
        workspaces.retain(|w| w["rootDir"].as_str().is_some_and(|v| !v.trim().is_empty() && (!browser || self.facts.browser_root(ctx, v))));
        workspaces.sort_by(|a, b| {
            b["updatedAt"]
                .as_str()
                .unwrap_or("")
                .cmp(a["updatedAt"].as_str().unwrap_or(""))
        });
        let live: std::collections::HashSet<_> = workspaces
            .iter()
            .filter_map(|w| w["id"].as_str())
            .map(|id| (ctx.projects.tenant_id.clone(), id.to_string()))
            .collect();
        let mut cache = self
            .cache
            .lock()
            .map_err(|_| "companion_cache_unavailable".to_owned())?;
        cache.retain(|key, _| live.contains(key));
        let mut projected_workspaces = Vec::new();
        let mut conversations = Vec::new();
        let mut left_out = 0;
        for workspace in workspaces {
            let id = workspace["id"]
                .as_str()
                .ok_or("companion_workspace_invalid")?;
            let mut projected = serde_json::Map::new();
            for key in ["id", "name", "slug", "rootDir", "updatedAt"] {
                if let Some(value) = workspace.get(key) {
                    projected.insert(key.into(), value.clone());
                }
            }
            // Several PCs: an additive, private name
            // for "the same project" on another PC; absent without an origin.
            if let Some(key) = workspace["rootDir"]
                .as_str()
                .and_then(|root| codevalanche_repo_key::repo_key(std::path::Path::new(root)))
            {
                projected.insert("repoKey".into(), json!(key));
            }
            projected_workspaces.push(Value::Object(projected));
            if view == CatalogView::Placement {
                continue;
            }
            let rows = self.facts.conversations(ctx, id).map_err(|e| e.message)?;
            let version = self.facts.message_version(ctx, id).map_err(|e| e.message)?;
            let key = (ctx.projects.tenant_id.clone(), id.to_owned());
            if cache.get(&key).is_none_or(|entry| entry.version != version) {
                let (read_version, mut messages) = self
                    .facts
                    .messages_versioned(ctx, id)
                    .map_err(|e| e.message)?;
                let mut past_cap = std::collections::HashMap::<String, usize>::new();
                if messages.len() > 1000 {
                    messages.sort_by(|a, b| {
                        b["createdAt"]
                            .as_str()
                            .unwrap_or("")
                            .cmp(a["createdAt"].as_str().unwrap_or(""))
                    });
                    for message in messages.drain(1000..) {
                        if let Some(conversation) = message["conversationId"].as_str() {
                            *past_cap.entry(conversation.to_owned()).or_default() += 1;
                        }
                    }
                }
                let mut by = std::collections::HashMap::<String, Vec<Value>>::new();
                for message in messages {
                    let conversation = message["conversationId"]
                        .as_str()
                        .ok_or("companion_message_invalid")?
                        .to_owned();
                    by.entry(conversation)
                        .or_default()
                        .push(project_message(&message).map_err(str::to_string)?);
                }
                // `Date.parse(left) - Date.parse(right)`: NaN compares as equal.
                for messages in by.values_mut() {
                    *messages = stable_sort(std::mem::take(messages), &|a, b| {
                        match (js_time(&a["createdAt"]), js_time(&b["createdAt"])) {
                            (Some(a), Some(b)) => a.cmp(&b),
                            _ => Ordering::Equal,
                        }
                    });
                }
                cache.insert(
                    key.clone(),
                    CachedMessages {
                        version: read_version,
                        by_conversation: by,
                        left_out: past_cap,
                    },
                );
            }
            let cached = &cache[&key];
            let messages = &cached.by_conversation;
            for row in rows {
                let cid = row["id"].as_str().ok_or("companion_conversation_invalid")?;
                left_out += cached.left_out.get(cid).copied().unwrap_or(0);
                let mut projected = serde_json::Map::new();
                projected.insert("id".into(), json!(cid));
                projected.insert("workspaceId".into(), json!(id));
                for field in [
                    "title",
                    "updatedAt",
                    "lastRunId",
                    "modelId",
                    "pinned",
                    "reasoningEffort",
                    "permissionMode",
                    "readAt",
                ] {
                    if let Some(value) = row.get(field) {
                        projected.insert(field.into(), value.clone());
                    }
                }
                projected.insert(
                    "messages".into(),
                    json!(messages.get(cid).cloned().unwrap_or_default()),
                );
                conversations.push(Value::Object(projected));
            }
        }
        lease.assert_current().map_err(|e| e.message)?;
        if view == CatalogView::Placement {
            return Ok(json!({"ok":true,"view":"placement","workspaces":projected_workspaces}));
        }
        let protocol: Value = serde_json::from_str(include_str!(
            "../../../../../../bridge/companionProtocol.contract.json"
        ))
        .map_err(|_| "companion_protocol_invalid")?;
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Catalog {
            ok: bool,
            workspaces: Vec<Value>,
            conversations: Vec<Value>,
            defaults: Defaults,
            message_history: History,
        }
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Defaults {
            workspace_root: Option<String>,
            model_id: Option<String>,
        }
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct History {
            omitted_message_count: usize,
        }
        let catalog = Catalog {
            ok: true,
            workspaces: projected_workspaces,
            conversations,
            defaults: Defaults { workspace_root: None, model_id: None },
            message_history: History { omitted_message_count: left_out },
        };
        bound_history(json!(catalog), &protocol, 16 * 1024 * 1024, 16 * 1024 * 1024)
            .map_err(str::to_string)
    }
}

/// The build's public default of the phone companion, compiled from the one
/// file the incumbent and the desktop shell read
/// (`lib/desktop/codevalancheFeatureFlagDefaults.json`).
pub fn phone_companion_default() -> bool {
    serde_json::from_str::<Value>(include_str!(
        "../../../../../../../lib/desktop/codevalancheFeatureFlagDefaults.json"
    ))
    .is_ok_and(|defaults| defaults["phoneCompanion"] == true)
}
/// `parseCodevalancheFeatureFlagOverride` of `CODEVALANCHE_FEATURE_PHONE_COMPANION`.
pub fn parse_flag_override(value: Option<&str>) -> Option<bool> {
    match crate::projection::js_trim(value?).to_lowercase().as_str() {
        "1" | "on" | "true" => Some(true),
        "0" | "off" | "false" => Some(false),
        _ => None,
    }
}
/// The owner's local choice in `<user data>/feature-flags.json`; None when
/// the file is missing, damaged or of another schema (the default decides).
pub fn read_local_phone_choice(user_data_dir: Option<&std::path::Path>) -> Option<bool> {
    let dir = user_data_dir.filter(|dir| dir.is_absolute())?;
    let text = std::fs::read(dir.join("feature-flags.json")).ok()?;
    let text = String::from_utf8_lossy(&text);
    let document: Value =
        serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).ok()?;
    if document["schema"] != "codevalanche.feature-flags@1" {
        return None;
    }
    document["flags"]["phoneCompanion"].as_bool()
}
/// `resolveCodevalancheFeatureFlag(...).enabled`: a verified remote kill
/// switch wins, then the environment override; a local choice can only
/// switch off a feature whose public default is on.
pub fn resolve_phone_companion(
    local_choice: Option<bool>,
    environment_override: Option<bool>,
    remotely_disabled: bool,
    default_enabled: bool,
) -> bool {
    if remotely_disabled {
        return false;
    }
    if let Some(value) = environment_override {
        return value;
    }
    if local_choice == Some(false) && default_enabled {
        return false;
    }
    default_enabled
}
/// `isCodevalanchePhoneCompanionEnabled` from the facts this crate can read.
/// `remotely_disabled` is the signed remote kill-switch feed's verdict, owned
/// by the desktop shell (a port); an unreadable feed is not a kill for this
/// feature in the incumbent.
pub fn phone_companion_enabled(
    user_data_dir: Option<&std::path::Path>,
    environment_override: Option<&str>,
    remotely_disabled: bool,
) -> bool {
    resolve_phone_companion(
        read_local_phone_choice(user_data_dir),
        parse_flag_override(environment_override),
        remotely_disabled,
        phone_companion_default(),
    )
}
