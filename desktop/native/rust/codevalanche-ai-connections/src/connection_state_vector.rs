//! `codevalancheConnectionStateVector.ts`: the descriptive per-connection state
//! vector. Pure projection of a configured row and (optionally) the runtime
//! authority's public metadata: missing facts stay unobserved, and nothing here
//! mints a probe, a role or an execution grant.
use crate::connections_runtime::{activation, credential_ref, datetime, instance_id, opaque, public_dto, provider, revision, strict};
use host_json::{json, Map, Value};

const FRESHNESS: [&str; 3] = ["current", "stale", "unknown"];
const REASONS: [&str; 26] = [
    "configuration_draft", "configuration_saved", "configuration_unsupported", "configuration_pending", "configuration_unreadable", "credential_saved", "credential_missing",
    "credential_metadata_unknown", "authentication_not_verified", "runtime_not_observed", "runtime_metadata_invalid", "runtime_binding_mismatch",
    "runtime_cold", "runtime_connection_missing", "runtime_loaded", "runtime_credential_missing", "runtime_fenced", "observation_stale",
    "observation_unknown", "installation_not_observed", "catalog_not_observed", "probe_not_performed", "configured_policy_allowed",
    "configured_disabled", "role_not_qualified", "owner_observation",
];

fn axis(state: &str, freshness: &str, reason: &str) -> Value {
    json!({"state": state, "freshness": freshness, "reason": reason})
}
fn axis_valid(value: &Value, states: &[&str]) -> bool {
    strict(value, &["state", "freshness", "reason"], &[]).is_some_and(|o| {
        o["state"].as_str().is_some_and(|s| states.contains(&s)) && o["freshness"].as_str().is_some_and(|s| FRESHNESS.contains(&s)) && o["reason"].as_str().is_some_and(|s| REASONS.contains(&s))
    })
}
/// `CodevalancheConnectionStateVectorSchema`.
fn vector_valid(value: &Value) -> bool {
    let keys = [
        "connectionId", "providerId", "configRevision", "activationId", "credentialRef", "runtimeRevision", "mutationState", "revision", "observedAt", "freshness", "configuration",
        "install", "auth", "catalog", "probe", "policy", "role", "credential",
    ];
    let Some(o) = strict(value, &keys, &[]) else { return false };
    let nullable_revision = |v: &Value| v.is_null() || revision(v).is_some();
    let credential_ok = strict(&o["credential"], &["saved", "loaded"], &[])
        .is_some_and(|c| axis_valid(&c["saved"], &["saved", "missing", "unknown"]) && axis_valid(&c["loaded"], &["loaded", "not_loaded", "unknown"]));
    instance_id(&o["connectionId"]).is_some()
        && provider(&o["providerId"]).is_some()
        && revision(&o["configRevision"]).is_some()
        && (o["activationId"].is_null() || o["activationId"].as_str().is_some_and(|s| (1..=128).contains(&crate::connections_runtime::zlen(s))))
        && (o["credentialRef"].is_null() || credential_ref(&o["credentialRef"]))
        && nullable_revision(&o["runtimeRevision"])
        && matches!(o["mutationState"].as_str(), Some("idle" | "prepared" | "mutation_pending"))
        && revision(&o["revision"]).is_some()
        && datetime(&o["observedAt"])
        && o["freshness"].as_str().is_some_and(|s| FRESHNESS.contains(&s))
        && axis_valid(&o["configuration"], &["draft", "saved", "invalid", "unsupported_version"])
        && axis_valid(&o["install"], &["unknown", "absent", "preparing", "installed", "incompatible", "update_available", "failed"])
        && axis_valid(&o["auth"], &["not_required", "missing", "pending", "authenticated", "expired", "unknown"])
        && axis_valid(&o["catalog"], &["not_loaded", "discovered", "fallback", "user_declared", "stale"])
        && axis_valid(&o["probe"], &["untested", "checking", "verified", "failed", "inconclusive"])
        && axis_valid(&o["policy"], &["unknown", "allowed", "disabled", "disabled_for_project", "revoked", "account_restricted", "temporarily_unavailable"])
        && axis_valid(&o["role"], &["not_qualified", "qualified", "degraded", "temporarily_unavailable"])
        && credential_ok
}

