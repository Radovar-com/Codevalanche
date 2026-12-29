//! `CodevalancheConnectionsRuntimeAuthority` of `codevalancheConnectionsRuntimeBindings.ts`:
//! the in-memory cache of the shell's atomic connection publication (challenge,
//! inventory, snapshot, fence, publish, remove, status) and the run leases cut
//! from it. It is a cache, never a second credential store: a credential value
//! lives only in a binding and in a lease read, and no answer carries one.
use super::ojson::{Ob, J, W};
use super::schema::*;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, sync::Mutex};

pub type Listener = Box<dyn FnOnce() + Send>;

#[derive(Clone)]
struct Fence {
    mutation_id: String,
    expected_activation_id: Option<String>,
    effect: Effect,
    revoked: bool,
}
#[derive(Clone)]
struct Terminal {
    connection_id: String,
    digest: String,
    activation_id: Option<String>,
    effect: Effect,
    removed: bool,
}
struct LeaseValue {
    binding: Binding,
    epoch: String,
    generation: u64,
}
/// A run lease: the identity and public activation of the binding it was cut
/// from. It carries no credential; `read_credential` hands that out.
#[derive(Clone, Debug)]
pub struct Lease {
    id: u64,
    pub connection_id: String,
    pub provider_id: &'static str,
    pub activation: Activation,
}
struct Registration {
    id: u64,
    lease: Option<u64>,
    ambient: Option<&'static str>,
    listener: Option<Listener>,
}

/// A `Map` that keeps first-insertion position when a key is set again.
struct OMap<V>(Vec<(String, V)>);
impl<V> OMap<V> {
    fn new() -> Self {
        Self(Vec::new())
    }
    fn get(&self, key: &str) -> Option<&V> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    fn has(&self, key: &str) -> bool {
        self.0.iter().any(|(k, _)| k == key)
    }
    fn set(&mut self, key: String, value: V) {
        match self.0.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = value,
            None => self.0.push((key, value)),
        }
    }
    fn delete(&mut self, key: &str) {
        self.0.retain(|(k, _)| k != key);
    }
    fn len(&self) -> usize {
        self.0.len()
    }
    fn keys(&self) -> Vec<String> {
        self.0.iter().map(|(k, _)| k.clone()).collect()
    }
}

// canonical(): sorted keys, JSON.stringify scalars.
fn canonical(value: &J, out: &mut String) {
    match value {
        J::Null => out.push_str("null"),
        J::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        J::Num(n) => out.push_str(&if n.fract() == 0.0 && n.abs() < 1e15 { format!("{}", *n as i64) } else { format!("{n}") }),
        J::Str(s) => super::ojson::write_string(out, s),
        J::Arr(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical(item, out);
            }
            out.push(']');
        }
        J::Obj(entries) => {
            let mut sorted: Vec<&(String, J)> = entries.iter().collect();
            sorted.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
            out.push('{');
            for (i, (k, v)) in sorted.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                super::ojson::write_string(out, k);
                out.push(':');
                canonical(v, out);
            }
            out.push('}');
        }
    }
}
pub fn digest(value: &J) -> String {
    let mut text = String::new();
    canonical(value, &mut text);
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}
fn s(value: &str) -> J {
    J::Str(value.to_owned())
}
fn num(value: u64) -> J {
    J::Num(value as f64)
}
fn credential_ref_j(a: &Activation) -> J {
    a.credential_ref.as_ref().map_or(J::Null, |r| {
        J::Obj(vec![("credentialId".into(), s(&r.credential_id)), ("version".into(), s(&r.version))])
    })
}
pub fn activation_j(a: &Activation) -> J {
    J::Obj(vec![
        ("activationId".into(), s(&a.activation_id)),
        ("connectionId".into(), s(&a.connection_id)),
        ("configRevision".into(), num(a.config_revision)),
        ("credentialRef".into(), credential_ref_j(a)),
        ("storeEpoch".into(), s(&a.store_epoch)),
        ("policyId".into(), s(POLICY_ID)),
        ("policyRevision".into(), num(1)),
        ("enabledForNewRuns".into(), J::Bool(a.enabled_for_new_runs)),
    ])
}
pub fn run_config_j(c: &RunConfig) -> J {
    match c {
        RunConfig::Empty => J::Obj(vec![]),
        RunConfig::Cloud(base) => J::Obj(vec![("baseUrl".into(), s(base)), ("protocol".into(), s("chat_completions"))]),
    }
}
fn binding_j(b: &Binding) -> J {
    J::Obj(vec![
        ("connectionId".into(), s(&b.connection_id)),
        ("providerId".into(), s(b.provider_id)),
        ("activation".into(), activation_j(&b.activation)),
        ("credentialValue".into(), b.credential_value.as_deref().map_or(J::Null, s)),
        ("runConfig".into(), run_config_j(&b.run_config)),
    ])
}
fn same_binding(a: Option<&Binding>, b: Option<&Binding>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => digest(&binding_j(a)) == digest(&binding_j(b)),
        (None, None) => true,
        _ => false,
    }
}
fn execution_j(b: &Binding) -> J {
    J::Obj(vec![
        ("connectionId".into(), s(&b.connection_id)),
        ("providerId".into(), s(b.provider_id)),
        ("credentialValue".into(), b.credential_value.as_deref().map_or(J::Null, s)),
        ("credentialRef".into(), credential_ref_j(&b.activation)),
        ("storeEpoch".into(), s(&b.activation.store_epoch)),
        ("policyId".into(), s(POLICY_ID)),
        ("policyRevision".into(), num(1)),
        ("runConfig".into(), run_config_j(&b.run_config)),
    ])
}
fn same_execution(a: Option<&Binding>, b: Option<&Binding>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => digest(&execution_j(a)) == digest(&execution_j(b)),
        (None, None) => true,
        _ => false,
    }
}

