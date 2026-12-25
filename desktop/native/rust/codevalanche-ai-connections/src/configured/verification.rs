//! `POST /api/codevalanche-desktop/connections/verify`: an explicit read of the
//! provider's model list with one connection's stored key, recorded as the
//! catalog facet of that connection's receipt. It sends no prompt and proves
//! nothing about execution.
//!
//! The key is captured through a run lease of the runtime authority, used for
//! this one read and compared against that authority before and after every
//! step; a rotation, a revocation or a deadline ends the check.
use super::{
    authentication::{write_verification, Observer},
    runtime_view::{self, Lease},
    managed::{self, json_string, Reply},
    observation::{Binding, CatalogModel, Effect, Entry, ExplicitScope, Intent, Outcome, Probed, Produced, Resolution, ScopeContext, VerificationRequest},
    ojson::{self, J},
    schema::{self, cred_ref, exact, instance_id, normalize_cloud_base_url, revision, RunConfig},
};
use crate::{Context, HttpRequest};
use sha2::{Digest, Sha256};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, OnceLock,
    },
    time::{Duration, Instant},
};

pub const PATH: &str = "/api/codevalanche-desktop/connections/verify";
const INVALID: &str = "connection_verification_request_invalid";
const CHANGED: &str = "connection_verification_context_changed";
const UNAVAILABLE: &str = "connection_verification_unavailable";
const CANCELLED: &str = "connection_verification_cancelled";
const DEADLINE: Duration = Duration::from_secs(15);

pub fn owns(path: &str) -> bool {
    path == PATH || path == "/api/creator-desktop/connections/verify"
}


fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

/// Provider declarations shared by the configured connection checks.
pub(super) struct Provider {
    pub(super) kind: String,
    pub(super) default_base_url: Option<String>,
    pub(super) model_discovery: String,
    pub(super) local_generation: bool,
}
pub(super) fn provider(id: &str) -> Option<Provider> {
    static CATALOG: OnceLock<serde_json::Value> = OnceLock::new();
    let catalog = CATALOG.get_or_init(|| serde_json::from_str(include_str!("../models/shipped-catalog.json")).expect("the shipped catalog parses"));
    let row = catalog["providers"].as_array()?.iter().find(|row| row["id"] == id)?;
    Some(Provider {
        kind: row["kind"].as_str()?.to_owned(),
        default_base_url: row["defaultBaseUrl"].as_str().map(str::to_owned),
        model_discovery: row["modelDiscovery"].as_str()?.to_owned(),
        local_generation: row["localGeneration"] == true,
    })
}

struct Request {
    connection_id: String,
    revision: u64,
    activation_id: String,
    defer: bool,
}
fn parse_request(value: &J) -> Option<Request> {
    let entries = exact(value, &["connectionId", "expectedRevision", "expectedActivationId", "intent"], &[])?;
    let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
    let activation = field("expectedActivationId")?.as_str()?;
    let units = activation.chars().count();
    if !(1..=128).contains(&units) {
        return None;
    }
    Some(Request {
        connection_id: instance_id(field("connectionId")?)?,
        revision: revision(field("expectedRevision")?)?,
        activation_id: activation.to_owned(),
        defer: match field("intent")?.as_str()? {
            "verify" => false,
            "defer" => true,
            _ => return None,
        },
    })
}

fn failure(error: &str) -> Reply {
    let mut body = String::from("{\"ok\":false,\"error\":");
    json_string(&mut body, error);
    body.push('}');
    Reply { status: 409, body, no_store: false }
}

fn row_of(inventory: &schema::Inventory, id: &str) -> Option<J> {
    inventory.connections.iter().find(|row| row.get("connectionId").and_then(J::as_str) == Some(id)).cloned()
}
fn activation_of(row: &J) -> Option<schema::Activation> {
    row.get("activation").filter(|a| !a.is_null()).and_then(schema::activation)
}
fn revision_of(row: &J, key: &str) -> Option<u64> {
    row.get(key).and_then(revision)
}
fn credential_of(row: &J) -> Option<schema::CredRef> {
    row.get("credentialRef").and_then(cred_ref).flatten()
}

