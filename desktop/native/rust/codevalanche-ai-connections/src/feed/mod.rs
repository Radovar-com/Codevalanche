//! The configured-connection inventory the models answer carries
//! (`withCodevalancheDesktopConfiguredConnections` in
//! `lib/desktop/codevalancheDesktopConfiguredConnectionsFeed.ts`): a
//! lightweight publication over the cached model answer, composed from what
//! the owners already know. It starts no catalog or vendor request. Any
//! failure answers `configuredConnectionInventoryError: "invalid_snapshot"`
//! and never a parser error, a path or a rejected metadata object.
//!
//! ACP agents are read by the shell from its connection store and handed in
//! through [`AcpSource`], already projected (the policy that decides whether an
//! agent is ready lives with the ACP lot). That source may be asking an agent
//! again for its models in the background; the answer then says `revalidating`
//! and the screens read it once more.
mod contract;
mod jw;
mod migration;
mod model_settings;
mod native;
pub mod default_run;
pub mod run_source;
mod projection;
pub mod revision;
mod tables;

use crate::configured::identity::Env;
use crate::configured::{authentication::Observer, ojson::J};
use crate::connections_runtime::RuntimeAuthority;
use crate::Context;
use jw::{obj, s};
use projection::{AcpSnapshot, Input, Managed, ModelInput, Slot};
use serde_json::{json, Map, Value};
use std::path::Path;
use std::sync::Arc;

pub use projection::{AcpRow, AcpSnapshot as AcpAgents};

/// The ACP connections of one desktop profile, projected to inventory entries.
pub trait AcpSource: Send + Sync {
    fn read(&self, root: &Path) -> AcpSnapshot;
}

#[derive(Clone, Default)]
pub struct Options {
    pub retry_identity_migration: bool,
    pub read_only: bool,
    /// The models route's generation (`observationRevision`). A caller that
    /// omits it reads the disk every time; one that names it shares what was
    /// observed for the same generation, the same files and the same catalog.
    pub observation_revision: Option<String>,
}

/// `MAX_NATIVE_PUBLICATIONS`.
const MAX_OBSERVATIONS: usize = 16;

/// `nativePublicationObservations`: insertion-ordered, oldest evicted first.
#[derive(Default)]
struct Observations {
    order: std::collections::VecDeque<String>,
    kept: std::collections::HashMap<String, Arc<native::Observed>>,
}

#[derive(Clone)]
pub struct Feed {
    observer: Observer,
    authority: Arc<RuntimeAuthority>,
    acp: Option<Arc<dyn AcpSource>>,
    platform: &'static str,
    observations: Arc<std::sync::Mutex<Observations>>,
    /// How many times the disk was read for an observation (what a cache hit avoids).
    reads: Arc<std::sync::atomic::AtomicUsize>,
}

/// `SLOT_DEFINITIONS` in feed order (`CODEVALANCHE_CONFIGURED_NATIVE_SLOTS`).
const SLOT_DEFINITIONS: [(&str, &str, Option<&str>, &str, &str); 8] = [
    ("codex-primary", "codex", Some("codex"), "Codex", "native_account"),
    ("claude-primary", "anthropic-cli", Some("claude-code"), "Claude Code", "native_account"),
    ("gemini-primary", "gemini", Some("gemini-cli"), "Gemini CLI", "native_account"),
    ("zcode-primary", "zai-plan", Some("zcode"), "ZCode", "native_account"),
    ("kimi-primary", "kimi", None, "Kimi Code", "native_account"),
    ("creator-local", "creator-local", None, "Codevalanche Local", "local"),
    ("lmstudio", "lmstudio", None, "LM Studio", "local"),
    ("openai-compatible-local", "openai-compatible-local", None, "OpenAI-compatible", "local"),
];

fn array<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}
fn provider<'a>(settings: &'a Value, driver: &str) -> Option<&'a Value> {
    array(settings, "providers").iter().find(|p| p["providerId"] == driver)
}
/// `resolveCodevalancheDesktopProviderActivation`.
fn activation(provider: &Value) -> &str {
    if let Some(a) = provider["activation"].as_str().filter(|a| ["auto", "enabled", "disabled"].contains(a)) {
        return a;
    }
    let enabled = provider["enabled"] == true;
    let subscription = provider["providerId"].as_str().is_some_and(is_remote_subscription);
    if subscription && !enabled {
        "auto"
    } else if enabled {
        "enabled"
    } else {
        "disabled"
    }
}
/// The same account identity used by the Codex catalog, resolved from the
/// configured slot or saved profile without exposing the underlying subject.
pub fn codex_catalog_connection(ctx: &Context, connection: &str) -> Option<String> {
    let source = native::current_source(ctx, connection, "codex", "codex")?.source;
    let account = source.subject.as_deref().filter(|s| !s.is_empty())?;
    Some(crate::accounts::profiles::connection_id("codex", account))
}

