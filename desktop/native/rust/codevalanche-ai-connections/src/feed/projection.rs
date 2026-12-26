//! `projectCodevalancheDesktopConfiguredConnections`: composes the owners'
//! metadata and references into one inventory. No probing, selection or
//! authority mutation. Entries are built in the order Node builds their keys,
//! because the inventory's generation hashes them.
use super::jw::{self, get_mut, n, obj, opt_s, s, set, stringify, text};
use super::native::{Account, Evidence};
use super::tables::{self, classify, is_harness_default_model_id, Selection, DESCRIPTOR_SOURCES};
use crate::configured::authentication::write_verification;
use crate::configured::managed::Overlay;
use crate::configured::observation::{CatalogModel, Entry};
use crate::configured::ojson::{self, J};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// One native slot the feed observed.
pub struct Slot {
    pub connection_id: String,
    pub driver: &'static str,
    pub label: &'static str,
    pub kind: &'static str,
    pub harness: Option<&'static str>,
    pub legacy: Option<String>,
    pub enabled: bool,
    pub fresh: bool,
    /// A local server whose last reading failed.
    pub silent: bool,
    #[cfg(feature = "connections")]
    pub local_generation_allowed: bool,
}
/// A model row the answer or the settings offer.
#[derive(Clone)]
pub struct ModelInput {
    pub id: String,
    pub label: Option<String>,
    pub source: Option<String>,
    pub connection: Option<String>,
}
pub struct Managed {
    pub invalid: bool,
    pub entries: Vec<Overlay>,
}
/// The ACP agents the shell reads from its connection store, already projected.
pub struct AcpRow {
    pub agent_id: String,
    pub connection_id: String,
    pub entry: J,
}
pub struct AcpSnapshot {
    pub state: &'static str,
    /// The agents are being asked again for their models: the answer is read once more.
    pub refreshing: bool,
    pub rows: Vec<AcpRow>,
}
pub struct Input<'a> {
    pub native_state: &'a str,
    pub snapshot: Option<&'a Value>,
    pub runtime: &'a Value,
    pub accounts: &'a [Account],
    pub slots: &'a [Slot],
    pub models: &'a [ModelInput],
    pub accounts_state: &'a str,
    pub local_state: &'a str,
    pub observed_at: &'a str,
    pub scoped: &'a [Entry<Vec<CatalogModel>>],
    pub managed: &'a Managed,
    pub evidence: &'a [Evidence],
    pub choices: &'a [J],
    pub source_refs: &'a [(String, String)],
    pub presentations: &'a [(String, J)],
    pub agents: Option<&'a AcpSnapshot>,
    pub platform: &'a str,
}

fn automatic() -> J {
    obj(vec![("kind", s("agent_default")), ("availability", s("unqualified")), ("effectiveModelId", J::Null), ("reason", s("native_default_transport_unqualified"))])
}
fn axis(state: &str, freshness: &str, reason: &str) -> J {
    obj(vec![("state", s(state)), ("freshness", s(freshness)), ("reason", s(reason))])
}

/// `references`: model rows of one driver, once each, as references.
fn references(models: &[&ModelInput], driver: &str, connection: Option<&str>) -> Vec<J> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for model in models {
        let qualified = matches!(classify(&model.id), Selection::Qualified { driver: d, .. } if d == driver);
        if !qualified || is_harness_default_model_id(&model.id) || seen.contains(model.id.as_str()) {
            continue;
        }
        if model.connection.as_deref().is_some_and(|c| Some(c) != connection) {
            continue;
        }
        seen.insert(model.id.as_str());
        let source = model.source.as_deref().filter(|v| DESCRIPTOR_SOURCES.contains(v)).unwrap_or("unavailable");
        let mut reference = vec![("modelId", s(&model.id))];
        if let Some(label) = model.label.as_deref().filter(|l| !l.is_empty()) {
            reference.push(("label", s(label)));
        }
        reference.push(("source", s(source)));
        reference.push(("scope", s(if model.connection.as_deref().is_some_and(|c| !c.is_empty()) { "connection" } else { "provider_catalog" })));
        out.push(obj(reference));
    }
    out
}