/// Descriptive inventory can precede custody reconciliation; its receipt must name the key actually captured.
fn matches_lease(row: &J, lease: &Lease, store_epoch: &str) -> bool {
    let Some(expected) = activation_of(row) else { return false };
    let captured = &lease.activation;
    let (row_id, provider_id) = (row.get("connectionId").and_then(J::as_str), row.get("providerId").and_then(J::as_str));
    let row_credential = credential_of(row);
    Some(lease.connection_id.as_str()) == row_id
        && Some(lease.provider_id) == provider_id
        && Some(captured.connection_id.as_str()) == row_id
        && captured.connection_id == expected.connection_id
        && captured.activation_id == expected.activation_id
        && Some(captured.config_revision) == revision_of(row, "configRevision")
        && captured.config_revision == expected.config_revision
        && captured.store_epoch == store_epoch
        && captured.store_epoch == expected.store_epoch
        && captured.credential_ref == row_credential
        && captured.credential_ref == expected.credential_ref
        && captured.enabled_for_new_runs == expected.enabled_for_new_runs
}

/// `buildCodevalancheConfiguredApiCatalogObservation`: the scope this connection's catalog is read in.
pub fn api_catalog_binding(row: &J, store_epoch: &str) -> Option<Binding> {
    let provider_id = row.get("providerId").and_then(J::as_str)?;
    let driver = schema::PROVIDERS.iter().find(|p| **p == provider_id)?;
    let activation = activation_of(row)?;
    let credential = credential_of(row)?;
    if row.get("configurationState").and_then(J::as_str) == Some("unsupported_version") {
        return None;
    }
    let mut scope_id = "desktop-global".to_owned();
    if provider_id == schema::CLOUD {
        let config = row.get("runConfig")?;
        if config.get("protocol").and_then(J::as_str) != Some("chat_completions") {
            return None;
        }
        let base = normalize_cloud_base_url(config.get("baseUrl").and_then(J::as_str)?)?;
        let mut pair = String::from("[");
        ojson::write_string(&mut pair, &base);
        pair.push_str(",\"chat_completions\"]");
        scope_id = format!("cloud-{}", hash(&pair));
    }
    let scope = ExplicitScope {
        connection_id: row.get("connectionId").and_then(J::as_str)?.to_owned(),
        config_revision: revision_of(row, "configRevision"),
        credential_ref: Some((credential.credential_id, credential.version)),
        activation_id: Some(activation.activation_id),
        store_epoch: store_epoch.to_owned(),
        runtime_revision: "connections-provider-models@1".to_owned(),
        policy_id: schema::POLICY_ID.to_owned(),
        policy_revision: 1,
        context: ScopeContext {
            route_id: "provider-models".into(),
            method_id: "api_key".into(),
            environment_id: store_epoch.to_owned(),
            account_id: None,
            selection_id: None,
            scope_id,
        },
    };
    Some(Binding { provider_id: (*driver).to_owned(), authority_generation: hash(&scope.key()), explicit_scope: scope })
}

/// The receipt of an entry as the contract writes it, after `catalogState`.
fn receipt(connection_id: &str, entry: &Entry<Vec<CatalogModel>>) -> Reply {
    let binding = Binding { provider_id: entry.provider_id.clone(), authority_generation: entry.authority_generation.clone(), explicit_scope: entry.explicit_scope.clone() };
    let mut body = String::from("{\"ok\":true,\"connectionId\":");
    json_string(&mut body, connection_id);
    body.push_str(",\"catalogState\":");
    json_string(&mut body, entry.state);
    body.push_str(",\"verification\":");
    write_verification(&mut body, &binding, entry.observation_generation, entry.verification.state, entry.verification.observed_at_ms, entry.verification.facet, &entry.verification.effects);
    body.push('}');
    Reply { status: 200, body, no_store: false }
}

/// Everything the check compares against while it runs.
struct Guard {
    authority: Arc<crate::connections_runtime::RuntimeAuthority>,
    lease: Lease,
    row: J,
    store_epoch: String,
    aborted: Arc<AtomicBool>,
    deadline: Instant,
}
impl Guard {
    fn cancelled(&self) -> bool {
        self.aborted.load(Ordering::Acquire) || Instant::now() >= self.deadline
    }
    /// `assertCurrent`.
    fn assert_current(&self) -> Result<(), &'static str> {
        if self.cancelled() {
            return Err(CANCELLED);
        }
        self.assert_source_current()
    }
    /// Deadline expiry may publish a failed receipt, never a changed source.
    fn assert_source_current(&self) -> Result<(), &'static str> {
        let (state, snapshot) = runtime_view::public_inventory(&self.authority);
        let candidate = snapshot.as_ref().and_then(|s| row_of(s, self.lease.connection_id.as_str()));
        let same_epoch = snapshot.as_ref().is_some_and(|s| s.store_epoch == self.store_epoch);
        let wanted = (revision_of(&self.row, "configRevision"), activation_of(&self.row).map(|a| a.activation_id));
        let current = candidate.as_ref().map(|c| (revision_of(c, "configRevision"), activation_of(c).map(|a| a.activation_id)));
        if state != "current"
            || !same_epoch
            || current.as_ref() != Some(&wanted)
            || !matches_lease(&self.row, &self.lease, &self.store_epoch)
            || !candidate.as_ref().is_some_and(|c| matches_lease(c, &self.lease, &self.store_epoch))
            || !self.authority.is_eligible_for_new_run(&self.lease.run)
        {
            return Err(CHANGED);
        }
        Ok(())
    }
}