fn is_remote_subscription(id: &str) -> bool {
    static KINDS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    KINDS
        .get_or_init(|| {
            let declarations: Value = crate::json_compat::from_str(include_str!("../models/shipped-catalog.json")).unwrap_or(Value::Null);
            array(&declarations, "providers").iter().filter(|d| d["kind"] == "remote_subscription").filter_map(|d| d["id"].as_str().map(str::to_owned)).collect()
        })
        .iter()
        .any(|k| k == id)
}

/// `observedSlots`: the slots the answer shows a source for.
fn observed_slots(answer: &Value, settings: &Value) -> Vec<&'static str> {
    let connections = array(answer, "connections");
    let models = array(answer, "models");
    SLOT_DEFINITIONS
        .iter()
        .filter(|(slot, driver, _, _, kind)| {
            if *slot == "kimi-primary" {
                return false; // Explicit sign-in setup only; no executor/discovery claim.
            }
            if *kind == "local" {
                let url = provider(settings, driver).and_then(|p| p["baseUrlOverride"].as_str()).map(crate::trim_ecma).is_some_and(|u| !u.is_empty());
                return url || models.iter().any(|m| m["provider"] == *driver && m["isStaticPlaceholder"] != true);
            }
            connections.iter().any(|c| {
                if c["driverId"] != *driver || !c["connectionId"].is_string() {
                    return false;
                }
                if *slot == "codex-primary" || *slot == "claude-primary" {
                    return c["accountRef"].as_str().is_some_and(|a| !a.is_empty());
                }
                // A loaded Gemini HTTP key is not a separately configured native CLI account.
                c["status"]["kind"] == "runnable" && c["status"]["authMode"] != "api_key"
            })
        })
        .map(|(slot, ..)| *slot)
        .collect()
}

fn model_rows(answer: &Value) -> Vec<ModelInput> {
    let values = if answer["catalogModels"].is_array() { array(answer, "catalogModels") } else { array(answer, "models") };
    let mut rows = Vec::new();
    for value in values {
        let Some(id) = value["id"].as_str() else { continue };
        let row = ModelInput {
            id: id.to_owned(),
            label: value["label"].as_str().filter(|label| (1..=256).contains(&label.encode_utf16().count())).map(str::to_owned),
            source: value["source"].as_str().map(str::to_owned),
            connection: None,
        };
        if !id.starts_with("codex:") || row.source.as_deref() == Some("static-snapshot")
            && value.get("connections").is_none() && !answer["codexModelDiscovery"].is_object()
        {
            rows.push(row);
            continue;
        }
        // Old snapshots included unread peers. Only the original binding or
        // a peer with its own catalog observation may contribute a reference.
        let bound = value["modelChoice"]["connectionId"].as_str();
        let mut owners = std::collections::BTreeSet::new();
        for peer in array(value, "connections") {
            let Some(owner) = peer["connectionId"].as_str() else { continue };
            if matches!(peer["catalogState"].as_str(), Some("fresh" | "stale"))
                || peer["catalogState"].is_null() && Some(owner) == bound
            {
                owners.insert(owner);
            }
        }
        if array(value, "connections").is_empty() {
            owners.extend(bound);
        }
        for owner in owners {
            let state = array(value, "connections").iter().find(|peer| peer["connectionId"] == owner)
                .and_then(|peer| peer["catalogState"].as_str());
            let source = match state {
                Some("fresh") => Some("live-discovery".to_owned()),
                Some("stale") => Some("static-snapshot".to_owned()),
                _ => row.source.clone(),
            };
            rows.push(ModelInput { connection: Some(owner.to_owned()), source, ..row.clone() });
        }
    }
    rows
}

struct UserDeclared {
    connection: String,
    driver: String,
    qualified: String,
    label: String,
}
/// `projectCodevalancheDesktopUserDeclaredModels`.
fn user_declared(settings: &Value) -> Vec<UserDeclared> {
    array(settings, "providers")
        .iter()
        .flat_map(|p| {
            let Some(driver) = p["providerId"].as_str().filter(|d| tables::is_driver_id(d)) else { return Vec::new() };
            let Ok(rows) = model_settings::normalize(p.get("connectionModelSettings"), None) else { return Vec::new() };
            rows.into_iter()
                .flat_map(|row| {
                    let connection = row.connection_id;
                    row.declared.into_iter().flatten().map(move |m| UserDeclared {
                        connection: connection.clone(),
                        driver: driver.to_owned(),
                        qualified: format!("{driver}:{}", m.raw_model_id),
                        label: m.label.unwrap_or_else(|| m.raw_model_id.clone()),
                    })
                })
                .collect()
        })
        .collect()
}

