//! Read-only configured connection metadata from the profile's ACP store.
use super::{policy, store};
use codevalanche_ai_connections::{
    accounts::iso,
    configured::ojson,
    feed::{AcpAgents, AcpRow, AcpSource},
};
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path};

pub struct ConfiguredAcpSource;

impl AcpSource for ConfiguredAcpSource {
    fn read(&self, root: &Path) -> AcpAgents {
        match store::list(root) {
            Ok(stored) => {
                let observed_at = iso(chrono::Utc::now().timestamp_millis());
                AcpAgents {
                    state: "current",
                    refreshing: false,
                    rows: stored
                        .iter()
                        .map(|row| project(row, &observed_at))
                        .collect(),
                }
            }
            Err(_) => AcpAgents {
                state: "unavailable",
                refreshing: false,
                rows: Vec::new(),
            },
        }
    }
}

fn project(row: &Value, observed_at: &str) -> AcpRow {
    let entry = entry(row, observed_at);
    AcpRow {
        agent_id: row["agentId"].as_str().unwrap_or_default().to_owned(),
        connection_id: row["connectionId"].as_str().unwrap_or_default().to_owned(),
        entry: ojson::parse(&entry.to_string()).expect("constructed inventory JSON"),
    }
}

/// What the picker offers from a stored row: whether it can start a run, and how many models it names.
pub(crate) fn offered(row: &Value) -> (bool, usize) {
    let entry = entry(row, "");
    (
        entry["modelSelection"]["availability"] == "available",
        entry["modelReferences"].as_array().map_or(0, Vec::len),
    )
}

