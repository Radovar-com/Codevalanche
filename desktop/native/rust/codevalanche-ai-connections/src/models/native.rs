use crate::accounts::{metadata_home::PreparedMetadataHome, process, profiles::Provider};
use crate::{codex_metadata::MetadataSession, Context};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Condvar, Mutex, OnceLock},
};

#[derive(Clone)]
struct DiscoveryEntry {
    at: i64,
    answer: Result<Vec<Value>, String>,
}
#[derive(Default)]
struct DiscoveryFlight {
    answer: Mutex<Option<Result<Vec<Value>, String>>>,
    settled: Condvar,
}
#[derive(Default)]
struct DiscoveryState {
    answers: BTreeMap<String, DiscoveryEntry>,
    flights: BTreeMap<String, std::sync::Arc<DiscoveryFlight>>,
}
#[derive(Default)]
struct DiscoveryCache {
    state: Mutex<DiscoveryState>,
}
impl DiscoveryCache {
    fn resolve(
        &self,
        ctx: &Context,
        key: String,
        force: bool,
        cache_failure: bool,
        max: usize,
        produce: impl FnOnce() -> Result<Vec<Value>, String>,
    ) -> Result<Vec<Value>, String> {
        if !ctx.secret_authority_current() {
            return Err("codevalanche_desktop_secret_authority_stale".into());
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !force {
            if let Some(entry) = state
                .answers
                .get(&key)
                .filter(|entry| ctx.now_ms.saturating_sub(entry.at) < 300_000
                    && (cache_failure || codex_catalog_error(&entry.answer).is_none()))
            {
                return entry.answer.clone();
            }
        }
        let previous = state
            .answers
            .remove(&key)
            .and_then(|entry| entry.answer.ok());
        if let Some(flight) = state.flights.get(&key).cloned() {
            drop(state);
            let mut result = flight.answer.lock().unwrap_or_else(|e| e.into_inner());
            while result.is_none() {
                result = flight
                    .settled
                    .wait(result)
                    .unwrap_or_else(|e| e.into_inner());
            }
            return result.as_ref().unwrap().clone();
        }
        let flight = std::sync::Arc::new(DiscoveryFlight::default());
        state.flights.insert(key.clone(), flight.clone());
        drop(state);
        let mut answer = produce();
        if answer.is_err() && cache_failure {
            if let Some(previous) = previous {
                answer = Ok(previous);
            }
        } else if !cache_failure {
            // An error is never a cache hit. Keep the last complete rows only
            // under the very same discovery key, and retry on the next read.
            if let Some(reason @ ("codex_metadata_request_failed" | "codex_metadata_timeout" | "codex_model_catalog_unconfirmed"))
                = codex_catalog_error(&answer)
            {
                let reason = reason.to_owned();
                if let Some(mut rows) = previous.filter(|rows| !rows.is_empty() && rows[0]["unconfirmed"] != true) {
                    for row in &mut rows {
                        row["catalogReadError"] = json!(reason);
                    }
                    answer = Ok(rows);
                }
            }
        }
        if !ctx.secret_authority_current() {
            answer = Err("codevalanche_desktop_secret_authority_stale".into());
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if ctx.secret_authority_current() && (answer.is_ok() || cache_failure) {
            if state.answers.len() >= max {
                if let Some(oldest) = state
                    .answers
                    .iter()
                    .min_by_key(|(_, v)| v.at)
                    .map(|(key, _)| key.clone())
                {
                    state.answers.remove(&oldest);
                }
            }
            state.answers.insert(
                key.clone(),
                DiscoveryEntry {
                    at: ctx.now_ms,
                    answer: answer.clone(),
                },
            );
        }
        *flight.answer.lock().unwrap_or_else(|e| e.into_inner()) = Some(answer.clone());
        if state
            .flights
            .get(&key)
            .is_some_and(|current| std::sync::Arc::ptr_eq(current, &flight))
        {
            state.flights.remove(&key);
        }
        drop(state);
        flight.settled.notify_all();
        answer
    }
}
pub(super) fn codex_catalog_error(answer: &Result<Vec<Value>, String>) -> Option<&str> {
    match answer {
        Err(reason) => Some(reason),
        Ok(rows) => rows.first()?.get("catalogReadError")?.as_str(),
    }
}
fn discovery_key(
    ctx: &Context,
    provider: Provider,
    path: &std::path::Path,
) -> Result<String, String> {
    let home = provider.home(ctx).ok_or("native_account_unavailable")?;
    discovery_key_at(ctx, provider, path, &home)
}
fn discovery_key_at(
    ctx: &Context,
    provider: Provider,
    path: &std::path::Path,
    home: &std::path::Path,
) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let credential = if provider == Provider::Claude {
        crate::accounts::claude::credential_fingerprint(ctx, &home)
    } else {
        crate::accounts::claude::fingerprint(&home.join("auth.json"))
    }
    .ok_or("native_account_unavailable")?;
    let executable = process::owned_executable(ctx, provider)
        .filter(|owned| owned.path == path)
        .ok_or("native_cli_identity_mismatch")?
        .identity();
    Ok(format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(
                ctx.user_data.as_path(),
                home,
                path,
                credential,
                executable,
                ctx.env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH"),
                ctx.env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH")
            ))
            .map_err(|_| "native_account_unavailable")?
        )
    ))
}