/// `ActiveBindingMetadata` (a runtime row), normalized; `stateVector` rides along.
fn active_binding(value: &Value, with_vector: bool) -> Option<Value> {
    let optional: &[&str] = if with_vector { &["stateVector"] } else { &[] };
    let o = strict(value, &["connectionId", "providerId", "activation", "mutationPending"], optional)?;
    instance_id(&o["connectionId"])?;
    provider(&o["providerId"])?;
    let normalized = activation(&o["activation"])?;
    o["mutationPending"].as_bool()?;
    if let Some(vector) = o.get("stateVector") {
        if !vector_valid(vector) {
            return None;
        }
    }
    let mut out = o.clone();
    out.insert("activation".into(), normalized);
    Some(Value::Object(out))
}

struct Runtime {
    initialized: bool,
    store_epoch: Option<String>,
    store_revision: Option<u64>,
    rows: Vec<Value>,
}
/// `RuntimeMetadata`, including its coherence refinement.
fn runtime_metadata(value: &Value) -> Option<Runtime> {
    let o = strict(value, &["initialized", "storeEpoch", "storeRevision", "connections"], &[])?;
    let initialized = o["initialized"].as_bool()?;
    let store_epoch = if o["storeEpoch"].is_null() { None } else { Some(opaque(&o["storeEpoch"])?.to_owned()) };
    let store_revision = if o["storeRevision"].is_null() { None } else { Some(revision(&o["storeRevision"])?) };
    let mut rows = Vec::new();
    for row in o["connections"].as_array()? {
        rows.push(active_binding(row, true)?);
    }
    let incoherent = if initialized { store_epoch.is_none() || store_revision.is_none() } else { store_epoch.is_some() || store_revision.is_some() || !rows.is_empty() };
    let mut ids: Vec<&Value> = rows.iter().map(|r| &r["connectionId"]).collect();
    ids.sort_by_key(|id| id.as_str().unwrap_or("").to_owned());
    ids.dedup();
    if incoherent || ids.len() != rows.len() || rows.iter().any(|r| r["connectionId"] != r["activation"]["connectionId"]) {
        return None;
    }
    Some(Runtime { initialized, store_epoch, store_revision, rows })
}

fn same_activation(left: &Value, right: &Value) -> bool {
    ["activationId", "connectionId", "configRevision", "storeEpoch", "policyId", "policyRevision", "enabledForNewRuns"].iter().all(|k| left[*k] == right[*k])
        && left["credentialRef"]["credentialId"] == right["credentialRef"]["credentialId"]
        && left["credentialRef"]["version"] == right["credentialRef"]["version"]
}

/// `projectRuntime`: the `credential.loaded` axis, the runtime revision, and whether the row is fenced.
fn project_runtime(row: &Value, value: Option<&Value>, freshness: &str) -> (Value, Option<u64>, bool) {
    let unknown = |reason: &str, age: &str, revision: Option<u64>| (axis("unknown", age, reason), revision, false);
    let Some(value) = value.filter(|v| !v.is_null()) else { return unknown("runtime_not_observed", "unknown", None) };
    let Some(runtime) = runtime_metadata(value) else { return unknown("runtime_metadata_invalid", "unknown", None) };
    let revision = runtime.store_revision;
    if freshness != "current" {
        return unknown(if freshness == "stale" { "observation_stale" } else { "observation_unknown" }, freshness, revision);
    }
    if row["activation"].is_null() || row["configurationState"] == "unsupported_version" {
        return unknown("credential_metadata_unknown", "unknown", revision);
    }
    if !runtime.initialized {
        return (axis("not_loaded", freshness, "runtime_cold"), revision, false);
    }
    let Some(entry) = runtime.rows.iter().find(|candidate| candidate["connectionId"] == row["connectionId"]) else {
        return (axis("not_loaded", freshness, "runtime_connection_missing"), revision, false);
    };
    if entry["providerId"] != row["providerId"] || runtime.store_epoch.as_deref() != row["activation"]["storeEpoch"].as_str() || !same_activation(&entry["activation"], &row["activation"]) {
        return unknown("runtime_binding_mismatch", "stale", revision);
    }
    let loaded = !entry["activation"]["credentialRef"].is_null();
    (axis(if loaded { "loaded" } else { "not_loaded" }, freshness, if loaded { "runtime_loaded" } else { "runtime_credential_missing" }), revision, entry["mutationPending"] == true)
}

