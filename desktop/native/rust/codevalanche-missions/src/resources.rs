//! The resource inventory of the Projects settings ("Resources") and the
//! target of "Restart with another model": the models the app's own models
//! feed offers, one row per model, account and tool (harness), each with
//! whether Missions can run an agent on it now. The page shape, revision,
//! cursor and error codes are Node's (`_projectsResources.ts`); the native
//! binding Node probed per row is Missions' own question here: does the
//! tool have a permission profile for the project's autonomy mode.

use crate::{MissionsError, MissionsResult};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub const DEFAULT_LIMIT: usize = 8;
pub const MAX_LIMIT: usize = 50;
/// One page's JSON size limit.
pub const MAX_BYTES: usize = 16_384;
const HARNESS_DEFAULT_MODEL: &str = "codevalanche-harness-default";

/// One runnable choice of the inventory.
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub candidate_ref: String,
    pub model_id: String,
    /// `{connectionId, driverId, modelId, harnessId, harnessConnectionId?}`.
    pub model_choice: Value,
    pub allowed: bool,
    pub efforts: Vec<String>,
    /// 1.1.73.6: the model's own default effort (one of `efforts`), the
    /// effort an agent runs at when the coordinator names none.
    pub default_effort: Option<String>,
    /// The model's `nativeFastMode` (`{parameterName, parameterValue, ...}`)
    /// when it may be offered for this tool.
    pub fast: Option<Value>,
    pub summary: Value,
}

/// What a restart with a selection runs: the coordinator's next turns and
/// every agent use it.
#[derive(Debug, Clone, PartialEq)]
pub struct Target {
    pub model_id: String,
    pub model_choice: Value,
    pub reasoning_effort: Option<String>,
    /// `{name, value}` when fast mode was chosen.
    pub native_parameter: Option<Value>,
}

impl Target {
    pub fn to_json(&self) -> Value {
        let mut out = json!({"selectedModelId": self.model_id, "modelChoice": self.model_choice});
        if let Some(effort) = &self.reasoning_effort {
            out["reasoningEffort"] = json!(effort);
        }
        if let Some(parameter) = &self.native_parameter {
            out["nativeParameter"] = parameter.clone();
        }
        out
    }
}

fn refuse(code: &'static str) -> MissionsError {
    let message = match code {
        "projects_resource_inventory_stale" => "The list of models changed. Read it again and choose again.",
        "projects_resource_unknown" => "This model is not in the current list.",
        "projects_resource_not_runnable" => "This model cannot run agents right now.",
        "projects_resource_option_unsupported" => "This model does not offer that setting.",
        "projects_resource_cursor_invalid" => "This page link is not valid any more. Read the list again.",
        "projects_resource_summary_too_large" => "A model's details are too large to list.",
        _ => "The model choice is not valid.",
    };
    MissionsError::conflict(code, message)
}

/// `canonicalCodevalancheProjectsControlJson`: keys sorted at every level.
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys.iter().map(|k| format!("{}:{}", Value::String((*k).clone()), canonical(&map[*k]))).collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        other => other.to_string(),
    }
}