/// The state vector in the key order its schema parses to.
fn ordered_vector(v: &Value) -> J {
    let axis = |a: &Value| obj(vec![("state", jw::from_value(&a["state"])), ("freshness", jw::from_value(&a["freshness"])), ("reason", jw::from_value(&a["reason"]))]);
    let credential_ref = match &v["credentialRef"] {
        Value::Null => J::Null,
        r => obj(vec![("credentialId", jw::from_value(&r["credentialId"])), ("version", jw::from_value(&r["version"]))]),
    };
    obj(vec![
        ("connectionId", jw::from_value(&v["connectionId"])),
        ("providerId", jw::from_value(&v["providerId"])),
        ("configRevision", jw::from_value(&v["configRevision"])),
        ("activationId", jw::from_value(&v["activationId"])),
        ("credentialRef", credential_ref),
        ("runtimeRevision", jw::from_value(&v["runtimeRevision"])),
        ("mutationState", jw::from_value(&v["mutationState"])),
        ("revision", jw::from_value(&v["revision"])),
        ("observedAt", jw::from_value(&v["observedAt"])),
        ("freshness", jw::from_value(&v["freshness"])),
        ("configuration", axis(&v["configuration"])),
        ("install", axis(&v["install"])),
        ("auth", axis(&v["auth"])),
        ("catalog", axis(&v["catalog"])),
        ("probe", axis(&v["probe"])),
        ("policy", axis(&v["policy"])),
        ("role", axis(&v["role"])),
        ("credential", obj(vec![("saved", axis(&v["credential"]["saved"])), ("loaded", axis(&v["credential"]["loaded"]))])),
    ])
}

struct MetadataState<'a> {
    connection_id: &'a str,
    driver: &'a str,
    observed_at: &'a str,
    credential_present: bool,
    enabled: bool,
    freshness: &'a str,
}
fn metadata_state(i: MetadataState) -> J {
    let f = i.freshness;
    obj(vec![
        ("connectionId", s(i.connection_id)),
        ("providerId", s(i.driver)),
        ("configRevision", J::Null),
        ("activationId", J::Null),
        ("credentialRef", J::Null),
        ("runtimeRevision", J::Null),
        ("mutationState", s("idle")),
        ("revision", n(0)),
        ("observedAt", s(i.observed_at)),
        ("freshness", s(f)),
        ("configuration", axis("saved", f, "configuration_saved")),
        ("install", axis("unknown", "unknown", "installation_not_observed")),
        ("auth", axis("unknown", "unknown", "authentication_not_verified")),
        ("catalog", axis("not_loaded", "unknown", "catalog_not_observed")),
        ("probe", axis("untested", "unknown", "probe_not_performed")),
        ("policy", if i.enabled { axis("unknown", "unknown", "owner_observation") } else { axis("disabled", f, "configured_disabled") }),
        ("role", axis("not_qualified", "unknown", "role_not_qualified")),
        ("credential", obj(vec![
            ("saved", if i.credential_present { axis("saved", f, "credential_saved") } else { axis("unknown", "unknown", "credential_metadata_unknown") }),
            ("loaded", axis("unknown", "unknown", "runtime_not_observed")),
        ])),
    ])
}

fn fallback_catalog(vector: &mut J) {
    set(vector, "catalog", axis("fallback", "unknown", "owner_observation"));
}

fn same_scope(entry: &Entry<Vec<CatalogModel>>, desired: &crate::configured::observation::Binding) -> bool {
    let (a, b) = (&entry.explicit_scope, &desired.explicit_scope);
    entry.provider_id == desired.provider_id
        && a.connection_id == b.connection_id
        && a.store_epoch == b.store_epoch
        && a.runtime_revision == b.runtime_revision
        && a.policy_id == b.policy_id
        && a.policy_revision == b.policy_revision
        && a.credential_ref == b.credential_ref
        && a.context == b.context
}