impl Feed {
    pub fn new(observer: Observer, authority: Arc<RuntimeAuthority>) -> Self {
        let platform = codevalanche_platform::node_platform();
        Self { observer, authority, acp: None, platform, observations: Arc::default(), reads: Arc::default() }
    }
    pub fn with_acp(mut self, source: Arc<dyn AcpSource>) -> Self {
        self.acp = Some(source);
        self
    }
    pub fn with_authority(mut self, authority: Arc<RuntimeAuthority>) -> Self {
        self.authority = authority;
        self
    }
    /// How many observations were read from disk (a cache hit reads none).
    pub fn observation_reads(&self) -> usize {
        self.reads.load(std::sync::atomic::Ordering::SeqCst)
    }
    /// What the files and the catalog showed, served again for the same key.
    fn observe(&self, ctx: &Context, owner: bool, revision: Option<&str>) -> Arc<native::Observed> {
        let read = || {
            self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Arc::new(if owner { native::observe(ctx, &self.observer) } else { native::Observed::default() })
        };
        let Some(revision) = revision else { return read() };
        let catalog: Vec<_> = self.observer.catalog().snapshot().iter().map(|e| (e.explicit_scope.connection_id.clone(), e.observation_generation, format!("{:?}", e.verification))).collect();
        let key = serde_json::json!([revision::observation_revision(ctx, revision), format!("{catalog:?}")]).to_string();
        if let Some(kept) = self.observations.lock().unwrap_or_else(|e| e.into_inner()).kept.get(&key) {
            return kept.clone();
        }
        let observed = read();
        let mut cache = self.observations.lock().unwrap_or_else(|e| e.into_inner());
        if cache.kept.insert(key.clone(), observed.clone()).is_none() {
            cache.order.push_back(key);
        }
        while cache.order.len() > MAX_OBSERVATIONS {
            if let Some(oldest) = cache.order.pop_front() {
                cache.kept.remove(&oldest);
            }
        }
        observed
    }
    pub fn with_platform(mut self, platform: &'static str) -> Self {
        self.platform = platform;
        self
    }

    /// `withCodevalancheDesktopConfiguredConnections`.
    pub fn publish(&self, ctx: &Context, answer: Value, settings: &Value, options: Options) -> Value {
        if !answer.is_object() {
            return answer;
        }
        match self.compose(ctx, &answer, settings, options) {
            Ok(value) => value,
            Err(()) => {
                let mut out = answer;
                if let Some(map) = out.as_object_mut() {
                    map.insert("configuredConnectionInventoryError".into(), json!("invalid_snapshot"));
                }
                out
            }
        }
    }