/// `projectsResourceHash`: SHA-256 hex of the canonical JSON.
pub fn hash(value: &Value) -> String {
    Sha256::digest(canonical(value).as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

fn clip(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

/// `listProjectsResourceChoices` + `projectProjectsResource`, over the
/// models feed. `supported_modes(harness)` lists the autonomy modes the tool
/// has a profile for; `mode` is the project's (Controlled when unset).
pub fn inventory(scope: &Value, feed: &Value, mode: &str, supported_modes: &dyn Fn(&str) -> Vec<&'static str>) -> (String, Vec<Entry>) {
    let mut entries = vec![];
    let models = feed["models"].as_array().cloned().unwrap_or_default();
    for model in &models {
        let id = text(model, "id");
        let choice = &model["modelChoice"];
        let (connection, driver, model_name) = (text(choice, "connectionId"), text(choice, "driverId"), text(choice, "modelId"));
        let qualified = id.split_once(':').is_some_and(|(prefix, bare)| !prefix.is_empty() && bare == model_name);
        if !qualified || connection.is_empty() || driver.is_empty() || model_name.is_empty() || model["isStaticPlaceholder"] == true
            || model_name.eq_ignore_ascii_case(HARNESS_DEFAULT_MODEL) || id.len() > 512
        {
            continue;
        }
        let mut accounts = vec![connection.to_owned()];
        for peer in model["connections"].as_array().into_iter().flatten() {
            let peer = text(peer, "connectionId");
            if !peer.is_empty() && !accounts.iter().any(|a| a == peer) {
                accounts.push(peer.to_owned());
            }
        }
        let harnesses = model["harnessAvailability"].as_array().cloned().unwrap_or_default();
        for account in &accounts {
            for harness in &harnesses {
                let harness_id = text(harness, "harnessId");
                if harness_id.is_empty() {
                    continue;
                }
                let mut row_choice = json!({"connectionId": account, "driverId": driver, "modelId": model_name, "harnessId": harness_id});
                if harness_id == text(choice, "harnessId") && !text(choice, "harnessConnectionId").is_empty() {
                    row_choice["harnessConnectionId"] = choice["harnessConnectionId"].clone();
                }
                let catalog_state = model["connections"]
                    .as_array()
                    .and_then(|peers| peers.iter().find(|p| text(p, "connectionId") == account))
                    .and_then(|p| p["catalogState"].as_str())
                    .unwrap_or(if account == connection { "fresh" } else { "unread" });
                let executable = harness["executable"] == true;
                let reason = text(harness, "reason");
                let candidate_ref = format!("projects-resource:{}", hash(&json!({"scope": scope, "modelId": id, "modelChoice": row_choice})));
                entries.push(project(feed, model, row_choice, catalog_state, executable, reason, candidate_ref, mode, supported_modes(harness_id)));
            }
        }
    }
    entries.sort_by(|a, b| a.candidate_ref.cmp(&b.candidate_ref));
    entries.dedup_by(|a, b| a.candidate_ref == b.candidate_ref);
    let mut connections: Vec<Value> = feed["connections"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| json!({"connectionId": c["connectionId"], "driverId": c["driverId"]}))
        .collect();
    connections.sort_by_key(canonical);
    let revision = format!(
        "projects-inventory:{}",
        hash(&json!({
            "scope": scope,
            "catalogGeneration": feed["catalogGeneration"],
            "entries": entries.iter().map(|e| json!({"ref": e.candidate_ref, "model": e.summary["model"],
                "allowed": e.allowed, "optionKeys": e.summary["optionKeys"], "modes": e.summary["supportedAutonomyModes"]})).collect::<Vec<_>>(),
            "connections": connections,
        }))
    );
    (revision, entries)
}

#[allow(clippy::too_many_arguments)]
fn project(
    feed: &Value,
    model: &Value,
    choice: Value,
    catalog_state: &str,
    executable: bool,
    reason: &str,
    candidate_ref: String,
    mode: &str,
    modes: Vec<&'static str>,
) -> Entry {
    let (driver, connection_id, harness) = (text(&choice, "driverId").to_owned(), text(&choice, "connectionId").to_owned(), text(&choice, "harnessId").to_owned());
    let connections: Vec<&Value> = feed["connections"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| text(c, "connectionId") == connection_id && text(c, "driverId") == driver)
        .collect();
    let connection = (connections.len() == 1).then(|| connections[0]);
    let status = connection.map(|c| text(&c["status"], "kind")).unwrap_or("");
    let catalog = feed["providerCatalogs"].as_array().and_then(|list| list.iter().find(|c| text(c, "providerId") == driver));
    let catalog_state_of = catalog.map(|c| text(c, "state")).unwrap_or("");
    let served = text(feed, "servedFrom");
    let stale = catalog_state == "stale" || catalog_state_of == "stale" || served == "stale-memory" || served == "stale-snapshot";
    let loading = catalog_state == "unread" || matches!(catalog_state_of, "loading" | "error");
    let connection_ready = status == "runnable" || (connections.is_empty() && executable);
    let provider = text(model, "providerStatus");
    let options = model["modelChoice"]["options"].as_object().is_some_and(|o| !o.is_empty());
    let blocked = connections.len() > 1
        || (connection.is_some() && !matches!(status, "runnable" | "checking" | "stale"))
        || (!provider.is_empty() && !matches!(provider, "ready" | "degraded"))
        || model["localLaunch"] == "not_admitted"
        || !executable
        || reason == "model_not_in_harness_catalog"
        || options;
    let entitlement = if status == "needs-scope" || reason == "model_not_in_harness_catalog" { "denied" } else { "unknown" };
    let bound = !modes.is_empty();
    let mode_supported = modes.contains(&mode);
    // Round 2 (16 Nov 2026): a list being read again is still the list. The
    // feed is "stale-memory" 30 s after its last read while it refreshes, so
    // the Coordinator refused 4 of 7 agents ("none right now") on models the
    // owner's picker and the CLI run. Its rows say `stale`; a model really
    // gone is refused by its own CLI, as when the owner starts it.
    let allowed = bound && mode_supported && connection_ready && !blocked && !loading && entitlement != "denied";
    let dispatch_reason = if bound && !mode_supported {
        "projects_autonomy_mode_unsupported"
    } else if loading {
        "catalog_not_observed"
    } else if blocked {
        "target_not_runnable"
    } else if !connection_ready {
        "connection_readiness_unknown"
    } else if !bound {
        "native_binding_unavailable"
    } else if entitlement == "denied" {
        "entitlement_denied"
    } else {
        "implemented_experimental_worker_dispatch"
    };
    let basis = if allowed { "implemented_experimental" } else if blocked || entitlement == "denied" { "blocked" } else { "unknown" };
    let availability = if blocked || entitlement == "denied" {
        "blocked"
    } else if stale {
        "stale"
    } else if !bound || !connection_ready || loading {
        "unknown"
    } else {
        // Catalog membership never proves the account's entitlement.
        "limited"
    };
    let options_observed = harness == text(&model["modelChoice"], "harnessId");
    let efforts: Vec<String> = model["reasoningEfforts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|e| !e.is_empty() && e.len() <= 64)
        .map(str::to_owned)
        .collect();
    let fast = model["nativeFastMode"]
        .as_object()
        .filter(|f| f.get("parameterName").and_then(Value::as_str).is_some_and(|n| !n.is_empty()))
        .map(|f| Value::Object(f.clone()));
    let (efforts, fast) = if options_observed { (efforts, fast) } else { (vec![], None) };
    let default_effort = model["defaultReasoningEffort"].as_str().filter(|d| efforts.iter().any(|e| e == d)).map(str::to_owned);
    let mut option_keys = vec![];
    if !efforts.is_empty() {
        option_keys.push("reasoningEffort");
    }
    if fast.is_some() {
        option_keys.push("fastMode");
    }
    let source = &model["modelSource"]["kind"];
    let location = if source == "local" { "device" } else if source.is_string() { "cloud" } else { "unknown" };
    let billing = match source.as_str() {
        Some("local") => "local",
        Some("subscription") | Some("gemini-cli") => "subscription",
        Some("api-key") => "metered",
        _ => "unknown",
    };
    let window = feed["localEngineContextWindows"].as_array().and_then(|list| list.iter().find(|w| w["selectedModelId"] == model["id"]));
    let tokens = window.and_then(|w| w["effectiveTokens"].as_f64().or_else(|| w["maxTokens"].as_f64())).filter(|t| t.is_finite() && *t > 0.0);
    let context = match (tokens, window) {
        (Some(tokens), Some(w)) => json!({"status": if stale { "stale" } else { "known" },
            "source": w["effectiveSource"].as_str().unwrap_or("model_descriptor"), "value": tokens as u64, "unit": "tokens"}),
        _ => json!({"status": "unknown", "source": "ui_models_feed"}),
    };
    let summary = json!({
        "candidateRef": candidate_ref,
        "model": {"id": clip(text(model, "id"), 512), "label": clip(model["label"].as_str().unwrap_or(text(model, "id")), 160),
            "inferenceVendor": clip(model["inferenceVendor"].as_str().unwrap_or("unknown"), 128)},
        "execution": {"harnessId": harness, "version": "unknown", "executorRef": "unknown"},
        "connectionRef": clip(&connection_id, 256),
        "inferenceLocation": location,
        "catalogPresence": if loading { "unknown" } else { "present" },
        "entitlement": entitlement,
        "availability": availability,
        "billing": {"kind": billing},
        "context": context,
        "quota": {"status": "unknown", "source": "quota_not_observed"},
        "optionKeys": option_keys,
        "workerDispatch": {"allowed": allowed, "basis": basis, "liveQualification": "unqualified", "reason": dispatch_reason},
        "supportedAutonomyModes": modes,
        // n10 F2 (F2.6): measured facts of the harness, never a recommendation.
        "facts": harness_facts(&harness, location),
    });
    Entry { candidate_ref, model_id: text(model, "id").to_owned(), model_choice: choice, allowed, efforts, default_effort, fast, summary }
}

// ------------------------------------------------------------------ paging

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn b64url(bytes: &[u8]) -> String {
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |acc, (i, b)| acc | (u32::from(*b) << (16 - 8 * i)));
        for i in 0..=chunk.len() {
            out.push(B64[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    out
}

fn b64url_decode(text: &str) -> Option<Vec<u8>> {
    let mut out = vec![];
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in text.bytes() {
        let v = B64.iter().position(|b| *b == c)? as u32;
        acc = acc << 6 | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits & 0xff) as u8);
        }
    }
    Some(out)
}

/// `projects-page:<base64url {revision, offset}>:<hash>`.
pub fn cursor(revision: &str, offset: usize) -> String {
    let data = format!("{{\"revision\":{},\"offset\":{offset}}}", Value::String(revision.to_owned()));
    format!("projects-page:{}:{}", b64url(data.as_bytes()), hash(&json!({"revision": revision, "offset": offset})))
}

fn read_cursor(value: Option<&str>, revision: &str, count: usize) -> MissionsResult<usize> {
    let Some(value) = value.filter(|v| !v.is_empty()) else { return Ok(0) };
    let parsed = (|| {
        if value.len() > 2048 {
            return None;
        }
        let parts: Vec<&str> = value.split(':').collect();
        let [prefix, data, digest] = parts.as_slice() else { return None };
        let body: Map<String, Value> = serde_json::from_slice(&b64url_decode(data)?).ok()?;
        let offset = body.get("offset")?.as_u64()? as usize;
        let ok = *prefix == "projects-page"
            && body.len() == 2
            && body.get("revision")?.as_str()? == revision
            && offset <= count
            && *digest == hash(&json!({"revision": revision, "offset": offset}));
        ok.then_some(offset)
    })();
    parsed.ok_or_else(|| refuse("projects_resource_cursor_invalid"))
}

/// One page of the inventory: `{inventoryRevision, resources, nextCursor?}`.
pub fn discover(revision: &str, entries: &[Entry], expected: Option<&str>, cursor_in: Option<&str>, limit: Option<usize>) -> MissionsResult<Value> {
    if cursor_in.is_some_and(|c| !c.is_empty()) && expected.is_none() || limit.is_some_and(|l| !(1..=MAX_LIMIT).contains(&l)) {
        return Err(MissionsError::invalid("projects_resource_discovery_invalid", "The page request is not valid."));
    }
    if expected.is_some_and(|e| e != revision) {
        return Err(refuse("projects_resource_inventory_stale"));
    }
    let mut offset = read_cursor(cursor_in, revision, entries.len())?;
    let limit = limit.unwrap_or(DEFAULT_LIMIT);
    let mut resources: Vec<Value> = vec![];
    while offset < entries.len() && resources.len() < limit {
        let summary = entries[offset].summary.clone();
        let mut trial = json!({"inventoryRevision": revision, "resources": resources.iter().chain([&summary]).collect::<Vec<_>>()});
        if offset + 1 < entries.len() {
            trial["nextCursor"] = json!(cursor(revision, offset + 1));
        }
        if serde_json::to_vec(&trial).map(|b| b.len()).unwrap_or(usize::MAX) > MAX_BYTES {
            break;
        }
        resources.push(summary);
        offset += 1;
    }
    if resources.is_empty() && !entries.is_empty() && offset < entries.len() {
        return Err(refuse("projects_resource_summary_too_large"));
    }
    let mut page = json!({"inventoryRevision": revision, "resources": resources});
    if offset < entries.len() {
        page["nextCursor"] = json!(cursor(revision, offset));
    }
    Ok(page)
}

/// `resolveTarget`'s checks for a restart's `selection`
/// (`{resourceRef, inventoryRevision, requestedOptions?}`).
pub fn select(revision: &str, entries: &[Entry], selection: &Value) -> MissionsResult<Target> {
    let object = selection.as_object().ok_or_else(|| refuse("projects_resource_selection_invalid"))?;
    let (resource, expected) = (text(selection, "resourceRef"), text(selection, "inventoryRevision"));
    if object.keys().any(|k| !matches!(k.as_str(), "resourceRef" | "inventoryRevision" | "requestedOptions")) || resource.is_empty() || expected.is_empty() {
        return Err(refuse("projects_resource_selection_invalid"));
    }
    if expected != revision {
        return Err(refuse("projects_resource_inventory_stale"));
    }
    let entry = entries.iter().find(|e| e.candidate_ref == resource).ok_or_else(|| refuse("projects_resource_unknown"))?;
    if !entry.allowed {
        return Err(refuse("projects_resource_not_runnable"));
    }
    let requested = match selection.get("requestedOptions") {
        None | Some(Value::Null) => vec![],
        Some(Value::Array(list)) if list.len() <= 32 => list.clone(),
        _ => return Err(refuse("projects_resource_option_unsupported")),
    };
    let mut seen = std::collections::BTreeSet::new();
    let (mut effort, mut fast) = (None, false);
    for option in &requested {
        let key = option["key"].as_str().ok_or_else(|| refuse("projects_resource_option_unsupported"))?;
        let kind = text(option, "selection");
        let keys_ok = option.as_object().is_some_and(|o| {
            o.keys().all(|k| matches!(k.as_str(), "key" | "selection") || (k == "value" && kind == "explicit"))
        });
        if !seen.insert(key.to_owned()) || !keys_ok || !matches!(kind, "native_default" | "explicit") {
            return Err(refuse("projects_resource_option_unsupported"));
        }
        let value = &option["value"];
        let offered = match key {
            "reasoningEffort" if !entry.efforts.is_empty() => kind == "native_default" || value.as_str().is_some_and(|v| entry.efforts.iter().any(|e| e == v)),
            "fastMode" if entry.fast.is_some() => kind == "native_default" || value == &json!(true),
            _ => false,
        };
        if !offered {
            return Err(refuse("projects_resource_option_unsupported"));
        }
        if kind == "explicit" {
            match key {
                "reasoningEffort" => effort = value.as_str().map(str::to_owned),
                _ => fast = true,
            }
        }
    }
    let native_parameter = match (&entry.fast, fast) {
        (Some(declared), true) => {
            let allowed = declared["supportedEffortsWhenEnabled"].as_array();
            if let (Some(allowed), Some(effort)) = (allowed, &effort) {
                if !allowed.iter().any(|v| v.as_str() == Some(effort)) {
                    return Err(refuse("projects_resource_option_unsupported"));
                }
            }
            Some(json!({"name": declared["parameterName"], "value": declared["parameterValue"]}))
        }
        _ => None,
    };
    Ok(Target { model_id: entry.model_id.clone(), model_choice: entry.model_choice.clone(), reasoning_effort: effort, native_parameter })
}

#[cfg(test)]
#[path = "resources_tests.rs"]
mod tests;

/// n10 F2 (F2.6, #66, #85): what was measured about each harness, and where.
/// `unknown` where nothing was measured; the app never recommends a model.
/// - takesCorrections (a message while it works, `mode: "correction"`): the
///   runtime's actors: Claude Code and Codex deliver a steer into the running
///   turn (`actors/claude.rs`, `actors/codex.rs`); Gemini CLI refuses it
///   (`gemini_cli_follow_up_unsupported`, `actors/gemini.rs`).
/// - reportsBackgroundTasks: S3-MATRICE.md "Background tasks" (S3a step 4):
///   Claude Code 2.1.325 yes (`system/background_tasks_changed`), Codex
///   0.167.0-alpha.4.1 no; the others were not observable there.
pub(crate) fn harness_facts(harness_id: &str, location: &str) -> Value {
    let (corrections, background) = match harness_id {
        "claude-code" | "claude" => ("yes", "yes"),
        "codex" => ("yes", "no"),
        "gemini-cli" => ("no", "unknown"),
        _ => ("unknown", "unknown"),
    };
    json!({"takesCorrections": corrections, "reportsBackgroundTasks": background, "runs": location})
}
