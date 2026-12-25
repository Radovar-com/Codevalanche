//! The process's runtime authority for managed `cvconn_` API-key connections
//! (`codevalancheConnectionsRuntimeBindings.ts`, `CodevalancheConnectionsRuntimeAuthority`).
//!
//! A cache of the native store's atomic publication, never a second credential
//! store: the shell's connection store sends it private frames (`challenge`,
//! `inventory`, `status`, `snapshot`, `fence`, `publish`, `remove`), it checks
//! them against what it already holds, and runs capture a lease from it.
//! Credentials live only inside the bindings and the leases; nothing here
//! prints, logs or returns one except `read_credential`, which is for the
//! launch environment of the run that holds the lease.
//!
//! Every answer, code and ordering is Node's: the oracle
//! (`scripts/fn3/connections-runtime-oracle.mts`) drives Node's real class and
//! this one through the same frames and compares every answer and every
//! revocation that fired.
use host_json::{json, Map};
pub(crate) use host_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, MutexGuard,
    },
};

/// `CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS`.
pub const PROVIDERS: [&str; 11] = ["anthropic", "openai", "gemini", "openrouter", "deepseek", "grok", "zai", "moonshot", "meta", "groq", "openai-compatible-cloud"];
const CLOUD: &str = "openai-compatible-cloud";
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

mod frames;
pub(crate) use frames::*;
pub use frames::is_instance_id;

// ---------------------------------------------------------------------------
// Digests.
// ---------------------------------------------------------------------------

fn canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            format!("{{{}}}", keys.iter().map(|k| format!("{}:{}", host_json::to_string(k).unwrap_or_default(), canonical(&map[*k]))).collect::<Vec<_>>().join(","))
        }
        other => host_json::to_string(other).unwrap_or_else(|_| "null".into()),
    }
}
fn digest(value: &Value) -> String {
    Sha256::digest(canonical(value).as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}
fn same_binding(a: Option<&Binding>, b: Option<&Binding>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => digest(&a.value) == digest(&b.value),
        (None, None) => true,
        _ => false,
    }
}
fn execution(binding: &Binding) -> Value {
    let a = binding.activation();
    json!({"connectionId": binding.value["connectionId"], "providerId": binding.value["providerId"], "credentialValue": binding.value["credentialValue"],
        "credentialRef": a["credentialRef"], "storeEpoch": a["storeEpoch"], "policyId": a["policyId"], "policyRevision": a["policyRevision"], "runConfig": binding.value["runConfig"]})
}
fn same_execution(a: Option<&Binding>, b: Option<&Binding>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => digest(&execution(a)) == digest(&execution(b)),
        (None, None) => true,
        _ => false,
    }
}
fn effect_frame(effect: &str) -> Map<String, Value> {
    let mut frame = Map::new();
    if effect == "preserve_active" {
        frame.insert("mutationEffect".into(), json!(effect));
    }
    frame
}
fn fail(reason: &str) -> Value {
    json!({"ok": false, "reason": reason})
}
/// `legacyAlias`: the digest id the legacy single-key connection of a provider
/// has had since before managed connections (`deriveCodevalancheProviderInstance`
/// for the provider's driver, an unnamed account). Providers that are not
/// drivers have none.
pub fn legacy_alias(provider: &str) -> Option<String> {
    if !matches!(provider, "anthropic" | "openai" | "gemini" | "deepseek" | "grok" | "zai" | "moonshot" | "meta") {
        return None;
    }
    let hash: String = Sha256::digest(format!("creator-provider-connection/v1 {provider} unnamed ").as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    Some(hash[..32].to_owned())
}

// ---------------------------------------------------------------------------
// The authority.
// ---------------------------------------------------------------------------

/// Where a run reads a refusal: Node's `Error.message`, the code itself.
pub type LeaseError = &'static str;

struct LeaseCore {
    authority: u64,
    connection_id: String,
    provider_id: String,
    activation: Value,
    binding: Binding,
    epoch: String,
    generation: u64,
}
/// `CodevalancheConnectionRunLease`: what a run captured at admission. The
/// credential stays inside; `read_credential` hands it to the run's launch.
#[derive(Clone)]
pub struct RunLease(Arc<LeaseCore>);
impl std::fmt::Debug for RunLease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "RunLease({})", self.0.connection_id)
    }
}
impl RunLease {
    pub fn connection_id(&self) -> &str {
        &self.0.connection_id
    }
    pub fn provider_id(&self) -> &str {
        &self.0.provider_id
    }
    /// The public activation record (`credentialRef`, `policyId`, `storeEpoch`, ...).
    pub fn activation(&self) -> &Value {
        &self.0.activation
    }
}