/// `findCodevalancheConfiguredApiCatalog`.
fn find_catalog<'a>(row: &Value, store_epoch: &str, observations: &'a [Entry<Vec<CatalogModel>>]) -> (Option<&'a Entry<Vec<CatalogModel>>>, Option<&'a Entry<Vec<CatalogModel>>>) {
    let Some(expected) = crate::configured::verification::api_catalog_binding(&jw::from_value(row), store_epoch) else { return (None, None) };
    let mut knowledge: Option<&Entry<Vec<CatalogModel>>> = None;
    for entry in observations {
        if !same_scope(entry, &expected) {
            continue;
        }
        if entry.explicit_scope.config_revision == expected.explicit_scope.config_revision
            && entry.explicit_scope.activation_id == expected.explicit_scope.activation_id
            && entry.authority_generation == expected.authority_generation
        {
            return (Some(entry), Some(entry));
        }
        if entry.value.is_some() && knowledge.is_none_or(|k| entry.observed_at_ms.unwrap_or(-1) > k.observed_at_ms.unwrap_or(-1)) {
            knowledge = Some(entry);
        }
    }
    (None, knowledge)
}

fn verification_of(entry: &Entry<Vec<CatalogModel>>) -> Option<J> {
    let binding = crate::configured::observation::Binding {
        provider_id: entry.provider_id.clone(),
        authority_generation: entry.authority_generation.clone(),
        explicit_scope: entry.explicit_scope.clone(),
    };
    let mut text = String::new();
    write_verification(&mut text, &binding, entry.observation_generation, entry.verification.state, entry.verification.observed_at_ms, entry.verification.facet, &entry.verification.effects);
    ojson::parse(&text)
}

fn api_key_entry(input: &Input, row: &Value) -> Result<J, ()> {
    let snapshot = input.snapshot.ok_or(())?;
    let driver = row["providerId"].as_str().ok_or(())?;
    let connection = row["connectionId"].as_str().ok_or(())?;
    let freshness = if input.native_state == "current" { "current" } else { "stale" };
    let revision = snapshot["metadataRevision"].as_u64().ok_or(())?;
    let vector = crate::connection_state_vector::connection_vector(&crate::json_compat::to_host(row), revision, input.observed_at, freshness, Some(&crate::json_compat::to_host(input.runtime))).map_err(|_| ())?;
    let mut vector = ordered_vector(&crate::json_compat::from_host(&vector));
    let cloud = driver == "openai-compatible-cloud";
    let declared_for = |model: &&ModelInput| model.source.as_deref() == Some("custom") && model.connection.as_deref() == Some(connection);
    let all: Vec<&ModelInput> = input.models.iter().collect();
    let own: Vec<&ModelInput> = input.models.iter().filter(declared_for).collect();
    let mut refs = references(if cloud { &own } else { &all }, driver, Some(connection));
    if !refs.is_empty() {
        fallback_catalog(&mut vector);
    }
    let (current, knowledge) = find_catalog(row, snapshot["storeEpoch"].as_str().unwrap_or(""), input.scoped);
    let fresh_current = current.is_some_and(|c| c.state == "fresh");
    if let Some(models) = knowledge.and_then(|k| k.value.as_ref()) {
        let known: Vec<ModelInput> = models
            .iter()
            .map(|m| ModelInput {
                id: if m.id.starts_with(&format!("{driver}:")) { m.id.clone() } else { format!("{driver}:{}", m.id) },
                label: None,
                source: Some(m.source.unwrap_or("live-discovery").to_owned()),
                connection: None,
            })
            .collect();
        let known: Vec<&ModelInput> = known.iter().collect();
        refs = references(&known, driver, None);
        for reference in &mut refs {
            set(reference, "scope", s("connection"));
        }
        let fresh = input.native_state == "current" && fresh_current;
        set(&mut vector, "catalog", axis(if fresh { "discovered" } else { "stale" }, if fresh { "current" } else { "stale" }, "owner_observation"));
    }
    for extra in references(&own, driver, Some(connection)) {
        if !refs.iter().any(|r| text(r, "modelId") == text(&extra, "modelId")) {
            refs.push(extra);
        }
    }
    let receipt = if input.native_state == "current" { current.map(|c| &c.verification) } else { None };
    if let Some(receipt) = receipt.filter(|r| r.state != "untested") {
        let stale = receipt.state == "verified" && !fresh_current;
        set(&mut vector, "probe", axis(receipt.state, if stale { "stale" } else { "current" }, "owner_observation"));
        if receipt.state == "verified" && receipt.facet == Some("authentication") && fresh_current {
            set(&mut vector, "auth", axis("authenticated", "current", "owner_observation"));
        }
    }
    let mut entry = vec![("kind", s("api_key")), ("connectionId", s(connection)), ("driverId", s(driver)), ("label", jw::from_value(&row["label"]))];
    if cloud && row.get("runConfig").is_some_and(|r| !r.is_null()) {
        entry.push(("runConfig", obj(vec![("baseUrl", jw::from_value(&row["runConfig"]["baseUrl"])), ("protocol", jw::from_value(&row["runConfig"]["protocol"]))])));
    }
    if let Some(hint) = row.get("keyHint").filter(|h| h.is_object()) {
        entry.push(("keyHint", obj(vec![("lastFour", jw::from_value(&hint["lastFour"])), ("savedAt", jw::from_value(&hint["savedAt"]))])));
    }
    entry.extend([
        ("method", s("api_key")),
        ("harnessId", J::Null),
        ("profileId", J::Null),
        ("legacyConnectionId", J::Null),
        ("configurationRevision", jw::from_value(&row["configRevision"])),
        ("stateVector", vector),
        ("modelReferences", J::Arr(refs)),
        ("modelSelection", automatic()),
        ("routeReferences", J::Arr(tables::route_references(driver, "api_key", None))),
    ]);
    if let (Some(_), Some(current)) = (receipt, current) {
        let verification = verification_of(current).filter(super::contract::verification_ok).ok_or(())?;
        entry.push(("verification", verification));
    }
    Ok(obj(entry))
}