fn ok() -> Ob {
    Ob::new().with("ok", W::Bool(true))
}
fn fail(reason: &str) -> Ob {
    Ob::new().with("ok", W::Bool(false)).with("reason", reason.into())
}
fn is_ok(answer: &Ob) -> bool {
    answer.0.first().is_some_and(|(_, v)| *v == W::Bool(true))
}
fn effect_frame(answer: Ob, effect: Effect) -> Ob {
    if effect == Effect::Preserve { answer.with("mutationEffect", "preserve_active".into()) } else { answer }
}

/// Provider -> the id 1.0.1's ambient key was known by, or none.
fn legacy_alias(provider: &str) -> Option<&'static str> {
    Some(match provider {
        "anthropic" => "c0aeda03cc1cfd302a6993d3b99caa40",
        "openai" => "542beec81be2ea5dcbec7f7e8fdb3a69",
        "gemini" => "d13a5ea86b1e61280dd42a69cfbf2c1f",
        "deepseek" => "c3e834cd656bf68af5ddfde734af086e",
        "grok" => "d55f77064ca16f0c7b4769d91dc5d3eb",
        "zai" => "7848482257896e5030dca73391e7fa03",
        "moonshot" => "876862b94d0b15f381243a8b901634b3",
        "meta" => "e902e4459047e8b2a4a7ab9d69623836",
        "openrouter" => "68bbc36f591efc194ce31d8b77942e52",
        _ => return None,
    })
}
pub fn legacy_alias_table() -> Vec<(&'static str, Option<&'static str>)> {
    PROVIDERS.iter().map(|p| (*p, if *p == CLOUD { None } else { legacy_alias(p) })).collect()
}

struct Inner {
    epoch: Option<String>,
    revision: Option<u64>,
    inventory: Option<Inventory>,
    inventory_stale: bool,
    entries: OMap<Binding>,
    defaults: BTreeMap<&'static str, String>,
    fences: OMap<Fence>,
    terminals: OMap<Terminal>,
    leases: BTreeMap<u64, LeaseValue>,
    generations: BTreeMap<String, u64>,
    revocations: Vec<Registration>,
    eligibility: Vec<Registration>,
    next_id: u64,
    pending: Vec<Listener>,
}

pub struct RuntimeAuthority {
    incarnation: String,
    inner: Mutex<Inner>,
    retire_models: Mutex<Option<std::sync::Arc<dyn Fn() + Send + Sync>>>,
}

/// What the route answers: the status and the body `NextResponse.json` writes.
pub struct Published {
    pub status: u16,
    pub body: String,
}

impl Default for RuntimeAuthority {
    fn default() -> Self {
        Self::new()
    }
}
impl RuntimeAuthority {
    pub fn new() -> Self {
        Self::with_incarnation(&uuid::Uuid::new_v4().to_string())
    }
    pub fn with_incarnation(id: &str) -> Self {
        Self {
            incarnation: id.to_owned(),
            inner: Mutex::new(Inner {
                epoch: None,
                revision: None,
                inventory: None,
                inventory_stale: false,
                entries: OMap::new(),
                defaults: BTreeMap::new(),
                fences: OMap::new(),
                terminals: OMap::new(),
                leases: BTreeMap::new(),
                generations: BTreeMap::new(),
                revocations: Vec::new(),
                eligibility: Vec::new(),
                next_id: 1,
                pending: Vec::new(),
            }),
            retire_models: Mutex::new(None),
        }
    }
    pub fn incarnation(&self) -> &str {
        &self.incarnation
    }
    /// Called when the legacy-default identity of the models route changed
    /// after the first hydration (`retireCodevalancheDesktopModelsRouteStaleAnswers`).
    pub fn on_models_authority_changed(&self, hook: std::sync::Arc<dyn Fn() + Send + Sync>) {
        *self.retire_models.lock().unwrap_or_else(|e| e.into_inner()) = Some(hook);
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn fire(&self, listeners: Vec<Listener>) {
        for listener in listeners {
            // A cancellation observer cannot roll back a publication or keep
            // another observer from being told.
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(listener));
        }
    }

    /// `apply(value)`: the answer object, keys in Node's order.
    pub fn apply(&self, value: &J) -> Ob {
        let (before, answer, listeners, after) = {
            let mut inner = self.lock();
            let before = inner.models_authority_key();
            let answer = inner.apply(&self.incarnation, value);
            let after = inner.models_authority_key();
            (before, answer, std::mem::take(&mut inner.pending), after)
        };
        self.fire(listeners);
        if before.is_some() && before != after {
            let hook = self.retire_models.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(hook) = hook {
                hook();
            }
        }
        answer
    }