#[cfg(test)]
pub fn codex_models(ctx: &Context) -> Result<Vec<Value>, String> {
    let force = false;
    let home = Provider::Codex.home(ctx).ok_or("source_auth_absent")?;
    let identity = crate::accounts::profiles::codex_identity(&home, ctx.now_ms).ok_or("source_auth_invalid")?;
    let result = codex_models_with_refresh(ctx, &home, identity["accountRef"].as_str().ok_or("source_auth_invalid")?, force);
    if let Some(reason) = codex_catalog_error(&result) {
        return Err(reason.to_owned());
    }
    result
}
pub(super) fn codex_models_with_refresh(
    ctx: &Context,
    source: &std::path::Path,
    account: &str,
    force: bool,
) -> Result<Vec<Value>, String> {
    static CACHE: OnceLock<DiscoveryCache> = OnceLock::new();
    let executable = process::owned_executable(ctx, Provider::Codex).ok_or("trusted_cli_unavailable")?;
    let home = PreparedMetadataHome::catalog_home(ctx, source, account)?;
    let key = discovery_key_at(ctx, Provider::Codex, &executable.path, &home)?;
    let expected = key.clone();
    let answer = CACHE
        .get_or_init(Default::default)
        // The tests of this crate share one process and push each other out of a list of 8.
        .resolve(ctx, key, force, false, if cfg!(test) { 4096 } else { 8 }, || discover_codex_models(ctx, &home, account));
    if discovery_key_at(ctx, Provider::Codex, &executable.path, &home)? != expected
        || crate::accounts::profiles::codex_identity(source, ctx.now_ms).is_none_or(|v| v["accountRef"] != account)
        || crate::accounts::profiles::codex_identity(&home, ctx.now_ms).is_none_or(|v| v["accountRef"] != account)
        || !ctx.secret_authority_current()
    {
        return Err("source_auth_changed".into());
    }
    answer
}
fn discover_codex_models(ctx: &Context, home: &std::path::Path, expected: &str) -> Result<Vec<Value>, String> {
    let owned_executable =
        process::owned_executable(ctx, Provider::Codex).ok_or("trusted_cli_unavailable")?;
    let executable = &owned_executable.path;
    let executable_proof =
        crate::accounts::claude::fingerprint(&executable).ok_or("native_cli_identity_mismatch")?;
    let prepared = PreparedMetadataHome::prepare_from_home(ctx, home)?;
    if prepared.account_ref != expected {
        return Err("source_auth_changed".into());
    }
    prepared.assert_current()?;
    if crate::accounts::claude::fingerprint(&executable).as_deref() != Some(&executable_proof) {
        return Err("native_cli_identity_mismatch".into());
    }
    let mut session =
        MetadataSession::start(&prepared.context, &executable, &prepared.home, 45_000)?;
    let account = session.request("account/read", json!({"refreshToken":false}))?;
    if !account.is_object()
        || !matches!(account.get("account"), Some(Value::Null))
            && !matches!(
                account["account"]["type"].as_str(),
                Some("chatgpt" | "apiKey")
            )
    {
        return Err("codex_metadata_protocol_invalid".into());
    }
    prepared.assert_current()?;
    let mut cursor = None;
    let mut cursors = BTreeSet::new();
    let mut models = Vec::new();
    for _ in 0..10 {
        prepared.assert_current()?;
        let mut params = json!({"includeHidden":false});
        if let Some(cursor) = cursor {
            params["cursor"] = json!(cursor);
        }
        let answer = session.request("model/list", params)?;
        let rows = answer
            .as_array()
            .or(answer["models"].as_array())
            .or(answer["data"].as_array())
            .ok_or("codex_metadata_protocol_invalid")?;
        for row in rows {
            let Some(id) = row["id"]
                .as_str()
                .or(row["model"].as_str())
                .filter(|s| !s.is_empty() && crate::trim_ecma(s) == *s)
            else {
                continue;
            };
            let label = row["displayName"]
                .as_str()
                .or(row["display_name"].as_str())
                .filter(|s| !crate::trim_ecma(s).is_empty())
                .unwrap_or(id);
            let efforts = row["supportedReasoningEfforts"]
                .as_array()
                .or(row["supported_reasoning_efforts"].as_array())
                .map(|rows| {
                    rows.iter()
                        .filter_map(|r| r.as_str().or(r["reasoningEffort"].as_str()))
                        .map(crate::trim_ecma)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let default = row["defaultReasoningEffort"]
                .as_str()
                .or(row["default_reasoning_effort"].as_str())
                .map(crate::trim_ecma)
                .filter(|s| !s.is_empty());
            let mut model = json!({"id":format!("codex:{id}"),"label":label,"providerId":"codex","isLocalOfflineCapable":false,"isStaticPlaceholder":false,"reasoningEfforts":efforts,"defaultReasoningEffort":default});
            if let Some(fast) = fast_mode(row) {
                model["nativeFastMode"] = fast;
            }
            if !models.iter().any(|v: &Value| v["id"] == model["id"]) {
                models.push(model);
            }
        }
        let next = answer
            .get("nextCursor")
            .or(answer.get("next_cursor"))
            .unwrap_or(&Value::Null);
        if next.is_null() {
            prepared.assert_current()?;
            drop(session);
            prepared.assert_current()?;
            // This home started empty. A list without a new cache can be
            // just the CLI's bundled defaults. Never cache it as a live list.
            let marker = prepared.home.join("models_cache.json");
            let catalog: Option<Value> = crate::storage::read_bytes(&marker, 8 * 1024 * 1024)
                .ok()
                .flatten()
                .and_then(|bytes| crate::json_compat::from_slice(&bytes).ok());
            let confirmed = catalog.is_some_and(|doc| {
                let slugs = doc["models"].as_array().into_iter().flatten()
                    .filter_map(|row| row["slug"].as_str())
                    .collect::<std::collections::BTreeSet<_>>();
                !models.is_empty() && models.iter().all(|row| {
                    row["id"].as_str().and_then(|id| id.strip_prefix("codex:"))
                        .is_some_and(|slug| slugs.contains(slug))
                })
            });
            if !confirmed {
                for row in &mut models {
                    row["unconfirmed"] = json!(true);
                    row["catalogReadError"] = json!("codex_model_catalog_unconfirmed");
                }
            }
            return Ok(models);
        }
        let next = next
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("codex_metadata_protocol_invalid")?
            .to_string();
        if !cursors.insert(next.clone()) {
            return Err("codex_metadata_cursor_repeated".into());
        }
        cursor = Some(next);
    }
    Err("codex_metadata_page_limit".into())
}
pub fn claude_declarations(ctx: &Context, static_rows: &[Value]) -> Result<Vec<Value>, String> {
    static CACHE: OnceLock<DiscoveryCache> = OnceLock::new();
    let executable =
        process::owned_executable(ctx, Provider::Claude).ok_or("native_cli_unavailable")?;
    let key = discovery_key(ctx, Provider::Claude, &executable.path)?;
    let expected = key.clone();
    let answer = CACHE
        .get_or_init(Default::default)
        .resolve(ctx, key, false, true, 16, || {
            discover_claude_observation(ctx)
        });
    if discovery_key(ctx, Provider::Claude, &executable.path)? != expected {
        return Err("source_auth_changed".into());
    }
    answer.and_then(|observations| {
        project_claude_declarations(
            static_rows,
            observations
                .first()
                .ok_or("native_model_declaration_unavailable")?,
        )
    })
}
fn discover_claude_observation(ctx: &Context) -> Result<Vec<Value>, String> {
    use crate::accounts::claude;
    let home = Provider::Claude
        .home(ctx)
        .ok_or("native_account_unavailable")?;
    let proof = claude::credential_fingerprint(ctx, &home).ok_or("native_account_unavailable")?;
    let executable = process::executable(ctx, Provider::Claude).ok_or("native_cli_unavailable")?;
    let args = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--input-format",
        "stream-json",
        "--strict-mcp-config",
        "--mcp-config",
        r#"{"mcpServers":{}}"#,
        "--setting-sources",
        "user",
        "--settings",
        r#"{"disableAllHooks":true}"#,
    ];
    let input = format!(
        "{}\n{}\n",
        json!({"type":"control_request","request_id":"initialize-models","request":{"subtype":"initialize","hooks":null}}),
        json!({"type":"control_request","request_id":"model-settings","request":{"subtype":"get_settings"}})
    );
    let output = process::exchange(
        ctx,
        &executable,
        Provider::Claude,
        Some(&home),
        &args,
        input.as_bytes(),
        15_000,
    )?;
    if claude::credential_fingerprint(ctx, &home).as_deref() != Some(&proof) {
        return Err("native_account_changed".into());
    }
    let mut declared = None;
    let mut settings = Value::Null;
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let Ok(message) = crate::json_compat::from_str(line) else {
            continue;
        };
        if message["type"] != "control_response" || message["response"]["subtype"] != "success" {
            continue;
        }
        match message["response"]["request_id"].as_str() {
            Some("initialize-models") => {
                declared = message["response"]["response"]["models"]
                    .as_array()
                    .cloned()
            }
            Some("model-settings") => settings = message["response"]["response"].clone(),
            _ => {}
        }
    }
    let declared = declared
        .filter(|rows| !rows.is_empty() && rows.len() <= 200)
        .ok_or("native_model_declaration_unavailable")?;
    Ok(vec![
        json!({"models":declared,"settings":{"applied":{"ultracodeAvailable":settings["applied"]["ultracodeAvailable"]}}}),
    ])
}
/// The effort levels a declared Claude row offers.
fn claude_effort_levels(row: &Value, workflows: bool) -> Vec<String> {
    let mut levels = if row["supportsEffort"] == true {
        row["supportedEffortLevels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|s| {
                *s != "ultracode"
                    && !s.is_empty()
                    && s.len() <= 32
                    && s.bytes().all(|b| {
                        b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-'
                    })
            })
            .map(str::to_string)
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    levels.dedup();
    if workflows && levels.iter().any(|s| s == "xhigh") {
        levels.push("ultracode".into());
    }
    levels
}
/// The concrete `claude-…` model a declared row runs, without a `[1m]`-style variant.
fn claude_declared_id(row: &Value) -> Option<&str> {
    [&row["resolvedModel"], &row["value"]]
        .into_iter()
        .filter_map(Value::as_str)
        .map(|id| id.split('[').next().unwrap_or(""))
        .find(|id| {
            id.len() <= 128
                && id.strip_prefix("claude-").is_some_and(|rest| !rest.is_empty())
                && id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-.".contains(&b))
        })
}
/// `claude-opus-5-6` reads "Opus 5.6"; a trailing release date is left out.
fn claude_label(id: &str) -> String {
    let mut words: Vec<String> = Vec::new();
    let mut version: Vec<&str> = Vec::new();
    for part in id.trim_start_matches("claude-").split('-').filter(|part| !part.is_empty()) {
        if !part.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
            words.push(part[..1].to_uppercase() + &part[1..]);
        } else if part.len() < 8 {
            version.push(part);
        }
    }
    if !version.is_empty() {
        words.push(version.join("."));
    }
    words.join(" ")
}
/// What the installed Claude Code declares decides the list: the shipped rows it
/// names are live, the ones it does not name stay as shipped, and a model this
/// build has never heard of gets a row of its own.
fn project_claude_declarations(
    static_rows: &[Value],
    observation: &Value,
) -> Result<Vec<Value>, String> {
    let declared = observation["models"]
        .as_array()
        .ok_or("native_model_declaration_unavailable")?;
    let workflows = observation["settings"]["applied"]["ultracodeAvailable"] == true;
    let mut models: Vec<Value> = static_rows
        .iter()
        .filter(|m| m["providerId"] == "anthropic-cli")
        .cloned()
        .collect();
    for model in &mut models {
        model["descriptorSource"] = json!("static-snapshot");
    }
    for row in declared {
        let Some(bare) = claude_declared_id(row) else {
            continue;
        };
        let id = format!("claude:{bare}");
        let levels = json!(claude_effort_levels(row, workflows));
        if let Some(model) = models.iter_mut().find(|m| m["id"] == *id) {
            // The first row that names a model speaks for it.
            if model["descriptorSource"] != "live-discovery" {
                model["reasoningEfforts"] = levels;
                model["defaultReasoningEffort"] = Value::Null;
                model["descriptorSource"] = json!("live-discovery");
            }
            continue;
        }
        models.push(json!({"id":id,"label":claude_label(bare),"providerId":"anthropic-cli","requiresApiKey":false,"isLocalOfflineCapable":false,"isStaticPlaceholder":false,"reasoningEfforts":levels,"defaultReasoningEffort":null,"descriptorSource":"live-discovery"}));
    }
    let mut aliases = Vec::new();
    for row in declared {
        let Some(alias) = row["value"]
            .as_str()
            .map(crate::trim_ecma)
            .filter(|s| *s != "default")
        else {
            continue;
        };
        let base = alias.split('[').next().unwrap_or("");
        if !["best", "opus", "sonnet", "haiku", "fable", "opusplan"].contains(&base) {
            continue;
        }
        if alias.len() > 128
            || !alias
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"[]-".contains(&b))
        {
            continue;
        }
        let existing = claude_declared_id(row)
            .map(|id| format!("claude:{id}"))
            .and_then(|id| models.iter().find(|m| m["id"] == *id));
        let family = format!("claude:claude-{base}-");
        let template = existing
            .or_else(|| models.iter().find(|m| m["id"].as_str().is_some_and(|id| id.starts_with(&family))))
            .or(models.first());
        let Some(mut model) = template.cloned() else {
            continue;
        };
        model["id"] = json!(format!("claude:{alias}"));
        model["label"] = row["displayName"]
            .as_str()
            .map(|s| json!(s.chars().take(200).collect::<String>()))
            .unwrap_or_else(|| json!(alias));
        model["reasoningEfforts"] = json!(claude_effort_levels(row, workflows));
        model["defaultReasoningEffort"] = Value::Null;
        model["storedOnly"] = json!(existing.is_some());
        model["descriptorSource"] = json!("static-snapshot");
        aliases.push(model);
    }
    // A conversation nobody chose a model for opens on the first row that runs,
    // so that row is the one Claude Code itself starts on for this account.
    let start = declared
        .iter()
        .find(|row| row["value"] == "default")
        .and_then(claude_declared_id)
        .or_else(|| declared.iter().find_map(claude_declared_id))
        .map(|id| format!("claude:{id}"));
    if let Some(at) = models.iter().position(|m| m["id"].as_str() == start.as_deref()) {
        models[..=at].rotate_right(1);
    }
    models.extend(aliases);
    Ok(models)
}
pub(super) fn fast_mode(row: &Value) -> Option<Value> {
    let raw = row
        .get("nativeFastMode")
        .filter(|v| !v.is_null())
        .or(row.get("native_fast_mode"));
    if let Some(raw) = raw {
        let parsed = (|| {
            let name = raw["parameterName"]
                .as_str()
                .or(raw["parameter_name"].as_str())?;
            let value = raw["parameterValue"]
                .as_str()
                .or(raw["parameter_value"].as_str())?;
            if crate::trim_ecma(name).is_empty()
                || name.encode_utf16().count() > 128
                || crate::trim_ecma(value).is_empty()
                || value.encode_utf16().count() > 256
            {
                return None;
            }
            let mut fast = json!({"parameterName":name,"parameterValue":value});
            if let Some(efforts) = raw["supportedEffortsWhenEnabled"]
                .as_array()
                .or(raw["supported_efforts_when_enabled"].as_array())
            {
                fast["supportedEffortsWhenEnabled"] = json!(efforts
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|s| !crate::trim_ecma(s).is_empty() && crate::trim_ecma(s) == *s)
                    .collect::<Vec<_>>());
            }
            if let Some(default) = raw["defaultEffortWhenEnabled"]
                .as_str()
                .or(raw["default_effort_when_enabled"].as_str())
                .filter(|s| !crate::trim_ecma(s).is_empty() && crate::trim_ecma(s) == *s)
            {
                fast["defaultEffortWhenEnabled"] = json!(default);
            }
            if let Some(description) = raw["description"]
                .as_str()
                .filter(|s| !crate::trim_ecma(s).is_empty() && s.encode_utf16().count() <= 2048)
            {
                fast["description"] = json!(description);
            }
            Some(fast)
        })();
        if parsed.is_some() {
            return parsed;
        }
    }
    speed_tiers(row)
}
/// Every speed Codex's own picker offers for the row: its `serviceTiers`, as
/// declared (`additionalSpeedTiers` is deprecated by the app-server and unread
/// by Codex). "Fast" stays the primary value, for `/fast` and task runs.
fn speed_tiers(row: &Value) -> Option<Value> {
    let mut tiers: Vec<Value> = vec![];
    for tier in row["serviceTiers"].as_array().or(row["service_tiers"].as_array())? {
        let (Some(id), Some(name)) = (tier["id"].as_str(), tier["name"].as_str()) else {
            continue;
        };
        if id.is_empty()
            || crate::trim_ecma(id) != id
            || id.encode_utf16().count() > 256
            || id == "default"
            || crate::trim_ecma(name).is_empty()
            || name.encode_utf16().count() > 128
            || tiers.iter().any(|known| known["value"] == id)
        {
            continue;
        }
        let mut option = json!({"value":id,"name":crate::trim_ecma(name)});
        if let Some(description) = tier["description"]
            .as_str()
            .filter(|s| !crate::trim_ecma(s).is_empty() && s.encode_utf16().count() <= 2048)
        {
            option["description"] = json!(description);
        }
        tiers.push(option);
    }
    let primary = tiers
        .iter()
        .find(|tier| tier["name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case("fast")))
        .or(tiers.first())?;
    let mut fast = json!({"parameterName":"serviceTierForTurn","parameterValue":primary["value"]});
    if let Some(description) = primary.get("description") {
        fast["description"] = description.clone();
    }
    fast["tiers"] = json!(tiers);
    Some(fast)
}
#[cfg(test)]
#[path = "claude_declared_tests.rs"]
mod claude_declared_tests;
#[cfg(test)]
mod speed_tier_tests {
    use super::*;

    /// The rows Codex 0.177.3 declared on a ChatGPT account, 20 Dec 2026.
    #[test]
    fn every_speed_codex_declares_reaches_the_model_row() {
        let sol = json!({"additionalSpeedTiers":["fast","ultrafast"],"serviceTiers":[
            {"id":"priority","name":"Fast","description":"2x speed, increased usage"},
            {"id":"ultrafast","name":"Ultrafast","description":"The fastest available responses for latency-sensitive work."}]});
        assert_eq!(fast_mode(&sol).unwrap(), json!({
            "parameterName":"serviceTierForTurn","parameterValue":"priority","description":"2x speed, increased usage",
            "tiers":[
                {"value":"priority","name":"Fast","description":"2x speed, increased usage"},
                {"value":"ultrafast","name":"Ultrafast","description":"The fastest available responses for latency-sensitive work."}]}));
        // Codex reads only `serviceTiers`: the deprecated list may be gone, and a new speed needs no change here.
        let next = json!({"serviceTiers":[{"id":"warp","name":"Warp"},{"id":"priority","name":"Fast"}]});
        let next = fast_mode(&next).unwrap();
        assert_eq!(next["parameterValue"], "priority");
        assert_eq!(next["tiers"], json!([{"value":"warp","name":"Warp"},{"value":"priority","name":"Fast"}]));
    }

    #[test]
    fn a_model_without_a_faster_speed_declares_none() {
        for row in [
            json!({}),
            json!({"serviceTiers":[]}),
            json!({"serviceTiers":[{"id":"","name":"Fast"},{"id":" x ","name":"Fast"},{"id":"a","name":" "},{"id":"default","name":"Standard"}]}),
        ] {
            assert_eq!(fast_mode(&row), None, "{row}");
        }
    }
}