pub type Listener = Arc<dyn Fn() + Send + Sync>;
struct Registration {
    id: u64,
    lease: Option<RunLease>,
    listener: Listener,
    ambient: Option<String>,
}
#[derive(Clone)]
struct Fence {
    mutation_id: String,
    expected_activation_id: Option<String>,
    effect: String,
    revoked: bool,
}
#[derive(Clone)]
struct Terminal {
    connection_id: String,
    digest: String,
    activation_id: Option<String>,
    effect: String,
    removed: bool,
}
/// A `Map` that keeps insertion order and the first position of a key.
struct Ordered<T>(Vec<(String, T)>);
impl<T> Default for Ordered<T> {
    fn default() -> Self {
        Self(Vec::new())
    }
}
impl<T> Ordered<T> {
    fn get(&self, key: &str) -> Option<&T> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    fn contains(&self, key: &str) -> bool {
        self.get(key).is_some()
    }
    fn set(&mut self, key: &str, value: T) {
        match self.0.iter_mut().find(|(k, _)| k == key) {
            Some(slot) => slot.1 = value,
            None => self.0.push((key.to_owned(), value)),
        }
    }
    fn delete(&mut self, key: &str) {
        self.0.retain(|(k, _)| k != key);
    }
    fn iter(&self) -> impl Iterator<Item = &(String, T)> {
        self.0.iter()
    }
}

#[derive(Default)]
struct Inner {
    epoch: Option<String>,
    revision: Option<u64>,
    /// The frozen inventory the descriptive readers see.
    inventory: Option<Value>,
    inventory_stale: bool,
    entries: Ordered<Binding>,
    defaults: BTreeMap<String, String>,
    fences: Ordered<Fence>,
    terminals: Ordered<Terminal>,
    generations: BTreeMap<String, u64>,
    revocations: Vec<Registration>,
    new_run: Vec<Registration>,
    /// Listeners to call once the lock is released.
    fired: Vec<Listener>,
}

/// What the reload route answers: its status and JSON body.
pub struct Published {
    pub status: u16,
    pub body: String,
}
pub struct RuntimeAuthority {
    instance: u64,
    incarnation: String,
    inner: Arc<Mutex<Inner>>,
    next_registration: AtomicU64,
    on_models_change: Mutex<Option<Listener>>,
}
static INSTANCES: AtomicU64 = AtomicU64::new(1);

impl Default for RuntimeAuthority {
    fn default() -> Self {
        Self::new()
    }
}