fn account_entry(input: &Input, account: &Account) -> J {
    let models: Vec<&ModelInput> = input.models.iter().collect();
    let mut refs = references(&models, account.driver, Some(&account.configured_connection_id));
    let mut vector = metadata_state(MetadataState {
        connection_id: &account.configured_connection_id,
        driver: account.driver,
        observed_at: input.observed_at,
        credential_present: account.legacy_connection_id.is_some(),
        enabled: true,
        freshness: if input.accounts_state == "current" { "current" } else { "stale" },
    });
    if account.driver == "codex" && refs.iter().any(|reference| {
        text(reference, "source") == Some("live-discovery") && text(reference, "scope") == Some("connection")
    }) {
        set(&mut vector, "catalog", axis("discovered", if input.accounts_state == "current" { "current" } else { "stale" }, "owner_observation"));
    } else if !refs.is_empty() {
        fallback_catalog(&mut vector);
    }
    let _ = &mut refs;
    obj(vec![
        ("kind", s("managed_account")),
        ("connectionId", s(&account.configured_connection_id)),
        ("driverId", s(account.driver)),
        ("label", s(&account.alias)),
        ("method", s("official_login")),
        ("harnessId", s(account.harness)),
        ("profileId", s(&account.profile_id)),
        ("legacyConnectionId", opt_s(account.legacy_connection_id.as_deref())),
        ("configurationRevision", J::Null),
        ("stateVector", vector),
        ("modelReferences", J::Arr(refs)),
        ("modelSelection", automatic()),
        ("routeReferences", J::Arr(tables::route_references(account.driver, "managed_account", Some(account.harness)))),
    ])
}

fn slot_entry(input: &Input, slot: &Slot) -> J {
    let models: Vec<&ModelInput> = input.models.iter().collect();
    let refs = references(&models, slot.driver, Some(&slot.connection_id));
    let mut vector = metadata_state(MetadataState {
        connection_id: &slot.connection_id,
        driver: slot.driver,
        observed_at: input.observed_at,
        credential_present: slot.legacy.is_some(),
        enabled: slot.enabled,
        freshness: if input.local_state == "current" && slot.fresh { "current" } else { "stale" },
    });
    #[cfg(feature = "connections")]
    if slot.enabled && slot.local_generation_allowed {
        set(&mut vector, "policy", axis("allowed", "current", "configured_policy_allowed"));
    }
    if refs.iter().any(|reference| text(reference, "source") == Some("live-discovery")) {
        // The installed CLI (or the local server, while it answers) named these models itself.
        set(&mut vector, "catalog", axis(if slot.silent { "stale" } else { "discovered" }, if slot.fresh && !slot.silent { "current" } else { "stale" }, "owner_observation"));
    } else if !refs.is_empty() {
        fallback_catalog(&mut vector);
    }
    let kimi = slot.driver == "kimi";
    obj(vec![
        ("kind", s(slot.kind)),
        ("connectionId", s(&slot.connection_id)),
        ("driverId", s(slot.driver)),
        ("label", s(slot.label)),
        ("method", s(if slot.kind == "local" { "local" } else { "official_login" })),
        ("harnessId", opt_s(slot.harness)),
        ("profileId", J::Null),
        ("legacyConnectionId", opt_s(slot.legacy.as_deref())),
        ("configurationRevision", J::Null),
        ("stateVector", vector),
        ("modelReferences", J::Arr(if kimi { Vec::new() } else { refs })),
        ("modelSelection", automatic()),
        ("routeReferences", J::Arr(if kimi { Vec::new() } else { tables::route_references(slot.driver, slot.kind, slot.harness) })),
    ])
}