    /// The route body for an already admitted request: the JSON text the
    /// shell-private caller sent. `Request.json()` failing is the same refusal
    /// as the schema failing, and has no effect.
    pub fn publish_bytes(&self, body: &[u8]) -> Published {
        let answer = match super::ojson::parse_request_body(body) {
            Some(value) => self.apply(&value),
            None => fail("connection_publication_invalid"),
        };
        let status = if is_ok(&answer) { 200 } else { 400 };
        Published { status, body: answer.to_json() }
    }

    pub fn public_inventory(&self) -> (&'static str, Option<Inventory>) {
        let inner = self.lock();
        let state = if inner.inventory.is_none() { "cold" } else if inner.inventory_stale { "stale" } else { "current" };
        (state, inner.inventory.clone())
    }
    pub fn has_native_snapshot(&self) -> bool {
        self.lock().epoch.is_some()
    }
    pub fn models_authority_key(&self) -> Option<String> {
        self.lock().models_authority_key()
    }
    pub fn is_ambient_current(&self, provider: Option<&str>) -> bool {
        self.lock().is_ambient_current(provider)
    }
    pub fn capture(&self, connection_id: &str, provider_id: &'static str) -> Result<Option<Lease>, &'static str> {
        self.lock().capture(connection_id, provider_id)
    }
    pub fn is_current(&self, lease: &Lease) -> bool {
        self.lock().is_current(lease)
    }
    pub fn is_eligible_for_new_run(&self, lease: &Lease) -> bool {
        self.lock().is_eligible(lease)
    }
    pub fn read_credential(&self, lease: &Lease) -> Result<String, &'static str> {
        let inner = self.lock();
        let value = inner.leases.get(&lease.id).ok_or("connection_run_lease_invalid")?;
        if !inner.is_current(lease) {
            return Err("connection_run_lease_stale");
        }
        value.binding.credential_value.clone().ok_or("connection_credential_missing")
    }
    pub fn read_run_config(&self, lease: &Lease) -> Result<RunConfig, &'static str> {
        let inner = self.lock();
        let value = inner.leases.get(&lease.id).ok_or("connection_run_lease_invalid")?;
        if !inner.is_current(lease) {
            return Err("connection_run_lease_stale");
        }
        Ok(value.binding.run_config.clone())
    }
    /// One-shot notice that a lease (or an ambient run) stopped being current.
    /// Returns the registration to drop; a listener already due runs now.
    pub fn on_revocation(&self, lease: Option<&Lease>, listener: Listener, ambient: Option<&'static str>) -> u64 {
        self.register(lease, listener, ambient, true)
    }
    pub fn on_new_run_eligibility_change(&self, lease: Option<&Lease>, listener: Listener, ambient: Option<&'static str>) -> u64 {
        self.register(lease, listener, ambient, false)
    }
    fn register(&self, lease: Option<&Lease>, listener: Listener, ambient: Option<&'static str>, revocation: bool) -> u64 {
        let (due, id) = {
            let mut inner = self.lock();
            let lost = match lease {
                Some(l) => if revocation { !inner.is_current(l) } else { !inner.is_eligible(l) },
                None => !inner.is_ambient_current(ambient),
            };
            if lost {
                (Some(listener), 0)
            } else {
                let id = inner.next_id;
                inner.next_id += 1;
                let registration = Registration { id, lease: lease.map(|l| l.id), ambient, listener: Some(listener) };
                if revocation { inner.revocations.push(registration) } else { inner.eligibility.push(registration) }
                (None, id)
            }
        };
        if let Some(listener) = due {
            self.fire(vec![listener]);
        }
        id
    }
    pub fn dispose(&self, registration: u64) {
        let mut inner = self.lock();
        inner.revocations.retain(|r| r.id != registration);
        inner.eligibility.retain(|r| r.id != registration);
    }
}