    fn compose(&self, ctx: &Context, answer: &Value, settings: &Value, options: Options) -> Result<Value, ()> {
        // The profile this owner serves is always known; Node reads it from the process environment.
        let declared = ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(str::to_owned).unwrap_or_else(|| ctx.user_data.to_string_lossy().into_owned());
        let env = Env::new(Some(&declared));
        let owner = env.absolute();
        let root = owner.as_ref().map(|p| p.to_string_lossy().into_owned());
        let observed = self.observe(ctx, owner.is_some(), options.observation_revision.as_deref());
        let observed_slots = observed_slots(answer, settings);
        let missing_slots: Vec<&'static str> = if owner.is_some() { observed_slots.into_iter().filter(|slot| observed.slot_id(slot).is_none()).collect() } else { Vec::new() };
        let migration = match (&root, options.read_only) {
            (Some(root), false) => {
                let homes = observed
                    .accounts
                    .iter()
                    .map(|a| (a.harness, a.profile_id.clone()))
                    .chain(observed.missing.iter().filter_map(|m| m.split_once('/').map(|(h, p)| (if h == "codex" { "codex" } else { "claude-code" }, p.to_owned()))))
                    .collect();
                migration::start(root, observed.missing.clone(), missing_slots.clone(), env.clone(), options.retry_identity_migration, homes)
            }
            _ => None,
        };
        let pending = migration == Some(true);
        let revalidating = answer["revalidating"] == true || answer["servedFrom"].as_str().is_some_and(|f| f.starts_with("stale"));
        let connections = array(answer, "connections");
        // A local server that did not answer the last reading; the models it named before are kept beside the error.
        let silent = |driver: &str| array(answer, "providerCatalogs").iter().any(|row| row["providerId"] == driver && row["error"].as_str().is_some_and(|error| !error.is_empty()));
        let mut slots = Vec::new();
        for (slot, driver, harness, label, kind) in SLOT_DEFINITIONS {
            let Some(connection_id) = observed.slot_id(slot) else { continue };
            let legacy = if slot == "codex-primary" || slot == "claude-primary" {
                observed.primary_legacy.iter().find(|(k, _)| *k == slot).and_then(|(_, v)| v.clone())
            } else {
                native::legacy_of_answer(connections, driver)
            };
            let row = provider(settings, driver);
            slots.push(Slot {
                connection_id: connection_id.to_owned(),
                driver,
                label,
                kind,
                harness,
                legacy,
                enabled: row.is_none_or(|p| activation(p) != "disabled"),
                fresh: !revalidating,
                silent: kind == "local" && silent(driver),
                #[cfg(feature = "connections")]
                local_generation_allowed: kind == "local" && settings["schemaVersion"] == "1.0.0"
                    && crate::configured::local_generation::admits_target(ctx, driver, connection_id),
            });
        }
        let declared = user_declared(settings);
        let (native_state, snapshot) = self.authority.public_inventory();
        let snapshot = snapshot.as_ref().map(crate::json_compat::from_host);
        let observed_at = crate::accounts::iso(ctx.now_ms);
        let runtime = crate::json_compat::from_host(&self.authority.public_state(&observed_at));
        let agents = match (&self.acp, &owner) {
            (Some(source), Some(root)) => source.read(root),
            _ => AcpSnapshot { state: "unavailable", refreshing: false, rows: Vec::new() },
        };
        // The owners a person can present models for.
        let mut targets: Vec<(String, String)> = array(snapshot.as_ref().unwrap_or(&Value::Null), "connections")
            .iter()
            .filter_map(|r| Some((r["connectionId"].as_str()?.to_owned(), r["providerId"].as_str()?.to_owned())))
            .collect();
        targets.extend(observed.accounts.iter().map(|a| (a.configured_connection_id.clone(), a.driver.to_owned())));
        targets.extend(slots.iter().map(|slot| (slot.connection_id.clone(), slot.driver.to_owned())));
        targets.extend(agents.rows.iter().map(|r| (r.connection_id.clone(), tables::external_agent_driver(&r.agent_id).to_owned())));
        let mut presentations = Vec::new();
        for (connection, driver) in &targets {
            let Some(row) = provider(settings, driver) else { continue };
            let rows = model_settings::normalize(row.get("connectionModelSettings"), row["providerId"].as_str())?;
            let own = rows.iter().find(|r| r.connection_id == *connection);
            let hidden = own.and_then(|o| o.hidden.clone()).unwrap_or_else(|| {
                array(row, "hiddenModelIds").iter().filter_map(Value::as_str).map(str::to_owned).collect()
            });
            let mut presentation = vec![
                ("modelOrder", J::Arr(own.and_then(|o| o.order.as_ref()).into_iter().flatten().map(|m| s(m)).collect())),
                ("hiddenModelIds", J::Arr(hidden.iter().map(|m| s(m)).collect())),
            ];
            if let Some(selection) = own.and_then(|o| o.selection.clone()) {
                presentation.push(("selection", selection));
            }
            presentations.push((connection.clone(), obj(presentation)));
        }
        // Model choices name legacy account identities. The inventory and
        // references use configured UUIDs. Never group accounts by driver alone.
        let codex_owners: Vec<_> = observed.accounts.iter()
            .filter(|a| a.driver == "codex")
            .filter_map(|a| Some((a.legacy_connection_id.as_deref()?, a.configured_connection_id.as_str())))
            .chain(slots.iter().filter(|slot| slot.driver == "codex")
                .filter_map(|slot| Some((slot.legacy.as_deref()?, slot.connection_id.as_str()))))
            .collect();
        let mut models = Vec::new();
        for row in model_rows(answer) {
            if let Some(legacy) = row.connection.as_deref() {
                for &(owner, configured) in &codex_owners {
                    if owner == legacy {
                        models.push(ModelInput { connection: Some(configured.to_owned()), ..row.clone() });
                    }
                }
            } else {
                models.push(row);
            }
        }
        models.extend(declared.iter().map(|m| ModelInput {
            id: m.qualified.clone(),
            label: Some(m.label.clone()),
            source: Some("custom".into()),
            connection: Some(m.connection.clone()),
        }));
        let managed = match crate::configured::managed::read_overlay(&env) {
            Some(entries) => Managed { invalid: false, entries },
            None => Managed { invalid: true, entries: Vec::new() },
        };
        let scoped = self.observer.catalog().snapshot();
        let state_of = |missing: bool| if owner.is_none() { "unavailable" } else if missing { if pending { "cold" } else { "stale" } } else { "current" };
        let inventory = projection::project(&Input {
            native_state: &native_state,
            snapshot: snapshot.as_ref(),
            runtime: &runtime,
            accounts: &observed.accounts,
            slots: &slots,
            models: &models,
            accounts_state: state_of(!observed.missing.is_empty()),
            local_state: state_of(!missing_slots.is_empty()),
            observed_at: &observed_at,
            scoped: &scoped,
            managed: &managed,
            evidence: &observed.evidence,
            choices: &observed.choices,
            source_refs: &observed.source_refs,
            presentations: &presentations,
            // 1.1.69.7 live: no ACP source is wired in the shell, so "agents" was always "unavailable" and
            // "Your AIs" said "Some connection information is out of date" for ever. A source that does not
            // exist is left out of `sources` (the contract makes it optional), not reported as unreadable.
            agents: self.acp.is_some().then_some(&agents),
            platform: self.platform,
        })?;
        let inventory_value = jw::to_value(&inventory);
        let visible: Vec<String> = array(&inventory_value, "entries").iter().filter_map(|e| e["connectionId"].as_str().map(str::to_owned)).collect();
        let catalog: Vec<Value> = if answer["catalogModels"].is_array() { array(answer, "catalogModels").to_vec() } else { array(answer, "models").to_vec() };
        let known: std::collections::HashSet<&str> = catalog.iter().filter_map(|v| v["id"].as_str()).collect();
        let mut custom: Vec<(String, Vec<String>, String, String)> = Vec::new();
        for model in &declared {
            if !visible.contains(&model.connection) || known.contains(model.qualified.as_str()) {
                continue;
            }
            match custom.iter_mut().find(|c| c.0 == model.qualified) {
                Some(previous) => previous.1.push(model.connection.clone()),
                None => custom.push((model.qualified.clone(), vec![model.connection.clone()], model.label.clone(), model.driver.clone())),
            }
        }
        let mut out: Map<String, Value> = answer.as_object().cloned().unwrap_or_default();
        out.insert("configuredConnectionInventory".into(), inventory_value);
        if !custom.is_empty() {
            let mut rows = catalog;
            rows.extend(custom.into_iter().map(|(id, connections, label, driver)| {
                json!({"id": id, "label": label, "provider": driver, "tier": "general", "source": "custom", "isCustom": true, "configuredConnectionIds": connections})
            }));
            out.insert("catalogModels".into(), Value::Array(rows));
        }
        if pending || agents.refreshing {
            out.insert("revalidating".into(), json!(true));
        }
        Ok(Value::Object(out))
    }
}