impl RuntimeAuthority {
    pub fn new() -> Self {
        Self {
            instance: INSTANCES.fetch_add(1, Ordering::Relaxed),
            incarnation: uuid::Uuid::new_v4().to_string(),
            inner: Arc::new(Mutex::new(Inner::default())),
            next_registration: AtomicU64::new(1),
            on_models_change: Mutex::new(None),
        }
    }
    /// An authority with a fixed incarnation (replay tests pin Node's).
    pub fn with_incarnation(id: &str) -> Self {
        Self { incarnation: id.to_owned(), ..Self::new() }
    }
    /// This authority's incarnation id (the `challenge` answer's).
    pub fn incarnation(&self) -> &str {
        &self.incarnation
    }
    /// The reload route's body for an already admitted request: the JSON text
    /// the shell-private caller sent. Text that is not JSON is the same refusal
    /// as a frame the schema refuses, and has no effect; any refusal is a 400.
    pub fn publish_bytes(&self, body: &[u8]) -> Published {
        let text = String::from_utf8_lossy(body);
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        let answer = match host_json::from_str::<Value>(text) {
            Ok(value) => self.apply(&value),
            Err(_) => fail("connection_publication_invalid"),
        };
        let status = if answer["ok"] == true { 200 } else { 400 };
        Published { status, body: answer.to_string() }
    }
    /// The one authority of this process (Node: the cell on `globalThis`).
    pub fn shared() -> Arc<Self> {
        static CELL: std::sync::OnceLock<Arc<RuntimeAuthority>> = std::sync::OnceLock::new();
        Arc::clone(CELL.get_or_init(|| Arc::new(Self::new())))
    }
    /// Called when a change to a known legacy default retires the models
    /// answers computed under the old one
    /// (`retireCodevalancheDesktopModelsRouteStaleAnswers`).
    pub fn on_models_authority_change(&self, listener: Listener) {
        *self.on_models_change.lock().unwrap_or_else(|e| e.into_inner()) = Some(listener);
    }
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn call(listeners: Vec<Listener>) {
        for listener in listeners {
            // A cancellation observer cannot roll back a native publication or
            // keep another revoked invocation's observer from being notified.
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener()));
        }
    }

    /// `apply(value)`: one private frame, one answer.
    pub fn apply(&self, value: &Value) -> Value {
        let before = self.models_authority_key();
        let (answer, fired) = {
            let mut inner = self.lock();
            let answer = self.apply_in(&mut inner, value);
            (answer, std::mem::take(&mut inner.fired))
        };
        Self::call(fired);
        // Initial hydration preserves the launch snapshot contract. A change
        // to a known legacy default retires old answers, including in-flight work.
        if before.is_some() && before != self.models_authority_key() {
            let hook = self.on_models_change.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(hook) = hook {
                hook();
            }
        }
        answer
    }

    fn apply_in(&self, inner: &mut Inner, value: &Value) -> Value {
        let Some(Parsed { incarnation, request }) = Request::parse(value) else {
            self.invalidate_malformed(inner, value);
            return fail("connection_publication_invalid");
        };
        if let Request::Challenge = request {
            return json!({"ok": true, "incarnationId": self.incarnation});
        }
        if incarnation.as_deref() != Some(self.incarnation.as_str()) {
            return fail("connection_incarnation_mismatch");
        }
        match request {
            Request::Challenge => unreachable!(),
            Request::Inventory(snapshot) => self.publish_inventory(inner, snapshot),
            Request::Status(id) => self.status(inner, &id),
            Request::Snapshot(snapshot) => {
                let answer = self.snapshot(inner, &snapshot);
                if answer["ok"] != true {
                    self.invalidate_malformed(inner, value);
                }
                answer
            }
            other => {
                let Some(epoch) = inner.epoch.clone() else { return fail("connection_runtime_cold") };
                if other.store_epoch() != Some(epoch.as_str()) {
                    return fail("connection_store_epoch_mismatch");
                }
                match other {
                    Request::Fence(f) => self.fence(inner, f),
                    Request::Remove(r) => self.remove(inner, r),
                    Request::Publish(p) => self.publish(inner, p),
                    _ => unreachable!(),
                }
            }
        }
    }

    fn publish_inventory(&self, inner: &mut Inner, snapshot: Value) -> Value {
        let epoch = snapshot["storeEpoch"].as_str().unwrap_or("").to_owned();
        let store_revision = revision(&snapshot["storeRevision"]).unwrap_or(0);
        let metadata_revision = revision(&snapshot["metadataRevision"]).unwrap_or(0);
        let previous = inner.inventory.as_ref();
        if inner.epoch.as_deref().is_some_and(|e| e != epoch) || previous.is_some_and(|p| p["storeEpoch"] != epoch.as_str()) {
            return fail("connection_store_epoch_mismatch");
        }
        if inner.revision.is_some_and(|r| store_revision < r)
            || previous.is_some_and(|p| metadata_revision < revision(&p["metadataRevision"]).unwrap_or(0) || store_revision < revision(&p["storeRevision"]).unwrap_or(0))
        {
            return fail("connection_inventory_stale");
        }
        if previous.is_some_and(|p| revision(&p["metadataRevision"]) == Some(metadata_revision) && digest(&snapshot) != digest(p)) {
            return fail("connection_inventory_revision_conflict");
        }
        inner.inventory = Some(snapshot);
        inner.inventory_stale = !inner.fences.0.is_empty();
        json!({"ok": true, "incarnationId": self.incarnation, "storeEpoch": epoch, "storeRevision": store_revision, "metadataRevision": metadata_revision, "state": "current"})
    }

    /// A descriptive native snapshot; this path never initializes credentials.
    pub fn public_inventory(&self) -> (String, Option<Value>) {
        let inner = self.lock();
        let state = if inner.inventory.is_none() { "cold" } else if inner.inventory_stale { "stale" } else { "current" };
        (state.to_owned(), inner.inventory.clone())
    }
    fn retire_inventory(inner: &mut Inner) {
        if inner.inventory.is_some() {
            inner.inventory_stale = true;
        }
    }

    fn status(&self, inner: &Inner, id: &str) -> Value {
        let binding = inner.entries.get(id);
        let fence = inner.fences.get(id);
        let terminal = inner.terminals.iter().find(|(_, t)| t.connection_id == id && ((t.removed && binding.is_none()) || binding.is_some_and(|b| t.activation_id.as_deref() == Some(b.activation_id()))));
        let state = if inner.epoch.is_none() {
            "cold"
        } else if fence.is_some() {
            "fenced"
        } else if binding.is_some() {
            "ready"
        } else if terminal.is_some_and(|(_, t)| t.removed) {
            "removed"
        } else {
            "missing"
        };
        let mutation_id = fence.map(|f| f.mutation_id.clone()).or_else(|| terminal.map(|(k, _)| k.clone()));
        let effect = fence.map(|f| f.effect.clone()).or_else(|| terminal.map(|(_, t)| t.effect.clone())).unwrap_or_else(|| "revoke_active".into());
        let mut answer = json!({"ok": true, "incarnationId": self.incarnation, "storeEpoch": inner.epoch, "storeRevision": inner.revision, "connectionId": id,
            "mutationId": mutation_id, "activationId": binding.map(Binding::activation_id), "state": state});
        answer.as_object_mut().unwrap().extend(effect_frame(&effect));
        answer
    }

    fn snapshot(&self, inner: &mut Inner, request: &Snapshot) -> Value {
        if let Some(inventory) = &inner.inventory {
            if inventory["storeEpoch"] != request.store_epoch.as_str() {
                return fail("connection_store_epoch_mismatch");
            }
        }
        // A cold sidecar must not boot older credentials after learning a newer
        // native state. Once initialized, existing binding/fence rules continue
        // to own execution; unrelated metadata cannot revoke an active lease.
        if inner.epoch.is_none() && inner.inventory.as_ref().is_some_and(|i| request.store_revision < revision(&i["storeRevision"]).unwrap_or(0)) {
            return fail("connection_snapshot_stale");
        }
        if inner.epoch.as_deref().is_some_and(|e| e != request.store_epoch) {
            return fail("connection_store_epoch_mismatch");
        }
        if inner.revision.is_some_and(|r| request.store_revision < r) {
            return fail("connection_snapshot_stale");
        }
        let mut entries: Ordered<Binding> = Ordered::default();
        for binding in &request.connections {
            if entries.contains(binding.id()) || binding.activation()["storeEpoch"] != request.store_epoch.as_str() {
                return fail("connection_snapshot_invalid");
            }
            entries.set(binding.id(), binding.clone());
        }
        let mut defaults: BTreeMap<String, String> = BTreeMap::new();
        for (provider_id, connection_id) in &request.legacy_defaults {
            if provider_id == CLOUD || !PROVIDERS.contains(&provider_id.as_str()) || entries.get(connection_id).map(Binding::provider) != Some(provider_id.as_str()) {
                return fail("connection_legacy_alias_invalid");
            }
            defaults.insert(provider_id.clone(), connection_id.clone());
        }
        let recovery = &request.recovery;
        if inner.epoch.is_some() {
            let mut affected: Vec<String> = inner.entries.iter().map(|(k, _)| k.clone()).collect();
            for key in entries.iter().map(|(k, _)| k).chain(recovery.iter().map(|(k, _)| k)) {
                if !affected.contains(key) {
                    affected.push(key.clone());
                }
            }
            for id in &affected {
                let recovering = recovery.iter().find(|(k, _)| k == id);
                if let Some((_, (mutation_id, mutation_effect))) = recovering {
                    let fence = inner.fences.get(id).cloned();
                    let draft_tombstone = fence.as_ref().is_some_and(|f| f.expected_activation_id.is_none()) && !inner.entries.contains(id) && !entries.contains(id);
                    if fence.as_ref().map(|f| f.mutation_id.as_str()) != Some(mutation_id.as_str()) || (!entries.contains(id) && !draft_tombstone) {
                        return fail("connection_recovery_fence_mismatch");
                    }
                    let fence = fence.unwrap();
                    if fence.effect != *mutation_effect {
                        Self::invalidate(inner, id);
                        return fail("connection_recovery_effect_mismatch");
                    }
                    let before = inner.entries.get(id);
                    let after = entries.get(id);
                    if mutation_effect == "preserve_active" && !same_execution(before, after) {
                        Self::invalidate(inner, id);
                        return fail("connection_preserve_execution_mismatch");
                    }
                    if let Some(after) = after {
                        if !same_binding(before, Some(after))
                            && (after.provider() != before.map_or(after.provider(), Binding::provider)
                                || before.is_some_and(|b| after.activation_id() == b.activation_id())
                                || revision(&after.activation()["configRevision"]) != Some(before.map_or(0, |b| revision(&b.activation()["configRevision"]).unwrap_or(0)) + 1))
                        {
                            if mutation_effect == "preserve_active" {
                                Self::invalidate(inner, id);
                            }
                            return fail("connection_recovery_pair_invalid");
                        }
                    }
                } else if !same_binding(inner.entries.get(id), entries.get(id)) {
                    return fail("connection_recovery_required");
                }
            }
            for provider_id in PROVIDERS {
                let before = inner.defaults.get(provider_id);
                let after = defaults.get(provider_id);
                if before != after && (before.is_some() || after.is_none_or(|a| !recovery.iter().any(|(k, _)| k == a))) {
                    return fail("connection_recovery_alias_mismatch");
                }
            }
            // Equal revision may acknowledge only the exact current pair; recovery
            // can release its named fence after native has reconciled unchanged disk.
            if inner.revision == Some(request.store_revision) && affected.iter().any(|id| !same_binding(inner.entries.get(id), entries.get(id))) {
                for (id, _) in recovery {
                    if inner.fences.get(id).is_some_and(|f| f.effect == "preserve_active") {
                        Self::invalidate(inner, id);
                    }
                }
                return fail("connection_snapshot_revision_conflict");
            }
        } else if !recovery.is_empty() {
            return fail("connection_recovery_fence_mismatch");
        }

        // Install after the entire inventory and alias map pass validation.
        inner.entries = entries;
        inner.defaults = defaults;
        inner.epoch = Some(request.store_epoch.clone());
        inner.revision = Some(request.store_revision);
        if inner.inventory.as_ref().is_some_and(|i| revision(&i["storeRevision"]).unwrap_or(0) < request.store_revision) {
            Self::retire_inventory(inner);
        }
        for (id, (mutation_id, mutation_effect)) in recovery {
            let binding = inner.entries.get(id);
            let legacy_default = binding.is_some_and(|b| inner.defaults.get(b.provider()).map(String::as_str) == Some(id.as_str()));
            let terminal = Terminal {
                connection_id: id.clone(),
                digest: digest(&json!({"binding": binding.map(|b| b.value.clone()), "legacyDefault": legacy_default})),
                activation_id: binding.map(|b| b.activation_id().to_owned()),
                effect: mutation_effect.clone(),
                removed: false,
            };
            inner.terminals.set(mutation_id, terminal);
            inner.fences.delete(id);
        }
        Self::notify_revocations(inner);
        Self::notify_new_run(inner);
        json!({"ok": true, "incarnationId": self.incarnation, "storeEpoch": inner.epoch, "storeRevision": inner.revision, "state": "ready"})
    }

    fn fence(&self, inner: &mut Inner, request: FenceReq) -> Value {
        if inner.terminals.iter().any(|(_, t)| t.connection_id == request.connection_id && t.removed) {
            return fail("connection_instance_removed");
        }
        let effect = request.effect.clone().unwrap_or_else(|| "revoke_active".into());
        if inner.terminals.contains(&request.mutation_id) {
            return fail("connection_mutation_terminal");
        }
        let current = inner.entries.get(&request.connection_id).map(|b| b.activation_id().to_owned());
        if current != request.expected_activation_id {
            return fail("connection_activation_conflict");
        }
        if effect == "preserve_active" && current.is_none() {
            return fail("connection_preserve_execution_mismatch");
        }
        let existing = inner.fences.get(&request.connection_id);
        if existing.is_some_and(|e| e.mutation_id != request.mutation_id || e.expected_activation_id != request.expected_activation_id || e.effect != effect) {
            return fail("connection_mutation_pending");
        }
        if inner.fences.iter().any(|(id, f)| *id != request.connection_id && f.mutation_id == request.mutation_id) {
            return fail("connection_mutation_conflict");
        }
        if existing.is_none() {
            inner.fences.set(&request.connection_id, Fence { mutation_id: request.mutation_id.clone(), expected_activation_id: request.expected_activation_id.clone(), effect: effect.clone(), revoked: false });
            Self::retire_inventory(inner);
        }
        if effect == "revoke_active" {
            Self::invalidate(inner, &request.connection_id);
        }
        Self::notify_new_run(inner);
        let mut answer = json!({"ok": true, "incarnationId": self.incarnation, "storeEpoch": inner.epoch, "connectionId": request.connection_id, "mutationId": request.mutation_id, "state": "fenced"});
        answer.as_object_mut().unwrap().extend(effect_frame(&effect));
        answer
    }

    fn publish(&self, inner: &mut Inner, request: Publish) -> Value {
        if request.provider_id == CLOUD && request.legacy_default {
            return fail("connection_legacy_alias_invalid");
        }
        let effect = request.effect.clone().unwrap_or_else(|| "revoke_active".into());
        let fence = inner.fences.get(&request.connection_id).cloned();
        let reject = |inner: &mut Inner, reason: &str| {
            if fence.as_ref().is_some_and(|f| f.mutation_id == request.mutation_id && f.effect == "preserve_active") {
                Self::invalidate(inner, &request.connection_id);
            }
            fail(reason)
        };
        let candidate = json!({"connectionId": request.connection_id, "providerId": request.provider_id, "activation": request.activation, "credentialValue": request.credential_value, "runConfig": request.run_config});
        let binding = Binding::parse(&candidate);
        let epoch = inner.epoch.clone().unwrap_or_default();
        let Some(binding) = binding.filter(|_| request.activation["storeEpoch"] == epoch.as_str()) else { return reject(inner, "connection_publication_pair_invalid") };
        let identity = digest(&json!({"binding": binding.value, "legacyDefault": request.legacy_default}));
        let terminal = inner.terminals.get(&request.mutation_id).cloned();
        if let Some(terminal) = terminal {
            if fence.is_some() || terminal.connection_id != request.connection_id || terminal.digest != identity || terminal.effect != effect || !same_binding(inner.entries.get(&request.connection_id), Some(&binding)) {
                return fail("connection_mutation_conflict");
            }
        } else {
            if request.store_revision <= inner.revision.unwrap_or(0) {
                return reject(inner, "connection_publication_stale");
            }
            let Some(fence) = fence.clone().filter(|f| f.mutation_id == request.mutation_id) else { return fail("connection_fence_required") };
            if fence.effect != effect {
                return reject(inner, "connection_publication_effect_mismatch");
            }
            let previous = inner.entries.get(&request.connection_id).cloned();
            if effect == "preserve_active" && !same_execution(previous.as_ref(), Some(&binding)) {
                return reject(inner, "connection_preserve_execution_mismatch");
            }
            if previous.as_ref().is_some_and(|p| p.provider() != request.provider_id) {
                return reject(inner, "connection_provider_mismatch");
            }
            if Some(binding.activation_id()) == fence.expected_activation_id.as_deref()
                || revision(&binding.activation()["configRevision"]) != Some(previous.as_ref().map_or(0, |p| revision(&p.activation()["configRevision"]).unwrap_or(0)) + 1)
            {
                return reject(inner, "connection_activation_conflict");
            }
            let old_default = inner.defaults.get(&request.provider_id).cloned();
            if (request.legacy_default && old_default.as_ref().is_some_and(|d| *d != request.connection_id)) || (!request.legacy_default && old_default.as_deref() == Some(request.connection_id.as_str())) {
                return reject(inner, "connection_legacy_alias_invalid");
            }
            inner.entries.set(&request.connection_id, binding.clone());
            if request.legacy_default {
                inner.defaults.insert(request.provider_id.clone(), request.connection_id.clone());
            }
            // A newly stored default retires that provider's ambient-env runs.
            if request.legacy_default && old_default.is_none() {
                Self::notify_revocations(inner);
            }
            inner.revision = Some(request.store_revision);
            if inner.inventory.as_ref().is_some_and(|i| revision(&i["storeRevision"]).unwrap_or(0) < request.store_revision) {
                Self::retire_inventory(inner);
            }
            inner.terminals.set(&request.mutation_id, Terminal { connection_id: request.connection_id.clone(), digest: identity, activation_id: Some(binding.activation_id().to_owned()), effect: effect.clone(), removed: false });
            inner.fences.delete(&request.connection_id);
        }
        Self::notify_new_run(inner);
        let mut answer = json!({"ok": true, "incarnationId": self.incarnation, "storeEpoch": inner.epoch, "connectionId": request.connection_id, "mutationId": request.mutation_id,
            "activationId": binding.activation_id(), "state": "ready"});
        answer.as_object_mut().unwrap().extend(effect_frame(&effect));
        answer
    }

    fn remove(&self, inner: &mut Inner, request: Remove) -> Value {
        let identity = digest(&request.intent);
        let terminal = inner.terminals.get(&request.mutation_id).cloned();
        let current = inner.entries.get(&request.connection_id).cloned();
        let fence = inner.fences.get(&request.connection_id).cloned();
        if let Some(terminal) = terminal {
            if !terminal.removed || terminal.connection_id != request.connection_id || terminal.digest != identity || current.is_some() || fence.is_some() {
                return fail("connection_mutation_conflict");
            }
        } else {
            if request.store_revision < inner.revision.unwrap_or(0) {
                return fail("connection_publication_stale");
            }
            let Some(fence) = fence.filter(|f| f.mutation_id == request.mutation_id && f.effect == "revoke_active" && f.expected_activation_id == request.expected_activation_id) else {
                return fail("connection_fence_required");
            };
            let _ = fence;
            if current.as_ref().map(|c| c.activation_id().to_owned()) != request.expected_activation_id {
                return fail("connection_activation_conflict");
            }
            if current.as_ref().is_some_and(|c| c.provider() != request.provider_id) {
                return fail("connection_provider_mismatch");
            }
            let old_default = inner.defaults.get(&request.provider_id).cloned();
            let invalid = if request.legacy_default { old_default.as_ref().is_some_and(|d| *d != request.connection_id) } else { old_default.as_deref() == Some(request.connection_id.as_str()) };
            if invalid {
                return fail("connection_legacy_alias_invalid");
            }
            inner.entries.delete(&request.connection_id);
            if old_default.as_deref() == Some(request.connection_id.as_str()) {
                inner.defaults.remove(&request.provider_id);
            }
            inner.revision = Some(request.store_revision);
            Self::retire_inventory(inner);
            inner.terminals.set(&request.mutation_id, Terminal { connection_id: request.connection_id.clone(), digest: identity, activation_id: None, effect: "revoke_active".into(), removed: true });
            inner.fences.delete(&request.connection_id);
        }
        Self::notify_revocations(inner);
        Self::notify_new_run(inner);
        json!({"ok": true, "incarnationId": self.incarnation, "storeEpoch": inner.epoch, "storeRevision": inner.revision, "connectionId": request.connection_id, "mutationId": request.mutation_id, "state": "removed"})
    }

    // ---- leases ---------------------------------------------------------

    /// `capture({connectionId, providerId})`: `Ok(None)` is the legacy ambient
    /// key (the caller reads its own environment); `Err` is Node's thrown code.
    pub fn capture(&self, connection_id: &str, provider_id: &str) -> Result<Option<RunLease>, LeaseError> {
        let inner = self.lock();
        if provider_id == CLOUD && !connection_id.starts_with("cvconn_") {
            return Err("connection_instance_unknown");
        }
        let alias = legacy_alias(provider_id);
        let is_alias = alias.as_deref() == Some(connection_id) || connection_id == format!("codevalanche-secret://{provider_id}") || connection_id == format!("secret://{provider_id}");
        let is_managed = connection_id.starts_with("cvconn_");
        if !is_managed && !is_alias {
            return Ok(None);
        }
        let Some(epoch) = inner.epoch.clone() else { return if is_managed { Err("connection_runtime_cold") } else { Ok(None) } };
        // A legacy alias with no stored default keeps 1.0.1's ambient env key
        // (null = caller reads its own env); a stored default always wins.
        if is_alias && !inner.defaults.contains_key(provider_id) {
            return Ok(None);
        }
        let id = if is_alias { inner.defaults.get(provider_id).cloned() } else { Some(connection_id.to_owned()) };
        let Some(id) = id.filter(|id| inner.entries.contains(id)) else { return Err("connection_instance_missing") };
        if inner.fences.contains(&id) {
            return Err("connection_mutation_pending");
        }
        let binding = inner.entries.get(&id).cloned().unwrap();
        if binding.provider() != provider_id {
            return Err("connection_provider_mismatch");
        }
        if binding.activation()["enabledForNewRuns"] != true {
            return Err("connection_disabled");
        }
        if binding.credential().is_none() {
            return Err("connection_credential_missing");
        }
        Ok(Some(RunLease(Arc::new(LeaseCore {
            authority: self.instance,
            connection_id: binding.id().to_owned(),
            provider_id: binding.provider().to_owned(),
            activation: binding.activation().clone(),
            epoch,
            generation: inner.generations.get(&id).copied().unwrap_or(0),
            binding,
        }))))
    }

    fn current_in(&self, inner: &Inner, lease: &RunLease) -> bool {
        let core = &lease.0;
        let fence = inner.fences.get(&core.connection_id);
        core.authority == self.instance
            && inner.epoch.as_deref() == Some(core.epoch.as_str())
            && core.generation == inner.generations.get(&core.connection_id).copied().unwrap_or(0)
            && fence.is_none_or(|f| f.effect == "preserve_active" && !f.revoked)
            && same_execution(Some(&core.binding), inner.entries.get(&core.connection_id))
    }
    fn eligible_in(&self, inner: &Inner, lease: &RunLease) -> bool {
        self.current_in(inner, lease) && !inner.fences.contains(&lease.0.connection_id) && inner.entries.get(&lease.0.connection_id).is_some_and(|b| b.activation()["enabledForNewRuns"] == true)
    }
    fn ambient_in(inner: &Inner, provider_id: Option<&str>) -> bool {
        match provider_id {
            Some(provider_id) => !inner.defaults.contains_key(provider_id),
            None => inner.epoch.is_none(),
        }
    }
    pub fn is_current(&self, lease: &RunLease) -> bool {
        self.current_in(&self.lock(), lease)
    }
    pub fn is_eligible_for_new_run(&self, lease: &RunLease) -> bool {
        self.eligible_in(&self.lock(), lease)
    }
    /// An ambient (no-lease) legacy run stays current until native stores a
    /// default for its provider.
    pub fn is_ambient_current(&self, provider_id: Option<&str>) -> bool {
        Self::ambient_in(&self.lock(), provider_id)
    }
    pub fn has_native_snapshot(&self) -> bool {
        self.lock().epoch.is_some()
    }

    fn notify_new_run(inner: &mut Inner) {
        // `self` is not needed to judge eligibility: the lease carries its
        // authority, and the inner state is the one being judged.
        let mut keep = Vec::new();
        for registration in std::mem::take(&mut inner.new_run) {
            let eligible = match &registration.lease {
                Some(lease) => Self::eligible_lease(inner, lease),
                None => Self::ambient_in(inner, registration.ambient.as_deref()),
            };
            if eligible {
                keep.push(registration);
            } else {
                inner.fired.push(registration.listener);
            }
        }
        inner.new_run = keep;
    }
    fn notify_revocations(inner: &mut Inner) {
        let mut keep = Vec::new();
        for registration in std::mem::take(&mut inner.revocations) {
            let stale = match &registration.lease {
                Some(lease) => !Self::current_lease(inner, lease),
                None => !Self::ambient_in(inner, registration.ambient.as_deref()),
            };
            if stale {
                inner.fired.push(registration.listener);
            } else {
                keep.push(registration);
            }
        }
        inner.revocations = keep;
    }
    fn current_lease(inner: &Inner, lease: &RunLease) -> bool {
        let core = &lease.0;
        inner.epoch.as_deref() == Some(core.epoch.as_str())
            && core.generation == inner.generations.get(&core.connection_id).copied().unwrap_or(0)
            && inner.fences.get(&core.connection_id).is_none_or(|f| f.effect == "preserve_active" && !f.revoked)
            && same_execution(Some(&core.binding), inner.entries.get(&core.connection_id))
    }
    fn eligible_lease(inner: &Inner, lease: &RunLease) -> bool {
        Self::current_lease(inner, lease) && !inner.fences.contains(&lease.0.connection_id) && inner.entries.get(&lease.0.connection_id).is_some_and(|b| b.activation()["enabledForNewRuns"] == true)
    }
    fn invalidate(inner: &mut Inner, connection_id: &str) {
        let Some(fence) = inner.fences.get(connection_id).cloned() else { return };
        if fence.revoked {
            return;
        }
        inner.fences.set(connection_id, Fence { revoked: true, ..fence });
        *inner.generations.entry(connection_id.to_owned()).or_insert(0) += 1;
        Self::notify_revocations(inner);
        Self::notify_new_run(inner);
    }
    fn invalidate_malformed(&self, inner: &mut Inner, value: &Value) {
        let Some(raw) = value.as_object() else { return };
        if raw.get("incarnationId").and_then(Value::as_str) != Some(self.incarnation.as_str()) || raw.get("storeEpoch").and_then(Value::as_str) != inner.epoch.as_deref() || inner.epoch.is_none() {
            return;
        }
        if raw.get("operation") == Some(&json!("publish")) && raw.get("connectionId").is_some_and(Value::is_string) {
            let id = raw["connectionId"].as_str().unwrap();
            if inner.fences.get(id).is_some_and(|f| Some(&Value::String(f.mutation_id.clone())) == raw.get("mutationId") && f.effect == "preserve_active") {
                Self::invalidate(inner, id);
            }
        } else if raw.get("operation") == Some(&json!("snapshot")) {
            if let Some(recovery) = raw.get("recovery").and_then(Value::as_object) {
                for (id, record) in recovery {
                    let mutation = record.as_object().map_or(record, |o| o.get("mutationId").unwrap_or(&Value::Null));
                    if inner.fences.get(id).is_some_and(|f| mutation.as_str() == Some(f.mutation_id.as_str()) && f.effect == "preserve_active") {
                        Self::invalidate(inner, id);
                    }
                }
            }
        }
    }

    /// Internal cancellation only: `listener` runs once when the lease (or,
    /// with none, the provider's ambient key) stops being current. Dropping
    /// the returned guard (or calling `dispose`) withdraws it.
    pub fn on_revocation(&self, lease: Option<&RunLease>, listener: Listener, ambient_provider: Option<&str>) -> Disposer {
        let mut inner = self.lock();
        let stale = match lease {
            Some(lease) => !self.current_in(&inner, lease),
            None => !Self::ambient_in(&inner, ambient_provider),
        };
        if stale {
            drop(inner);
            Self::call(vec![listener]);
            return Disposer::none();
        }
        let id = self.next_registration.fetch_add(1, Ordering::Relaxed);
        inner.revocations.push(Registration { id, lease: lease.cloned(), listener, ambient: ambient_provider.map(str::to_owned) });
        Disposer::registered(&self.inner, id, false)
    }
    /// One-shot loss of eligibility while a new native turn is still preparing.
    pub fn on_new_run_eligibility_change(&self, lease: Option<&RunLease>, listener: Listener, ambient_provider: Option<&str>) -> Disposer {
        let mut inner = self.lock();
        let lost = match lease {
            Some(lease) => !self.eligible_in(&inner, lease),
            None => !Self::ambient_in(&inner, ambient_provider),
        };
        if lost {
            drop(inner);
            Self::call(vec![listener]);
            return Disposer::none();
        }
        let id = self.next_registration.fetch_add(1, Ordering::Relaxed);
        inner.new_run.push(Registration { id, lease: lease.cloned(), listener, ambient: ambient_provider.map(str::to_owned) });
        Disposer::registered(&self.inner, id, true)
    }

    /// `readCredential`: the key for the launch environment of the run holding
    /// the lease. Never put it in a log, a journal or an error.
    pub fn read_credential(&self, lease: &RunLease) -> Result<String, LeaseError> {
        if lease.0.authority != self.instance {
            return Err("connection_run_lease_invalid");
        }
        if !self.is_current(lease) {
            return Err("connection_run_lease_stale");
        }
        lease.0.binding.credential().map(str::to_owned).ok_or("connection_credential_missing")
    }
    /// `readRunConfig`: the endpoint the lease's connection was configured with.
    pub fn read_run_config(&self, lease: &RunLease) -> Result<Value, LeaseError> {
        if lease.0.authority != self.instance {
            return Err("connection_run_lease_invalid");
        }
        if !self.is_current(lease) {
            return Err("connection_run_lease_stale");
        }
        Ok(lease.0.binding.value["runConfig"].clone())
    }

    /// Cache identity for legacy default aliases only; no key bytes or display metadata.
    pub fn models_authority_key(&self) -> Option<String> {
        let inner = self.lock();
        let epoch = inner.epoch.as_ref()?;
        let mut defaults: Vec<(&String, &String)> = inner.defaults.iter().collect();
        defaults.sort_by(|a, b| a.0.cmp(b.0));
        let rows: Vec<Value> = defaults
            .into_iter()
            .map(|(provider_id, connection_id)| {
                let binding = inner.entries.get(connection_id);
                json!({"providerId": provider_id, "connectionId": connection_id, "generation": inner.generations.get(connection_id).copied().unwrap_or(0),
                    "credentialRef": binding.map_or(Value::Null, |b| b.activation()["credentialRef"].clone()),
                    "enabled": binding.is_some_and(|b| b.activation()["enabledForNewRuns"] == true),
                    "policyId": binding.map_or(Value::Null, |b| b.activation()["policyId"].clone()),
                    "policyRevision": binding.map_or(Value::Null, |b| b.activation()["policyRevision"].clone())})
            })
            .collect();
        Some(digest(&json!({"epoch": epoch, "defaults": rows})))
    }

    /// `publicState()`: the descriptive runtime metadata the state vectors read.
    pub fn public_state(&self, observed_at: &str) -> Value {
        let inner = self.lock();
        let rows: Vec<Value> = inner
            .entries
            .iter()
            .map(|(_, binding)| json!({"connectionId": binding.id(), "providerId": binding.provider(), "activation": binding.activation(), "mutationPending": inner.fences.contains(binding.id())}))
            .collect();
        let snapshot = json!({"initialized": inner.epoch.is_some(), "storeEpoch": inner.epoch, "storeRevision": inner.revision, "connections": rows});
        let revision = inner.revision.unwrap_or(0);
        let connections: Vec<Value> = rows
            .iter()
            .map(|row| {
                let mut out = row.clone();
                out["stateVector"] = crate::connection_state_vector::binding_vector(row, revision, observed_at, "current", Some(&snapshot)).unwrap_or(Value::Null);
                out
            })
            .collect();
        json!({"initialized": snapshot["initialized"], "storeEpoch": snapshot["storeEpoch"], "storeRevision": snapshot["storeRevision"], "connections": connections})
    }
}

/// Withdraws a registration (also on drop).
pub struct Disposer {
    target: Option<(std::sync::Weak<Mutex<Inner>>, u64, bool)>,
}
impl Disposer {
    fn none() -> Self {
        Self { target: None }
    }
    fn registered(inner: &Arc<Mutex<Inner>>, id: u64, new_run: bool) -> Self {
        Self { target: Some((Arc::downgrade(inner), id, new_run)) }
    }
    pub fn dispose(mut self) {
        self.release();
    }
    fn release(&mut self) {
        let Some((inner, id, new_run)) = self.target.take() else { return };
        let Some(inner) = inner.upgrade() else { return };
        let mut inner = inner.lock().unwrap_or_else(|e| e.into_inner());
        if new_run {
            inner.new_run.retain(|r| r.id != id);
        } else {
            inner.revocations.retain(|r| r.id != id);
        }
    }
}
impl Drop for Disposer {
    fn drop(&mut self) {
        self.release();
    }
}