impl Inner {
    fn is_ambient_current(&self, provider: Option<&str>) -> bool {
        match provider {
            Some(p) => !self.defaults.contains_key(p),
            None => self.epoch.is_none(),
        }
    }
    fn generation(&self, id: &str) -> u64 {
        self.generations.get(id).copied().unwrap_or(0)
    }
    fn is_current(&self, lease: &Lease) -> bool {
        let Some(value) = self.leases.get(&lease.id) else { return false };
        let fence = self.fences.get(&lease.connection_id);
        self.epoch.as_deref() == Some(value.epoch.as_str())
            && value.generation == self.generation(&lease.connection_id)
            && fence.is_none_or(|f| f.effect == Effect::Preserve && !f.revoked)
            && same_execution(Some(&value.binding), self.entries.get(&lease.connection_id))
    }
    fn is_eligible(&self, lease: &Lease) -> bool {
        self.is_current(lease)
            && !self.fences.has(&lease.connection_id)
            && self.entries.get(&lease.connection_id).is_some_and(|b| b.activation.enabled_for_new_runs)
    }
    fn models_authority_key(&self) -> Option<String> {
        let epoch = self.epoch.as_ref()?;
        let defaults = self
            .defaults
            .iter()
            .map(|(provider, id)| {
                let binding = self.entries.get(id);
                J::Obj(vec![
                    ("providerId".into(), s(provider)),
                    ("connectionId".into(), s(id)),
                    ("generation".into(), num(self.generation(id))),
                    ("credentialRef".into(), binding.map_or(J::Null, |b| credential_ref_j(&b.activation))),
                    ("enabled".into(), J::Bool(binding.is_some_and(|b| b.activation.enabled_for_new_runs))),
                    ("policyId".into(), binding.map_or(J::Null, |_| s(POLICY_ID))),
                    ("policyRevision".into(), binding.map_or(J::Null, |_| num(1))),
                ])
            })
            .collect();
        Some(digest(&J::Obj(vec![("epoch".into(), s(epoch)), ("defaults".into(), J::Arr(defaults))])))
    }

    fn notify(&mut self, revocations: bool) {
        let registrations = std::mem::take(if revocations { &mut self.revocations } else { &mut self.eligibility });
        let mut kept = Vec::new();
        for mut registration in registrations {
            let satisfied = match registration.lease {
                Some(id) => match self.lease_view(id) {
                    Some(lease) => if revocations { self.is_current(&lease) } else { self.is_eligible(&lease) },
                    None => false,
                },
                None => self.is_ambient_current(registration.ambient),
            };
            if satisfied {
                kept.push(registration);
            } else if let Some(listener) = registration.listener.take() {
                self.pending.push(listener);
            }
        }
        if revocations { self.revocations = kept } else { self.eligibility = kept }
    }
    fn lease_view(&self, id: u64) -> Option<Lease> {
        let value = self.leases.get(&id)?;
        Some(Lease { id, connection_id: value.binding.connection_id.clone(), provider_id: value.binding.provider_id, activation: value.binding.activation.clone() })
    }
    fn notify_revocations(&mut self) {
        self.notify(true);
    }
    fn notify_eligibility(&mut self) {
        self.notify(false);
    }
    fn retire_inventory(&mut self) {
        if self.inventory.is_some() {
            self.inventory_stale = true;
        }
    }
    fn invalidate(&mut self, id: &str) {
        let Some(fence) = self.fences.get(id).cloned() else { return };
        if fence.revoked {
            return;
        }
        self.fences.set(id.to_owned(), Fence { revoked: true, ..fence });
        let next = self.generation(id) + 1;
        self.generations.insert(id.to_owned(), next);
        self.notify_revocations();
        self.notify_eligibility();
    }
    fn invalidate_recovery(&mut self, recovery: impl IntoIterator<Item = (String, Option<String>)>) {
        for (id, mutation) in recovery {
            if self.fences.get(&id).is_some_and(|f| Some(&f.mutation_id) == mutation.as_ref() && f.effect == Effect::Preserve) {
                self.invalidate(&id);
            }
        }
    }
    fn invalidate_malformed(&mut self, incarnation: &str, raw: &J) {
        if !matches!(raw, J::Obj(_)) || raw.get("incarnationId").and_then(J::as_str) != Some(incarnation) {
            return;
        }
        // `raw.storeEpoch !== this.#epoch`; a cold authority never matches.
        let Some(epoch) = self.epoch.clone() else { return };
        if raw.get("storeEpoch").and_then(J::as_str) != Some(epoch.as_str()) {
            return;
        }
        match raw.get("operation").and_then(J::as_str) {
            Some("publish") => {
                if let Some(id) = raw.get("connectionId").and_then(J::as_str) {
                    if self.fences.get(id).is_some_and(|f| raw.get("mutationId").and_then(J::as_str) == Some(f.mutation_id.as_str()) && f.effect == Effect::Preserve) {
                        self.invalidate(id);
                    }
                }
            }
            Some("snapshot") => {
                if let Some(recovery @ J::Obj(_)) = raw.get("recovery") {
                    let rows: Vec<(String, Option<String>)> = recovery
                        .entries()
                        .into_iter()
                        .map(|(id, record)| {
                            let mutation = match record {
                                J::Obj(_) => record.get("mutationId").and_then(J::as_str).map(str::to_owned),
                                J::Str(m) => Some(m.clone()),
                                _ => None,
                            };
                            (id.to_owned(), mutation)
                        })
                        .collect();
                    self.invalidate_recovery(rows);
                }
            }
            _ => {}
        }
    }