#[cfg(test)]
mod replay {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/adapters/configured-feed.rs"));
}

#[cfg(test)]
mod model_name_tests {
    #[test]
    fn codex_model_references_keep_only_observed_accounts() {
        let answer = serde_json::json!({"catalogModels":[
            {"id":"codex:shared","connections":[
                {"connectionId":"first","catalogState":"fresh"},
                {"connectionId":"second","catalogState":"fresh"}
            ]},
            {"id":"codex:first-only","modelChoice":{"connectionId":"first"},"connections":[
                {"connectionId":"first","isActive":true},{"connectionId":"second","catalogState":"unread"}
            ]},
            {"id":"codex:second-only","connections":[{"connectionId":"second","catalogState":"fresh"}]},
            {"id":"codex:unscoped","connections":[]}
        ]});
        let rows = super::model_rows(&answer);
        let ids = |connection: &str| rows.iter()
            .filter(|row| row.connection.as_deref().is_none_or(|id| id == connection))
            .map(|row| row.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids("first"), ["codex:shared", "codex:first-only"]);
        assert_eq!(ids("second"), ["codex:shared", "codex:second-only"]);
        assert!(ids("third").is_empty());
    }

    #[test]
    fn a_connected_accounts_models_carry_the_catalogs_own_names() {
        let answer = serde_json::json!({"catalogModels":[
            {"id":"claude:claude-opus-5-6","label":"Opus 5.6","source":"static-snapshot"},
            {"id":"claude:claude-opus-9","label":"","source":"static-snapshot"},
            {"id":"claude:claude-opus-10","label":"x".repeat(257),"source":"static-snapshot"}
        ]});
        let names: Vec<_> = super::model_rows(&answer).into_iter().map(|row| row.label).collect();
        assert_eq!(names, [Some("Opus 5.6".to_owned()), None, None]);
    }
}