fn agent_entry(input: &Input, row: &AcpRow) -> J {
    let mut entry = row.entry.clone();
    let own: Vec<&ModelInput> = input.models.iter().filter(|m| m.source.as_deref() == Some("custom") && m.connection.as_deref() == Some(row.connection_id.as_str())).collect();
    let declared = references(&own, "acp", Some(&row.connection_id));
    let mut refs: Vec<J> = jw::array(&entry, "modelReferences").to_vec();
    for extra in declared {
        if !refs.iter().any(|r| text(r, "modelId") == text(&extra, "modelId")) {
            refs.push(extra);
        }
    }
    set(&mut entry, "modelReferences", J::Arr(refs));
    entry
}

fn evidence_matches(e: &Evidence, entry: &J) -> bool {
    let context = e.verification.get("descriptiveVerificationContext");
    context.and_then(|c| text(c, "connectionId")) == text(entry, "connectionId")
        && context.and_then(|c| text(c, "providerId")) == text(entry, "driverId")
        && matches!(context.and_then(|c| c.get("configRevision")), Some(J::Null))
        && e.verification.get("receipt").and_then(|r| text(r, "facet")) == Some("authentication")
}

fn overlay(input: &Input, entries: Vec<J>) -> Vec<J> {
    entries
        .into_iter()
        .filter_map(|mut entry| {
            let kind = text(&entry, "kind").unwrap_or("");
            if kind == "api_key" || kind == "external_agent" {
                return Some(entry);
            }
            let id = text(&entry, "connectionId").unwrap_or("").to_owned();
            let row = input.managed.entries.iter().find(|r| r.connection_id == id);
            let expected = match text(&entry, "profileId") {
                Some(profile) => format!("profile:{}:{profile}", text(&entry, "harnessId").unwrap_or("")),
                None => format!("slot:{}", tables::managed_slot(text(&entry, "driverId").unwrap_or("")).unwrap_or("undefined")),
            };
            // n10 native rule (Maintainer, 15 Nov 2026): an unreadable store does not
            // stop the source; it starts as in its terminal and the owner is told.
            if input.managed.invalid {
                if let Some(vector) = get_mut(&mut entry, "stateVector") {
                    set(vector, "policy", axis("unknown", "unknown", "configuration_unreadable"));
                }
                return Some(entry);
            }
            if row.is_some_and(|r| r.source_key != expected) {
                if let Some(vector) = get_mut(&mut entry, "stateVector") {
                    set(vector, "policy", axis("temporarily_unavailable", "unknown", "configuration_pending"));
                }
                return Some(entry);
            }
            if row.is_some_and(|r| r.detached) {
                return None;
            }
            set(&mut entry, "managedConfiguration", obj(vec![("revision", n(row.map_or(0, |r| r.revision) as f64)), ("enabledForNewRuns", J::Bool(row.is_none_or(|r| r.enabled_for_new_runs)))]));
            if let Some(label) = row.and_then(|r| r.label.as_deref()) {
                set(&mut entry, "label", s(label));
            }
            if row.is_some_and(|r| !r.enabled_for_new_runs) {
                if let Some(vector) = get_mut(&mut entry, "stateVector") {
                    set(vector, "policy", axis("disabled", "current", "configured_disabled"));
                }
            }
            if let Some(found) = input.evidence.iter().find(|e| evidence_matches(e, &entry)) {
                // The CLI's own answer is the status; it does not age into "out of date".
                let freshness = "current";
                let state = found.state;
                set(&mut entry, "verification", found.verification.clone());
                if let Some(vector) = get_mut(&mut entry, "stateVector") {
                    set(vector, "probe", axis(state, freshness, "owner_observation"));
                    let auth = match state {
                        "verified" => "authenticated",
                        "failed" => "missing",
                        "checking" => "pending",
                        _ => "unknown",
                    };
                    set(vector, "auth", axis(auth, freshness, "owner_observation"));
                }
            }
            Some(entry)
        })
        .collect()
}