/// The units a JS string of this text has, a lone surrogate (kept as a marker) counting as one.
fn js_length(text: &str) -> usize {
    text.chars().map(|c| if ('\u{100000}'..='\u{1007ff}').contains(&c) { 1 } else { c.len_utf16() }).sum()
}
fn js_trimmed(text: &str) -> &str {
    crate::trim_ecma(text)
}
fn page_url(base: &str, key: &str, token: &str) -> Option<String> {
    let mut page = url::Url::parse(base).ok()?;
    let mut pairs: Vec<(String, String)> = page.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    match pairs.iter().position(|(k, _)| k == key) {
        Some(at) => {
            pairs[at].1 = token.to_owned();
            let mut seen = false;
            pairs.retain(|(k, _)| k != key || !std::mem::replace(&mut seen, true));
        }
        None => pairs.push((key.to_owned(), token.to_owned())),
    }
    page.query_pairs_mut().clear().extend_pairs(pairs.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    Some(page.to_string())
}

const KEY_REFUSED: &str = "connection_verification_key_refused";

struct Plan {
    url: String,
    headers: std::collections::BTreeMap<String, String>,
    gemini: bool,
    anthropic: bool,
    cloud: bool,
    credential: String,
}

/// The model-list read: every page, each checked against the authority before and after it was fetched.
fn read_models(ctx: &Context, guard: &Guard, plan: &Plan) -> Result<Vec<CatalogModel>, &'static str> {
    let mut models: Vec<CatalogModel> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut cursors = std::collections::HashSet::new();
    let mut next = Some(plan.url.clone());
    while let Some(url) = next.take() {
        guard.assert_current()?;
        let remaining = guard.deadline.saturating_duration_since(Instant::now());
        let response = ctx
            .transport
            .execute(HttpRequest {
                method: "GET".into(),
                url,
                headers: plan.headers.clone(),
                body: Vec::new(),
                timeout_ms: remaining.as_millis().max(1) as u64,
                max_bytes: 64 * 1024 * 1024,
                purpose: "remote_api",
            })
            .map_err(|_| "connection_verification_http_failed")?;
        guard.assert_current()?;
        // 1.1.70 Astra #10: only the provider refusing the key (401/403) says
        // the key is bad; a 500, 429 or an unreachable host says nothing about it.
        if matches!(response.status, 401 | 403) {
            return Err(KEY_REFUSED);
        }
        if !(200..300).contains(&response.status) {
            return Err("connection_verification_http_failed");
        }
        let payload = String::from_utf8_lossy(&response.body);
        let payload = ojson::parse_wtf(payload.strip_prefix('\u{feff}').unwrap_or(&payload)).ok_or("connection_verification_payload_invalid")?;
        guard.assert_current()?;
        let J::Obj(_) = payload else { return Err("connection_verification_payload_invalid") };
        let values = match payload.get(if plan.gemini { "models" } else { "data" }) {
            Some(J::Arr(values)) if !(plan.cloud && values.len() > 4096) => values,
            _ => return Err("connection_verification_payload_invalid"),
        };
        for value in values {
            let J::Obj(_) = value else { return Err("connection_verification_payload_invalid") };
            let named = if plan.gemini { value.get("name").and_then(J::as_str) } else { None };
            let id = match named {
                Some(name) => name.strip_prefix("models/").unwrap_or(name),
                None => value.get("id").and_then(J::as_str).ok_or("connection_verification_payload_invalid")?,
            };
            if js_trimmed(id).is_empty()
                || js_length(id) > 512
                || plan.cloud && id != js_trimmed(id)
                || id.chars().any(|c| (c as u32) < 32 || c as u32 == 127)
                || id.contains(&plan.credential)
            {
                return Err("connection_verification_payload_invalid");
            }
            if seen.insert(id.to_owned()) {
                models.push(CatalogModel { id: id.to_owned(), source: Some("live-discovery") });
            }
        }
        let has_more = plan.anthropic && payload.get("has_more") == Some(&J::Bool(true));
        let token = if plan.gemini {
            payload.get("nextPageToken")
        } else if has_more {
            payload.get("last_id")
        } else {
            None
        };
        if has_more && !token.and_then(J::as_str).is_some_and(|t| !t.is_empty()) {
            return Err("connection_verification_pagination_invalid");
        }
        match token {
            None | Some(J::Null) => {}
            Some(J::Str(t)) if t.is_empty() => {}
            Some(J::Str(t)) => {
                if js_length(t) > 2048 || !cursors.insert(t.clone()) {
                    return Err("connection_verification_pagination_invalid");
                }
                next = Some(page_url(&plan.url, if plan.gemini { "pageToken" } else { "after_id" }, t).ok_or("connection_verification_pagination_invalid")?);
            }
            Some(_) => return Err("connection_verification_pagination_invalid"),
        }
    }
    guard.assert_current()?;
    Ok(models)
}