    fn apply(&mut self, incarnation: &str, value: &J) -> Ob {
        let Some(request) = parse_request(value) else {
            self.invalidate_malformed(incarnation, value);
            return fail("connection_publication_invalid");
        };
        let mismatch = |id: &str| id != incarnation;
        match request {
            Request::Challenge => ok().with("incarnationId", incarnation.into()),
            Request::Inventory { incarnation: i, inventory } => if mismatch(&i) { fail("connection_incarnation_mismatch") } else { self.publish_inventory(incarnation, inventory) },
            Request::Status { incarnation: i, connection_id } => if mismatch(&i) { fail("connection_incarnation_mismatch") } else { self.status(incarnation, &connection_id) },
            Request::Snapshot { incarnation: i, epoch, revision, legacy_defaults, connections, recovery } => {
                if mismatch(&i) {
                    return fail("connection_incarnation_mismatch");
                }
                let rows = recovery.unwrap_or_default();
                let answer = self.snapshot(incarnation, &epoch, revision, &legacy_defaults, connections, rows.clone());
                if !is_ok(&answer) && self.epoch.as_deref() == Some(epoch.as_str()) {
                    self.invalidate_recovery(rows.into_iter().map(|(id, r)| (id, Some(r.mutation_id))));
                }
                answer
            }
            Request::Fence { incarnation: i, epoch, connection_id, mutation_id, expected_activation_id, effect } => {
                if mismatch(&i) {
                    return fail("connection_incarnation_mismatch");
                }
                if let Some(refusal) = self.store_refusal(&epoch) {
                    return refusal;
                }
                self.fence(incarnation, &connection_id, &mutation_id, expected_activation_id, effect.unwrap_or(Effect::Revoke))
            }
            Request::Remove { incarnation: i, epoch, revision, connection_id, provider_id, mutation_id, expected_activation_id, legacy_default } => {
                if mismatch(&i) {
                    return fail("connection_incarnation_mismatch");
                }
                if let Some(refusal) = self.store_refusal(&epoch) {
                    return refusal;
                }
                self.remove(incarnation, revision, &connection_id, provider_id, &mutation_id, expected_activation_id, legacy_default)
            }
            Request::Publish { incarnation: i, epoch, revision, mutation_id, legacy_default, effect, connection_id, provider_id, activation, credential_value, run_config } => {
                if mismatch(&i) {
                    return fail("connection_incarnation_mismatch");
                }
                if let Some(refusal) = self.store_refusal(&epoch) {
                    return refusal;
                }
                self.publish(incarnation, revision, &mutation_id, legacy_default, effect.unwrap_or(Effect::Revoke), connection_id, provider_id, activation, credential_value, run_config)
            }
        }
    }
    fn store_refusal(&self, epoch: &str) -> Option<Ob> {
        match self.epoch.as_deref() {
            None => Some(fail("connection_runtime_cold")),
            Some(current) if current != epoch => Some(fail("connection_store_epoch_mismatch")),
            _ => None,
        }
    }

    fn publish_inventory(&mut self, incarnation: &str, snapshot: Inventory) -> Ob {
        let previous = self.inventory.clone();
        if self.epoch.as_ref().is_some_and(|e| *e != snapshot.store_epoch)
            || previous.as_ref().is_some_and(|p| snapshot.store_epoch != p.store_epoch)
        {
            return fail("connection_store_epoch_mismatch");
        }
        if self.revision.is_some_and(|r| snapshot.store_revision < r)
            || previous.as_ref().is_some_and(|p| snapshot.metadata_revision < p.metadata_revision || snapshot.store_revision < p.store_revision)
        {
            return fail("connection_inventory_stale");
        }
        if let Some(p) = &previous {
            if snapshot.metadata_revision == p.metadata_revision && digest(&snapshot.to_j()) != digest(&p.to_j()) {
                return fail("connection_inventory_revision_conflict");
            }
        }
        let answer = ok()
            .with("incarnationId", incarnation.into())
            .with("storeEpoch", snapshot.store_epoch.as_str().into())
            .with("storeRevision", W::U(snapshot.store_revision))
            .with("metadataRevision", W::U(snapshot.metadata_revision))
            .with("state", "current".into());
        self.inventory = Some(snapshot);
        self.inventory_stale = self.fences.len() > 0;
        answer
    }