/// `projectStateFacts`.
fn project(row: &Value, revision_value: u64, observed_at: &str, freshness: &str, runtime: Option<&Value>) -> Result<Value, &'static str> {
    let stamp_valid = datetime(&Value::String(observed_at.to_owned())) && FRESHNESS.contains(&freshness) && revision(&json!(revision_value)).is_some();
    if !stamp_valid {
        return Err("invalid_connection_state_observation");
    }
    let unsupported = row["configurationState"] == "unsupported_version";
    let saved = !row["credentialRef"].is_null();
    let (loaded, runtime_revision, fenced) = project_runtime(row, runtime, freshness);
    let observation_reason = if freshness == "stale" { "observation_stale" } else { "observation_unknown" };
    let activation = &row["activation"];
    let mut policy = if freshness != "current" {
        axis("unknown", freshness, observation_reason)
    } else if unsupported || activation.is_null() {
        axis("unknown", freshness, if unsupported { "configuration_unsupported" } else { "configuration_draft" })
    } else if activation["enabledForNewRuns"] != true {
        axis("disabled", freshness, "configured_disabled")
    } else if row["mutationState"] == "mutation_pending" {
        axis("temporarily_unavailable", freshness, "configuration_pending")
    } else {
        axis("allowed", freshness, "configured_policy_allowed")
    };
    if policy["state"] == "allowed" && fenced {
        policy = axis("temporarily_unavailable", freshness, "runtime_fenced");
    }
    let (state, reason) = if unsupported { ("unsupported_version", "configuration_unsupported") } else if !activation.is_null() { ("saved", "configuration_saved") } else { ("draft", "configuration_draft") };
    let auth_unknown = unsupported || saved;
    let mut vector = Map::new();
    vector.insert("connectionId".into(), row["connectionId"].clone());
    vector.insert("providerId".into(), row["providerId"].clone());
    vector.insert("configRevision".into(), row["configRevision"].clone());
    vector.insert("activationId".into(), if activation.is_null() { Value::Null } else { activation["activationId"].clone() });
    vector.insert("credentialRef".into(), row["credentialRef"].clone());
    vector.insert("runtimeRevision".into(), json!(runtime_revision));
    vector.insert("mutationState".into(), row["mutationState"].clone());
    vector.insert("revision".into(), json!(revision_value));
    vector.insert("observedAt".into(), json!(observed_at));
    vector.insert("freshness".into(), json!(freshness));
    vector.insert("configuration".into(), axis(state, freshness, reason));
    vector.insert("install".into(), axis("unknown", "unknown", "installation_not_observed"));
    vector.insert(
        "auth".into(),
        axis(
            if auth_unknown { "unknown" } else { "missing" },
            if auth_unknown { "unknown" } else { freshness },
            if unsupported { "configuration_unsupported" } else if saved { "authentication_not_verified" } else { "credential_missing" },
        ),
    );
    vector.insert("catalog".into(), axis("not_loaded", "unknown", "catalog_not_observed"));
    vector.insert("probe".into(), axis("untested", "unknown", "probe_not_performed"));
    vector.insert("policy".into(), policy);
    vector.insert("role".into(), axis("not_qualified", "unknown", "role_not_qualified"));
    vector.insert(
        "credential".into(),
        json!({
            "saved": axis(
                if unsupported { "unknown" } else if saved { "saved" } else { "missing" },
                freshness,
                if unsupported { "credential_metadata_unknown" } else if saved { "credential_saved" } else { "credential_missing" },
            ),
            "loaded": loaded,
        }),
    );
    Ok(Value::Object(vector))
}

/// `projectCodevalancheConnectionStateVector`: a configured (public DTO) row.
pub fn connection_vector(connection: &Value, revision: u64, observed_at: &str, freshness: &str, runtime: Option<&Value>) -> Result<Value, &'static str> {
    let row = public_dto(connection).ok_or("invalid_connection_metadata")?;
    project(&row, revision, observed_at, freshness, runtime)
}

/// `projectCodevalancheConnectionBindingStateVector`: an active runtime row.
pub fn binding_vector(binding: &Value, revision: u64, observed_at: &str, freshness: &str, runtime: Option<&Value>) -> Result<Value, &'static str> {
    let binding = active_binding(binding, false).filter(|b| b["connectionId"] == b["activation"]["connectionId"]).ok_or("invalid_connection_binding_metadata")?;
    let activation = binding["activation"].clone();
    let row = json!({
        "connectionId": binding["connectionId"], "providerId": binding["providerId"], "configRevision": activation["configRevision"],
        "credentialRef": activation["credentialRef"], "activation": activation,
        "mutationState": if binding["mutationPending"] == true { "mutation_pending" } else { "idle" },
    });
    project(&row, revision, observed_at, freshness, runtime)
}