fn entry(row: &Value, observed_at: &str) -> Value {
    let agent_id = row["agentId"].as_str().expect("validated agent id");
    let connection_id = row["connectionId"]
        .as_str()
        .expect("validated connection id");
    let route = policy::external_agent_route(agent_id);
    let (driver, harness) = (route.driver_id, route.harness_id);
    let acp = route.protocol == "acp";
    let launch = &row["launch"];
    let probe = &row["probe"];
    let launch_present = !launch.is_null();
    let protocol_version = (acp && probe["protocolVersion"].as_f64() == Some(1.0)).then_some(1);
    let initialized = row["state"] == "initialized"
        && launch_present
        && if acp {
            protocol_version == Some(1)
        } else {
            probe["protocolVersion"].is_null()
                && probe["protocol"] == route.protocol
                && launch["protocol"] == route.protocol
        };
    let reported = probe["authMethods"]
        .as_array()
        .map(|methods| policy::auth_methods(methods))
        .unwrap_or_default();
    let credential_bound = launch["credentialConnectionId"].is_string();
    let enabled = row["enabledForNewRuns"] == true;
    let dedicated = agent_id.strip_prefix("dedicated:");
    let binding_matches = dedicated == launch["dedicatedAgent"].as_str();
    let artifact = row.get("installation").filter(|value| value.is_object());
    // This projection has no credential lease. Runtime admission separately
    // resolves credentials and checks the executable's current bytes.
    let ready = initialized
        && enabled
        && binding_matches
        && !credential_bound
        && !matches!(driver, "pi" | "muse")
        && probe["sessionCreated"] == true
        && policy::installed_artifact_allowed(agent_id, artifact)
        && if acp {
            policy::authentication_permitted(
                agent_id,
                &reported,
                probe["authenticatedMethodId"].as_str(),
                None,
            )
        } else {
            probe["nativeAuthenticated"] == true
        };

    let official_login = matches!(
        agent_id,
        "dedicated:grok-build"
            | "dedicated:kimi-code"
            | "dedicated:antigravity"
            | "dedicated:opencode"
    );
    let method = if credential_bound || matches!(driver, "pi" | "muse") {
        "api_key"
    } else if official_login {
        "official_login"
    } else {
        "unknown"
    };
    let mut auth_methods = if credential_bound {
        Vec::new()
    } else {
        policy::allowed_authentication_methods(agent_id, Some(&reported))
    };
    auth_methods.truncate(8);
    let mut external = json!({
        "agentId": agent_id, "protocolVersion": protocol_version, "canInitialize": launch_present,
        "version": probe["agentInfo"]["version"].as_str().filter(|version| version.encode_utf16().count() <= 128),
        "authenticationMethods": auth_methods
    });
    if !acp {
        external["protocol"] = json!(route.protocol);
    }
    if driver == "muse" && probe["agentCapabilities"]["sandboxAvailability"] == "unavailable" {
        external["unavailableReason"] = json!("sandbox_unavailable");
    }
    if let Some(modes) = policy::observed_modes(Some(probe), initialized) {
        external["modeOptions"] = Value::Array(
            modes
                .into_iter()
                .map(|(id, label)| json!({"id": id, "label": label}))
                .collect(),
        );
    }

    let (models, effective_id) = if acp {
        let (models, effective) = policy::observed_models(Some(probe), ready);
        // 23 Nov 2026 (Google's consumer terms, switch on): Antigravity offers only its Gemini models here.
        if codevalanche_ai_connections::antigravity_policy::antigravity_restricted(agent_id) {
            use codevalanche_ai_connections::antigravity_policy::antigravity_model_allowed;
            let effective = effective.filter(|id| antigravity_model_allowed(Some(id)));
            (models.into_iter().filter(|(id, _)| antigravity_model_allowed(Some(id))).collect(), effective)
        } else {
            (models, effective)
        }
    } else if ready {
        native_models(probe, driver)
    } else {
        (Vec::new(), None)
    };
    let catalog = if models.is_empty() {
        axis("not_loaded", "unknown", "catalog_not_observed")
    } else {
        axis("discovered", "current", "owner_observation")
    };
    let model_references: Vec<_> = models
        .into_iter()
        .map(|(id, label)| {
            let mut reference =
                json!({"modelId": id, "source": "live-discovery", "scope": "connection"});
            if let Some(label) = label {
                reference["label"] = json!(label);
            }
            reference
        })
        .collect();
    let model_selection = if ready {
        json!({
            "kind": "agent_default", "availability": "available", "effectiveModelId": effective_id,
            "choice": {"kind": "agent_default", "connectionId": connection_id, "driverId": driver, "harnessId": harness}
        })
    } else {
        json!({
            "kind": "agent_default", "availability": "unqualified", "effectiveModelId": null,
            "reason": "native_default_transport_unqualified"
        })
    };
    let install = match (initialized, row["state"].as_str()) {
        (true, _) => "installed",
        (_, Some("installing")) => "preparing",
        (_, Some("failed")) => "failed",
        _ => "unknown",
    };
    let unknown_credential = axis("unknown", "unknown", "owner_observation");
    json!({
        "kind": "external_agent", "connectionId": connection_id, "driverId": driver, "harnessId": harness,
        "label": row["label"], "method": method, "configurationRevision": row["revision"],
        "profileId": null, "legacyConnectionId": null, "externalAgent": external,
        "stateVector": {
            "connectionId": connection_id, "providerId": driver, "configRevision": row["revision"],
            "activationId": null, "credentialRef": null, "runtimeRevision": null, "mutationState": "idle",
            "revision": row["revision"], "observedAt": observed_at, "freshness": "current",
            "configuration": axis("saved", "current", "configuration_saved"),
            "install": axis(install, "unknown", "owner_observation"),
            "auth": axis("unknown", "unknown", "authentication_not_verified"),
            "catalog": catalog, "probe": axis("untested", "unknown", "probe_not_performed"),
            "policy": if enabled { axis("allowed", "current", "configured_policy_allowed") }
                else { axis("disabled", "current", "configured_disabled") },
            "role": axis("not_qualified", "unknown", "role_not_qualified"),
            "credential": {"saved": unknown_credential, "loaded": unknown_credential}
        },
        "modelReferences": model_references, "modelSelection": model_selection,
        "routeReferences": [{"surface": "external_agent", "harnessId": harness, "evidence": "descriptor", "qualification": "unverified"}]
    })
}

fn axis(state: &str, freshness: &str, reason: &str) -> Value {
    json!({"state": state, "freshness": freshness, "reason": reason})
}

fn native_models(probe: &Value, driver: &str) -> (Vec<(String, Option<String>)>, Option<String>) {
    let mut seen = HashSet::new();
    let references = probe["nativeModels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let id = policy::text256(&model["id"])?;
            if policy::harness_default(id) || !seen.insert(id) {
                return None;
            }
            Some((
                format!("{driver}:{id}"),
                policy::text256(&model["label"]).map(str::to_owned),
            ))
        })
        .take(512)
        .collect();
    let effective_id = policy::text256(&probe["effectiveModelId"])
        .filter(|id| !policy::harness_default(id))
        .map(str::to_owned);
    (references, effective_id)
}