#[derive(Clone)]
pub struct Verifier {
    pub observer: Observer,
    pub authority: Arc<crate::connections_runtime::RuntimeAuthority>,
    /// When each profile's saved keys are due for a list read, shared by this
    /// verifier's clones (the background reads write back into it).
    lists: Arc<ListsByProfile>,
}

/// How long a saved key's model list stands before it is read again.
const LIST_REFRESH_MS: i64 = 6 * 60 * 60 * 1000;
/// After a provider that did not answer, and after a key that was not ready yet.
const LIST_RETRY_MS: i64 = 30 * 60 * 1000;
const LIST_NOT_READY_MS: i64 = 60 * 1000;
#[derive(Default)]
struct Lists {
    /// When each saved key (connection, revision, activation) is read again.
    due: std::collections::HashMap<String, i64>,
    flight: bool,
}
type ListsByProfile = std::sync::Mutex<std::collections::BTreeMap<std::path::PathBuf, Lists>>;

impl Verifier {
    pub fn new(observer: Observer, authority: Arc<crate::connections_runtime::RuntimeAuthority>) -> Self {
        Self { observer, authority, lists: Arc::default() }
    }
    /// Reads, in the background, the model list of every saved key whose list is due:
    /// the same read `connections/verify` makes (no prompt, not billable). Before 22 Dec
    /// 2026 only opening "Your AIs" did it, so a model a provider had just released
    /// never reached the chat. True while a read runs: the answer is not the last one.
    pub fn refresh_lists(&self, ctx: &Context) -> bool {
        if ctx.env("CODEVALANCHE_DESKTOP_CURRENT_VERSION").is_none_or(|s| s.trim().is_empty()) {
            return false;
        }
        self.refresh_lists_in(ctx).0
    }
    /// Whether an enabled key saved for `provider_id` lists `model_id`: the list the chat offers.
    pub fn lists_model(&self, provider_id: &str, model_id: &str) -> bool {
        let Some(snapshot) = runtime_view::public_inventory(&self.authority).1 else { return false };
        let catalog = self.observer.catalog();
        snapshot.connections.iter().any(|row| {
            row.get("providerId").and_then(J::as_str) == Some(provider_id)
                && activation_of(row).is_some_and(|a| a.enabled_for_new_runs)
                && api_catalog_binding(row, &snapshot.store_epoch)
                    .and_then(|binding| catalog.read(&binding).value)
                    .is_some_and(|models| {
                        models.iter().any(|model| {
                            let id = model.id.as_str();
                            id == model_id || id.strip_prefix(provider_id).and_then(|rest| rest.strip_prefix(':')) == Some(model_id)
                        })
                    })
        })
    }
    /// Whether a read runs, with its thread when this call started it.
    fn refresh_lists_in(&self, ctx: &Context) -> (bool, Option<std::thread::JoinHandle<()>>) {
        let (state, snapshot) = runtime_view::public_inventory(&self.authority);
        let mut held = self.lists.lock().unwrap_or_else(|e| e.into_inner());
        let cell = held.entry(ctx.user_data.clone()).or_default();
        if cell.flight {
            return (true, None);
        }
        let Some(snapshot) = snapshot.filter(|_| state == "current") else { return (false, None) };
        let targets: Vec<(String, Request)> = snapshot
            .connections
            .iter()
            .filter_map(|row| {
                let provider_id = row.get("providerId").and_then(J::as_str)?;
                let definition = provider(provider_id)?;
                if definition.kind != "remote_api" || definition.default_base_url.is_none() {
                    return None;
                }
                credential_of(row)?;
                let activation = activation_of(row).filter(|a| a.enabled_for_new_runs)?;
                // A check the person asked for is running: a newer read would make it fail.
                if self.observer.catalog().read(&api_catalog_binding(row, &snapshot.store_epoch)?).verification.state == "checking" {
                    return None;
                }
                let request = Request {
                    connection_id: row.get("connectionId").and_then(J::as_str)?.to_owned(),
                    revision: revision_of(row, "configRevision")?,
                    activation_id: activation.activation_id,
                    defer: false,
                };
                let key = format!("{} {} {}", request.connection_id, request.revision, request.activation_id);
                cell.due.get(&key).is_none_or(|due| ctx.now_ms >= *due).then_some((key, request))
            })
            .collect();
        if targets.is_empty() {
            return (false, None);
        }
        cell.flight = true;
        drop(held);
        let (verifier, ctx) = (self.clone(), ctx.clone());
        let reader = std::thread::spawn(move || {
            let read: Vec<(String, i64)> = targets
                .into_iter()
                .map(|(key, request)| {
                    let wait = match verifier.verify(&ctx, &request) {
                        Err(_) => LIST_NOT_READY_MS,
                        Ok(_) => {
                            let verified = verifier.observer.catalog().snapshot().iter().any(|entry| {
                                entry.explicit_scope.connection_id == request.connection_id && entry.verification.state == "verified"
                            });
                            if verified { LIST_REFRESH_MS } else { LIST_RETRY_MS }
                        }
                    };
                    (key, ctx.now_ms + wait)
                })
                .collect();
            let mut held = verifier.lists.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cell) = held.get_mut(&ctx.user_data) {
                cell.flight = false;
                cell.due.extend(read);
            }
        });
        (true, Some(reader))
    }

    /// The route's POST.
    pub fn serve(&self, ctx: &Context, body: &[u8]) -> Reply {
        let parsed = match managed::object_body(body, INVALID) {
            Ok(parsed) => parsed,
            Err(reply) => return reply,
        };
        let Some(request) = parse_request(&parsed) else {
            let mut body = String::from("{\"ok\":false,\"error\":");
            json_string(&mut body, INVALID);
            body.push('}');
            return Reply { status: 400, body, no_store: false };
        };
        self.verify(ctx, &request).unwrap_or_else(|error| failure(error))
    }

    fn verify(&self, ctx: &Context, request: &Request) -> Result<Reply, &'static str> {
        let (state, snapshot) = runtime_view::public_inventory(&self.authority);
        let row = snapshot.as_ref().and_then(|s| row_of(s, &request.connection_id));
        let current = |row: &J| revision_of(row, "configRevision") == Some(request.revision) && activation_of(row).is_some_and(|a| a.activation_id == request.activation_id);
        let (Some(snapshot), Some(row)) = (snapshot, row) else { return Err(CHANGED) };
        if state != "current" || !current(&row) {
            return Err(CHANGED);
        }
        let observation = api_catalog_binding(&row, &snapshot.store_epoch);
        let provider_id = row.get("providerId").and_then(J::as_str).unwrap_or("");
        let definition = provider(provider_id);
        let cloud = provider_id == schema::CLOUD;
        let (Some(observation), Some(definition)) = (observation, definition) else { return Err(UNAVAILABLE) };
        if (!cloud && definition.default_base_url.is_none()) || definition.kind != "remote_api" {
            return Err(UNAVAILABLE);
        }
        let catalog = self.observer.catalog();
        let ticket = self.observer.capture_provider_ticket();
        let effects = vec![Effect::Network];
        if request.defer {
            let entry = catalog.resolve(
                Resolution {
                    binding: observation,
                    ticket,
                    budget_ms: None,
                    refresh: false,
                    verification: Some(VerificationRequest { intent: Intent::Defer, facet: "catalog", potentially_billable: false, effects }),
                    facet_only: false,
                },
                || Err(()),
            );
            return Ok(receipt(&request.connection_id, &entry));
        }
        let lease = match runtime_view::capture(&self.authority, &request.connection_id, schema::PROVIDERS.iter().find(|p| **p == provider_id).copied().ok_or(UNAVAILABLE)?) {
            Ok(Some(lease)) => lease,
            _ => return Err(UNAVAILABLE),
        };
        let aborted = Arc::new(AtomicBool::new(false));
        let guard = Arc::new(Guard {
            authority: self.authority.clone(),
            lease: lease.clone(),
            row: row.clone(),
            store_epoch: snapshot.store_epoch.clone(),
            aborted: aborted.clone(),
            deadline: Instant::now() + DEADLINE,
        });
        let registration = self.authority.on_revocation(Some(&lease.run), Arc::new(move || aborted.store(true, Ordering::Release)), None);
        let outcome = self.verify_leased(ctx, request, &row, &definition, observation.clone(), ticket, &guard);
        registration.dispose();
        match outcome {
            Ok(reply) => Ok(reply),
            Err(_) => {
                catalog.retire(&request.connection_id, ticket);
                Err(if guard.cancelled() { CANCELLED } else { CHANGED })
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn verify_leased(
        &self,
        ctx: &Context,
        request: &Request,
        row: &J,
        definition: &Provider,
        observation: Binding,
        ticket: u64,
        guard: &Arc<Guard>,
    ) -> Result<Reply, &'static str> {
        let provider_id = row.get("providerId").and_then(J::as_str).unwrap_or("");
        let cloud = provider_id == schema::CLOUD;
        guard.assert_current()?;
        let credential = self.authority.read_credential(&guard.lease.run)?;
        let config = if cloud { Some(runtime_view::read_run_config(&self.authority, &guard.lease)?) } else { None };
        if cloud {
            let wanted = row.get("runConfig").and_then(|c| c.get("baseUrl")).and_then(J::as_str);
            let protocol = row.get("runConfig").and_then(|c| c.get("protocol")).and_then(J::as_str);
            match &config {
                Some(RunConfig::Cloud(base)) if Some(base.as_str()) == wanted && protocol == Some("chat_completions") => {}
                _ => return Err(CHANGED),
            }
        }
        let base = match &config {
            Some(RunConfig::Cloud(base)) => normalize_cloud_base_url(base).ok_or(CHANGED)?,
            _ => definition.default_base_url.as_deref().unwrap_or("").trim_end_matches('/').to_owned(),
        };
        let gemini = definition.model_discovery == "gemini_models";
        let anthropic = provider_id == "anthropic";
        let url = if gemini {
            format!("{base}/v1beta/models")
        } else {
            format!("{base}{}/models", if anthropic || provider_id == "zai" { "/v1" } else { "" })
        };
        let headers: std::collections::BTreeMap<String, String> = if anthropic {
            [("x-api-key".to_owned(), credential.clone()), ("anthropic-version".to_owned(), "2023-06-01".to_owned())].into()
        } else if gemini {
            [("x-goog-api-key".to_owned(), credential.clone())].into()
        } else {
            [("authorization".to_owned(), format!("Bearer {credential}"))].into()
        };
        let plan = Plan { url, headers, gemini, anthropic, cloud, credential };
        let catalog = self.observer.catalog();
        let (produce_ctx, produce_guard) = (ctx.clone(), guard.clone());
        let entry = catalog.resolve(
            Resolution {
                binding: observation.clone(),
                ticket,
                budget_ms: Some(guard.deadline.saturating_duration_since(Instant::now()).as_millis().max(1) as i64),
                refresh: true,
                verification: Some(VerificationRequest { intent: Intent::Verify, facet: "catalog", potentially_billable: false, effects: vec![Effect::Network] }),
                facet_only: false,
            },
            move || {
                let models = match read_models(&produce_ctx, &produce_guard, &plan) {
                    Ok(models) => models,
                    Err("connection_verification_http_failed") => {
                        produce_guard.assert_current().map_err(|_| ())?;
                        return Ok(Produced { probed: Probed::FacetOnly, outcome: Some(Outcome::Inconclusive) });
                    }
                    Err(_) => return Err(()),
                };
                produce_guard.assert_current().map_err(|_| ())?;
                Ok(Produced { probed: Probed::Complete(models), outcome: Some(Outcome::Verified) })
            },
        );
        // The transport has its own timeout, but a faulty/blocked transport
        // cannot extend the whole operation by an unbounded settled() wait.
        guard.assert_source_current()?;
        let entry = if entry.verification.state == "checking" {
            guard.aborted.store(true, Ordering::Release);
            catalog.finish_timed_out(&observation, ticket)
        } else { entry };
        if entry.observation_generation != ticket {
            return Err(CHANGED);
        }
        Ok(receipt(&request.connection_id, &entry))
    }
}
#[cfg(test)]
#[path = "list_refresh_tests.rs"]
mod list_refresh_tests;