fn finish(input: &Input, entry: &mut J) {
    let id = text(entry, "connectionId").unwrap_or("").to_owned();
    let driver = text(entry, "driverId").unwrap_or("").to_owned();
    let kind = text(entry, "kind").unwrap_or("").to_owned();
    let harness = text(entry, "harnessId").map(str::to_owned);
    if let Some((_, presentation)) = input.presentations.iter().find(|(c, _)| *c == id) {
        set(entry, "modelPresentation", presentation.clone());
    }
    let choice = input.choices.iter().find(|c| text(c, "connectionId") == Some(&id) && text(c, "driverId") == Some(&driver) && text(c, "harnessId") == harness.as_deref());
    if let Some(choice) = choice.filter(|_| kind != "api_key" && kind != "local") {
        set(entry, "modelSelection", obj(vec![("kind", s("agent_default")), ("availability", s("available")), ("choice", choice.clone()), ("effectiveModelId", J::Null)]));
    }
    let native = (kind == "native_account" || kind == "managed_account") && harness.is_some();
    let source_reference = if native { input.source_refs.iter().find(|(c, _)| *c == id).map(|(_, r)| r.as_str()) } else { None };
    let references: Vec<J> = jw::array(entry, "modelReferences")
        .iter()
        .map(|model| {
            if kind == "native_account" && (driver == "gemini" || driver == "zai-plan") {
                return model.clone();
            }
            let Selection::Qualified { driver: selected, model: selected_model } = classify(text(model, "modelId").unwrap_or("")) else { return model.clone() };
            if native && source_reference.is_none() {
                return model.clone();
            }
            let mut choice = vec![("connectionId", s(&id)), ("driverId", s(selected)), ("modelId", s(&selected_model))];
            if let Some(harness) = &harness {
                choice.push(("harnessId", s(harness)));
            }
            if let Some(reference) = source_reference {
                choice.push(("options", obj(vec![("nativeSourceRef", s(reference))])));
            }
            let mut model = model.clone();
            set(&mut model, "choice", obj(choice));
            model
        })
        .collect();
    set(entry, "modelReferences", J::Arr(references));
}

pub fn project(input: &Input) -> Result<J, ()> {
    let mut entries = Vec::new();
    if let Some(snapshot) = input.snapshot {
        for row in snapshot["connections"].as_array().into_iter().flatten() {
            entries.push(api_key_entry(input, row)?);
        }
    }
    entries.extend(input.accounts.iter().map(|a| account_entry(input, a)));
    entries.extend(input.slots.iter().map(|slot| slot_entry(input, slot)));
    if let Some(agents) = input.agents {
        entries.extend(agents.rows.iter().filter(|r| tables::acp_agent_offered(&r.agent_id, input.platform)).map(|r| agent_entry(input, r)));
    }
    let mut entries = overlay(input, entries);
    for entry in &mut entries {
        finish(input, entry);
    }
    entries.sort_by(|a, b| crate::locale::compare(text(a, "connectionId").unwrap_or(""), text(b, "connectionId").unwrap_or("")));
    let mut sources = vec![("apiKeys", s(input.native_state)), ("accounts", s(input.accounts_state)), ("local", s(input.local_state))];
    if let Some(agents) = input.agents {
        sources.push(("agents", s(agents.state)));
    }
    let sources = obj(sources);
    // A read timestamp is not a new configuration or catalog observation.
    let identity = stringify(&obj(vec![("sources", sources.clone()), ("entries", J::Arr(entries.clone()))]), Some("observedAt"));
    let digest = format!("{:x}", Sha256::digest(identity.as_bytes()));
    let inventory = obj(vec![
        ("schemaVersion", n(1)),
        ("generation", s(&format!("configured-{}", &digest[..24]))),
        ("observedAt", s(input.observed_at)),
        ("sources", sources),
        ("entries", J::Arr(entries)),
    ]);
    super::contract::inventory_ok(&inventory).then_some(inventory).ok_or(())
}