    fn status(&self, incarnation: &str, connection_id: &str) -> Ob {
        let binding = self.entries.get(connection_id);
        let fence = self.fences.get(connection_id);
        let terminal = self.terminals.0.iter().find(|(_, t)| {
            t.connection_id == connection_id
                && ((t.removed && binding.is_none())
                    || binding.is_some_and(|b| t.activation_id.as_deref() == Some(b.activation.activation_id.as_str())))
        });
        let mutation_id = fence.map(|f| f.mutation_id.clone()).or_else(|| terminal.map(|(m, _)| m.clone()));
        let state = if self.epoch.is_none() {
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
        let effect = fence.map(|f| f.effect).or_else(|| terminal.map(|(_, t)| t.effect)).unwrap_or(Effect::Revoke);
        effect_frame(
            ok().with("incarnationId", incarnation.into())
                .with("storeEpoch", self.epoch.as_deref().into())
                .with("storeRevision", self.revision.map_or(W::Null, W::U))
                .with("connectionId", connection_id.into())
                .with("mutationId", mutation_id.as_deref().into())
                .with("activationId", binding.map(|b| b.activation.activation_id.as_str()).into())
                .with("state", state.into()),
            effect,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn snapshot(&mut self, incarnation: &str, epoch: &str, revision: u64, legacy_defaults: &[(String, String)], connections: Vec<Binding>, recovery: Vec<(String, Recovery)>) -> Ob {
        if self.inventory.as_ref().is_some_and(|i| epoch != i.store_epoch) {
            return fail("connection_store_epoch_mismatch");
        }
        if self.epoch.is_none() && self.inventory.as_ref().is_some_and(|i| revision < i.store_revision) {
            return fail("connection_snapshot_stale");
        }
        if self.epoch.as_deref().is_some_and(|e| epoch != e) {
            return fail("connection_store_epoch_mismatch");
        }
        if self.revision.is_some_and(|r| revision < r) {
            return fail("connection_snapshot_stale");
        }
        let mut entries: OMap<Binding> = OMap::new();
        for binding in connections {
            if entries.has(&binding.connection_id) || binding.activation.store_epoch != epoch {
                return fail("connection_snapshot_invalid");
            }
            entries.set(binding.connection_id.clone(), binding);
        }
        let mut defaults: BTreeMap<&'static str, String> = BTreeMap::new();
        for (provider_key, connection) in legacy_defaults {
            let valid = provider_key != CLOUD
                && PROVIDERS.contains(&provider_key.as_str())
                && entries.get(connection).is_some_and(|b| b.provider_id == provider_key);
            if !valid {
                return fail("connection_legacy_alias_invalid");
            }
            let provider = PROVIDERS.iter().find(|p| **p == provider_key).copied().unwrap_or("");
            defaults.insert(provider, connection.clone());
        }
        let recovering = |id: &str| recovery.iter().find(|(k, _)| k == id).map(|(_, r)| r.clone());
        if self.epoch.is_some() {
            let mut affected: Vec<String> = Vec::new();
            for id in self.entries.keys().into_iter().chain(entries.keys()).chain(recovery.iter().map(|(k, _)| k.clone())) {
                if !affected.contains(&id) {
                    affected.push(id);
                }
            }
            for id in &affected {
                if let Some(record) = recovering(id) {
                    let fence = self.fences.get(id).cloned();
                    let draft_tombstone = fence.as_ref().is_some_and(|f| f.expected_activation_id.is_none())
                        && !self.entries.has(id)
                        && !entries.has(id);
                    if fence.as_ref().map(|f| f.mutation_id.as_str()) != Some(record.mutation_id.as_str())
                        || (!entries.has(id) && !draft_tombstone)
                    {
                        return fail("connection_recovery_fence_mismatch");
                    }
                    let fence = fence.expect("matched above");
                    if fence.effect != record.effect {
                        self.invalidate(id);
                        return fail("connection_recovery_effect_mismatch");
                    }
                    let before = self.entries.get(id).cloned();
                    let after = entries.get(id);
                    if record.effect == Effect::Preserve && !same_execution(before.as_ref(), after) {
                        self.invalidate(id);
                        return fail("connection_preserve_execution_mismatch");
                    }
                    if let Some(after) = after {
                        if !same_binding(before.as_ref(), Some(after))
                            && (after.provider_id != before.as_ref().map_or(after.provider_id, |b| b.provider_id)
                                || before.as_ref().is_some_and(|b| after.activation.activation_id == b.activation.activation_id)
                                || after.activation.config_revision != before.as_ref().map_or(0, |b| b.activation.config_revision) + 1)
                        {
                            if record.effect == Effect::Preserve {
                                self.invalidate(id);
                            }
                            return fail("connection_recovery_pair_invalid");
                        }
                    }
                } else if !same_binding(self.entries.get(id), entries.get(id)) {
                    return fail("connection_recovery_required");
                }
            }
            for provider in PROVIDERS {
                let before = self.defaults.get(provider);
                let after = defaults.get(provider);
                if before != after && (before.is_some() || after.is_none_or(|a| recovering(a).is_none())) {
                    return fail("connection_recovery_alias_mismatch");
                }
            }
            if self.revision == Some(revision)
                && affected.iter().any(|id| !same_binding(self.entries.get(id), entries.get(id)))
            {
                for (id, _) in &recovery {
                    if self.fences.get(id).is_some_and(|f| f.effect == Effect::Preserve) {
                        self.invalidate(id);
                    }
                }
                return fail("connection_snapshot_revision_conflict");
            }
        } else if !recovery.is_empty() {
            return fail("connection_recovery_fence_mismatch");
        }

        self.entries = entries;
        self.defaults = defaults;
        self.epoch = Some(epoch.to_owned());
        self.revision = Some(revision);
        if self.inventory.as_ref().is_some_and(|i| i.store_revision < revision) {
            self.retire_inventory();
        }
        for (id, record) in &recovery {
            let binding = self.entries.get(id);
            let legacy_default = binding.is_some_and(|b| self.defaults.get(b.provider_id).is_some_and(|d| d == id));
            let identity = J::Obj(vec![
                ("binding".into(), binding.map_or(J::Null, binding_j)),
                ("legacyDefault".into(), J::Bool(legacy_default)),
            ]);
            let terminal = Terminal {
                connection_id: id.clone(),
                digest: digest(&identity),
                activation_id: binding.map(|b| b.activation.activation_id.clone()),
                effect: record.effect,
                removed: false,
            };
            self.terminals.set(record.mutation_id.clone(), terminal);
            self.fences.delete(id);
        }
        self.notify_revocations();
        self.notify_eligibility();
        ok().with("incarnationId", incarnation.into())
            .with("storeEpoch", epoch.into())
            .with("storeRevision", W::U(revision))
            .with("state", "ready".into())
    }

    fn fence(&mut self, incarnation: &str, connection_id: &str, mutation_id: &str, expected: Option<String>, effect: Effect) -> Ob {
        if self.terminals.0.iter().any(|(_, t)| t.connection_id == connection_id && t.removed) {
            return fail("connection_instance_removed");
        }
        if self.terminals.has(mutation_id) {
            return fail("connection_mutation_terminal");
        }
        let current = self.entries.get(connection_id).map(|b| b.activation.activation_id.clone());
        if current != expected {
            return fail("connection_activation_conflict");
        }
        if effect == Effect::Preserve && current.is_none() {
            return fail("connection_preserve_execution_mismatch");
        }
        let existing = self.fences.get(connection_id).cloned();
        if existing.as_ref().is_some_and(|f| f.mutation_id != mutation_id || f.expected_activation_id != expected || f.effect != effect) {
            return fail("connection_mutation_pending");
        }
        if self.fences.0.iter().any(|(id, f)| id != connection_id && f.mutation_id == mutation_id) {
            return fail("connection_mutation_conflict");
        }
        if existing.is_none() {
            self.fences.set(connection_id.to_owned(), Fence { mutation_id: mutation_id.to_owned(), expected_activation_id: expected, effect, revoked: false });
            self.retire_inventory();
        }
        if effect == Effect::Revoke {
            self.invalidate(connection_id);
        }
        self.notify_eligibility();
        effect_frame(
            ok().with("incarnationId", incarnation.into())
                .with("storeEpoch", self.epoch.as_deref().into())
                .with("connectionId", connection_id.into())
                .with("mutationId", mutation_id.into())
                .with("state", "fenced".into()),
            effect,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn publish(&mut self, incarnation: &str, revision: u64, mutation_id: &str, legacy_default: bool, effect: Effect, connection_id: String, provider_id: &'static str, activation: Activation, credential_value: Option<String>, run_config: RunConfig) -> Ob {
        if provider_id == CLOUD && legacy_default {
            return fail("connection_legacy_alias_invalid");
        }
        let fence = self.fences.get(&connection_id).cloned();
        macro_rules! reject {
            ($reason:expr) => {{
                if fence.as_ref().is_some_and(|f| f.mutation_id == mutation_id && f.effect == Effect::Preserve) {
                    self.invalidate(&connection_id);
                }
                return fail($reason);
            }};
        }
        let epoch = self.epoch.clone().unwrap_or_default();
        let binding = make_binding(connection_id.clone(), provider_id, activation.clone(), credential_value, run_config);
        let Some(binding) = binding.filter(|_| activation.store_epoch == epoch) else { reject!("connection_publication_pair_invalid") };
        let identity = digest(&J::Obj(vec![("binding".into(), binding_j(&binding)), ("legacyDefault".into(), J::Bool(legacy_default))]));
        if let Some(terminal) = self.terminals.get(mutation_id).cloned() {
            if fence.is_some()
                || terminal.connection_id != connection_id
                || terminal.digest != identity
                || terminal.effect != effect
                || !same_binding(self.entries.get(&connection_id), Some(&binding))
            {
                return fail("connection_mutation_conflict");
            }
        } else {
            if revision <= self.revision.unwrap_or(0) {
                reject!("connection_publication_stale");
            }
            let Some(fence_ref) = fence.as_ref().filter(|f| f.mutation_id == mutation_id) else { return fail("connection_fence_required") };
            if fence_ref.effect != effect {
                reject!("connection_publication_effect_mismatch");
            }
            let previous = self.entries.get(&connection_id).cloned();
            if effect == Effect::Preserve && !same_execution(previous.as_ref(), Some(&binding)) {
                reject!("connection_preserve_execution_mismatch");
            }
            if previous.as_ref().is_some_and(|p| p.provider_id != provider_id) {
                reject!("connection_provider_mismatch");
            }
            if fence_ref.expected_activation_id.as_deref() == Some(activation.activation_id.as_str())
                || activation.config_revision != previous.as_ref().map_or(0, |p| p.activation.config_revision) + 1
            {
                reject!("connection_activation_conflict");
            }
            let old_default = self.defaults.get(provider_id).cloned();
            if (legacy_default && old_default.as_ref().is_some_and(|d| *d != connection_id))
                || (!legacy_default && old_default.as_ref() == Some(&connection_id))
            {
                reject!("connection_legacy_alias_invalid");
            }
            self.entries.set(connection_id.clone(), binding.clone());
            if legacy_default {
                self.defaults.insert(provider_id, connection_id.clone());
            }
            if legacy_default && old_default.is_none() {
                self.notify_revocations();
            }
            self.revision = Some(revision);
            if self.inventory.as_ref().is_some_and(|i| i.store_revision < revision) {
                self.retire_inventory();
            }
            self.terminals.set(
                mutation_id.to_owned(),
                Terminal { connection_id: connection_id.clone(), digest: identity, activation_id: Some(binding.activation.activation_id.clone()), effect, removed: false },
            );
            self.fences.delete(&connection_id);
        }
        self.notify_eligibility();
        effect_frame(
            ok().with("incarnationId", incarnation.into())
                .with("storeEpoch", self.epoch.as_deref().into())
                .with("connectionId", connection_id.as_str().into())
                .with("mutationId", mutation_id.into())
                .with("activationId", binding.activation.activation_id.as_str().into())
                .with("state", "ready".into()),
            effect,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn remove(&mut self, incarnation: &str, revision: u64, connection_id: &str, provider_id: &'static str, mutation_id: &str, expected: Option<String>, legacy_default: bool) -> Ob {
        let intent = J::Obj(vec![
            ("connectionId".into(), s(connection_id)),
            ("providerId".into(), s(provider_id)),
            ("mutationId".into(), s(mutation_id)),
            ("expectedActivationId".into(), expected.as_deref().map_or(J::Null, s)),
            ("legacyDefault".into(), J::Bool(legacy_default)),
        ]);
        let identity = digest(&intent);
        let terminal = self.terminals.get(mutation_id).cloned();
        let current = self.entries.get(connection_id).cloned();
        let fence = self.fences.get(connection_id).cloned();
        if let Some(terminal) = terminal {
            if !terminal.removed || terminal.connection_id != connection_id || terminal.digest != identity || current.is_some() || fence.is_some() {
                return fail("connection_mutation_conflict");
            }
        } else {
            if revision < self.revision.unwrap_or(0) {
                return fail("connection_publication_stale");
            }
            if !fence.as_ref().is_some_and(|f| f.mutation_id == mutation_id && f.effect == Effect::Revoke && f.expected_activation_id == expected) {
                return fail("connection_fence_required");
            }
            if current.as_ref().map(|c| c.activation.activation_id.clone()) != expected {
                return fail("connection_activation_conflict");
            }
            if current.as_ref().is_some_and(|c| c.provider_id != provider_id) {
                return fail("connection_provider_mismatch");
            }
            let old_default = self.defaults.get(provider_id).cloned();
            let bad = if legacy_default { old_default.as_ref().is_some_and(|d| d != connection_id) } else { old_default.as_deref() == Some(connection_id) };
            if bad {
                return fail("connection_legacy_alias_invalid");
            }
            self.entries.delete(connection_id);
            if old_default.as_deref() == Some(connection_id) {
                self.defaults.remove(provider_id);
            }
            self.revision = Some(revision);
            self.retire_inventory();
            self.terminals.set(
                mutation_id.to_owned(),
                Terminal { connection_id: connection_id.to_owned(), digest: identity, activation_id: None, effect: Effect::Revoke, removed: true },
            );
            self.fences.delete(connection_id);
        }
        self.notify_revocations();
        self.notify_eligibility();
        ok().with("incarnationId", incarnation.into())
            .with("storeEpoch", self.epoch.as_deref().into())
            .with("storeRevision", self.revision.map_or(W::Null, W::U))
            .with("connectionId", connection_id.into())
            .with("mutationId", mutation_id.into())
            .with("state", "removed".into())
    }

    fn capture(&mut self, connection_id: &str, provider_id: &'static str) -> Result<Option<Lease>, &'static str> {
        if provider_id == CLOUD && !connection_id.starts_with("cvconn_") {
            return Err("connection_instance_unknown");
        }
        let is_alias = legacy_alias(provider_id).is_some_and(|a| a == connection_id)
            || connection_id == format!("codevalanche-secret://{provider_id}")
            || connection_id == format!("secret://{provider_id}");
        let is_managed = connection_id.starts_with("cvconn_");
        if !is_managed && !is_alias {
            return Ok(None);
        }
        let Some(epoch) = self.epoch.clone() else {
            return if is_managed { Err("connection_runtime_cold") } else { Ok(None) };
        };
        if is_alias && !self.defaults.contains_key(provider_id) {
            return Ok(None);
        }
        let id = if is_alias { self.defaults.get(provider_id).cloned() } else { Some(connection_id.to_owned()) };
        let Some(id) = id.filter(|id| self.entries.has(id)) else { return Err("connection_instance_missing") };
        if self.fences.has(&id) {
            return Err("connection_mutation_pending");
        }
        let binding = self.entries.get(&id).expect("checked").clone();
        if binding.provider_id != provider_id {
            return Err("connection_provider_mismatch");
        }
        if !binding.activation.enabled_for_new_runs {
            return Err("connection_disabled");
        }
        if binding.credential_value.is_none() {
            return Err("connection_credential_missing");
        }
        let lease_id = self.next_id;
        self.next_id += 1;
        let lease = Lease { id: lease_id, connection_id: binding.connection_id.clone(), provider_id: binding.provider_id, activation: binding.activation.clone() };
        let generation = self.generation(&id);
        self.leases.insert(lease_id, LeaseValue { binding, epoch, generation });
        Ok(Some(lease))
    }
}
