//! The scoped slice of the provider catalog resource
//! (`codevalancheDesktopProviderCatalogScopedObservations.ts`): the receipts of
//! connection verifications, bound to the exact scope they were asked in.
//!
//! One authority per connection, replaced by a newer ticket and retired by an
//! owner's retirement; an operation runs on its own thread and only the
//! authority that began it may record its outcome. It owns no catalog and no
//! credential: the value it keeps is whatever the caller's probe returned.
use std::{
    collections::HashMap,
    sync::{Arc, Condvar, Mutex, MutexGuard},
    time::Duration,
};

/// `CodevalancheDesktopProviderCatalogExplicitScope.context`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopeContext {
    pub route_id: String,
    pub method_id: String,
    pub environment_id: String,
    pub account_id: Option<String>,
    pub selection_id: Option<String>,
    pub scope_id: String,
}
/// `CodevalancheDesktopProviderCatalogExplicitScope`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExplicitScope {
    pub connection_id: String,
    pub config_revision: Option<u64>,
    pub credential_ref: Option<(String, String)>,
    pub activation_id: Option<String>,
    pub store_epoch: String,
    pub runtime_revision: String,
    pub policy_id: String,
    pub policy_revision: u64,
    pub context: ScopeContext,
}

/// A model the catalog facet saw (`CodevalancheDesktopScopedCatalogModel`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CatalogModel {
    pub id: String,
    pub source: Option<&'static str>,
}
/// The process-wide resource both observation routes record into.
pub type Catalog = Observations<Vec<CatalogModel>>;

fn text(value: &str) -> String {
    serde_json::to_string(value).expect("a string serialises")
}
fn optional_text(value: &Option<String>) -> String {
    value.as_deref().map_or_else(|| "null".to_owned(), text)
}
fn optional_number(value: Option<u64>) -> String {
    value.map_or_else(|| "null".to_owned(), |n| n.to_string())
}
impl ExplicitScope {
    /// `JSON.stringify(scope)`: the key of an authority and the preimage of its generation.
    pub fn key(&self) -> String {
        let credential = match &self.credential_ref {
            None => "null".to_owned(),
            Some((id, version)) => format!("{{\"credentialId\":{},\"version\":{}}}", text(id), text(version)),
        };
        format!(
            "{{\"connectionId\":{},\"configRevision\":{},\"credentialRef\":{},\"activationId\":{},\"storeEpoch\":{},\"runtimeRevision\":{},\"policyId\":{},\"policyRevision\":{},\"context\":{{\"routeId\":{},\"methodId\":{},\"environmentId\":{},\"accountId\":{},\"selectionId\":{},\"scopeId\":{}}}}}",
            text(&self.connection_id),
            optional_number(self.config_revision),
            credential,
            optional_text(&self.activation_id),
            text(&self.store_epoch),
            text(&self.runtime_revision),
            text(&self.policy_id),
            self.policy_revision,
            text(&self.context.route_id),
            text(&self.context.method_id),
            text(&self.context.environment_id),
            optional_text(&self.context.account_id),
            optional_text(&self.context.selection_id),
            text(&self.context.scope_id),
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Intent {
    Verify,
    Defer,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    Network,
    Inference,
}
impl Effect {
    pub fn name(self) -> &'static str {
        match self {
            Self::Network => "network",
            Self::Inference => "inference",
        }
    }
}
#[derive(Clone, Debug)]
pub struct VerificationRequest {
    pub intent: Intent,
    pub facet: &'static str,
    pub potentially_billable: bool,
    pub effects: Vec<Effect>,
}
/// `CodevalancheDesktopCatalogVerificationReceipt`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub state: &'static str,
    pub facet: Option<&'static str>,
    pub effects: Vec<Effect>,
    pub observed_at_ms: Option<i64>,
}
impl Receipt {
    fn untested() -> Self {
        Self { state: "untested", facet: None, effects: Vec::new(), observed_at_ms: None }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Verified,
    Failed,
    Inconclusive,
}
/// What a probe returned (`CodevalancheDesktopScopedCatalogProbeResult`).
pub enum Probed<T> {
    Complete(T),
    Partial(Option<T>),
    FacetOnly,
}
pub struct Produced<T> {
    pub probed: Probed<T>,
    pub outcome: Option<Outcome>,
}
/// A probe that threw: nothing it said is kept.
pub type Production<T> = Result<Produced<T>, ()>;

/// `CodevalancheDesktopScopedProviderCatalogEntry`.
#[derive(Clone, Debug)]
pub struct Entry<T> {
    pub provider_id: String,
    pub authority_generation: String,
    pub explicit_scope: ExplicitScope,
    pub state: &'static str,
    pub value: Option<T>,
    pub error: Option<&'static str>,
    pub observed_at_ms: Option<i64>,
    pub observation_generation: u64,
    pub verification: Receipt,
}

/// What names an authority when it is read.
#[derive(Clone, Debug)]
pub struct Binding {
    pub provider_id: String,
    pub authority_generation: String,
    pub explicit_scope: ExplicitScope,
}

struct Authority<T> {
    binding: Binding,
    scope_key: String,
    ticket: u64,
    token: u64,
    known: Option<(T, i64)>,
    failure: Option<&'static str>,
    partial: bool,
    verification: Receipt,
}
struct Flight {
    token: u64,
    scope_key: String,
    provider_id: String,
    facet_only: bool,
    done: Arc<(Mutex<bool>, Condvar)>,
}
struct Inner<T> {
    active: HashMap<String, Authority<T>>,
    latest_ticket: HashMap<String, u64>,
    retired_through: HashMap<String, u64>,
    in_flight: HashMap<String, Flight>,
    next_token: u64,
    generation: u64,
}
pub struct Observations<T> {
    ttl_ms: i64,
    budget_ms: i64,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    inner: Arc<Mutex<Inner<T>>>,
}
impl<T> Clone for Observations<T> {
    fn clone(&self) -> Self {
        Self { ttl_ms: self.ttl_ms, budget_ms: self.budget_ms, now: self.now.clone(), inner: self.inner.clone() }
    }
}

fn lock<T>(inner: &Mutex<T>) -> MutexGuard<'_, T> {
    inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}
fn exact<T>(authority: Option<&Authority<T>>, binding: &Binding, key: &str) -> bool {
    authority.is_some_and(|a| {
        a.binding.provider_id == binding.provider_id
            && a.binding.authority_generation == binding.authority_generation
            && a.scope_key == key
    })
}

/// Everything one resolution is asked, copied before anything yields.
pub struct Resolution {
    pub binding: Binding,
    pub ticket: u64,
    pub budget_ms: Option<i64>,
    pub refresh: bool,
    pub verification: Option<VerificationRequest>,
    pub facet_only: bool,
}

impl<T: Clone + Send + 'static> Observations<T> {
    pub fn new(ttl_ms: i64, budget_ms: i64, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self {
            ttl_ms,
            budget_ms,
            now,
            inner: Arc::new(Mutex::new(Inner {
                active: HashMap::new(),
                latest_ticket: HashMap::new(),
                retired_through: HashMap::new(),
                in_flight: HashMap::new(),
                next_token: 0,
                generation: 0,
            })),
        }
    }

    fn begin_locked(inner: &mut Inner<T>, binding: &Binding, ticket: u64) -> bool {
        let id = binding.explicit_scope.connection_id.clone();
        if ticket <= inner.retired_through.get(&id).copied().unwrap_or(0) {
            return false;
        }
        let latest = inner.latest_ticket.get(&id).copied().unwrap_or(0);
        if ticket < latest {
            return false;
        }
        let key = binding.explicit_scope.key();
        let current = inner.active.get(&id);
        if ticket == latest {
            return exact(current, binding, &key) && current.is_some_and(|c| c.ticket == ticket);
        }
        let same = exact(current, binding, &key);
        let (known, failure, partial) = match current {
            Some(c) if same => (c.known.clone(), c.failure, c.partial),
            _ => (None, None, false),
        };
        inner.latest_ticket.insert(id.clone(), ticket);
        inner.next_token += 1;
        let token = inner.next_token;
        inner.active.insert(
            id,
            Authority {
                binding: binding.clone(),
                scope_key: key,
                ticket,
                token,
                known,
                failure,
                partial,
                verification: Receipt::untested(),
            },
        );
        inner.generation += 1;
        true
    }

    /// `beginScopedObservation`: claim a ticket before anything yields.
    pub fn begin(&self, binding: &Binding, ticket: u64) -> bool {
        Self::begin_locked(&mut lock(&self.inner), binding, ticket)
    }

    fn publish_locked(&self, inner: &Inner<T>, binding: &Binding, expected_token: Option<i128>) -> Entry<T> {
        let key = binding.explicit_scope.key();
        let candidate = inner.active.get(&binding.explicit_scope.connection_id);
        let authority = candidate.filter(|c| {
            exact(Some(c), binding, &key) && expected_token.is_none_or(|token| i128::from(c.token) == token)
        });
        let known = authority.and_then(|a| a.known.as_ref());
        let error = authority.and_then(|a| a.failure);
        let pending = inner.in_flight.get(&binding.explicit_scope.connection_id);
        let checking = authority.is_some_and(|a| pending.is_some_and(|p| p.token == a.token && !p.facet_only));
        let state = if let Some((_, observed)) = known {
            if error.is_some() || authority.is_some_and(|a| a.partial) || checking || observed + self.ttl_ms <= (self.now)() {
                "stale"
            } else {
                "fresh"
            }
        } else if error.is_some() {
            "error"
        } else {
            "loading"
        };
        Entry {
            provider_id: binding.provider_id.clone(),
            authority_generation: binding.authority_generation.clone(),
            explicit_scope: binding.explicit_scope.clone(),
            state,
            value: known.map(|(value, _)| value.clone()),
            error,
            observed_at_ms: known.map(|(_, at)| *at),
            observation_generation: authority.map_or(0, |a| a.ticket),
            verification: authority.map_or_else(Receipt::untested, |a| a.verification.clone()),
        }
    }

    /// `readScoped`.
    pub fn read(&self, binding: &Binding) -> Entry<T> {
        self.publish_locked(&lock(&self.inner), binding, None)
    }

    /// `scopedSnapshot`.
    pub fn snapshot(&self) -> Vec<Entry<T>> {
        let inner = lock(&self.inner);
        inner.active.values().map(|a| self.publish_locked(&inner, &a.binding, None)).collect()
    }

    /// `retireScope`.
    pub fn retire(&self, connection_id: &str, ticket: u64) -> bool {
        let mut inner = lock(&self.inner);
        let latest = inner.latest_ticket.get(connection_id).copied().unwrap_or(0);
        if ticket == 0 || ticket < latest || ticket <= inner.retired_through.get(connection_id).copied().unwrap_or(0) {
            return false;
        }
        inner.latest_ticket.insert(connection_id.to_owned(), ticket);
        inner.retired_through.insert(connection_id.to_owned(), ticket);
        inner.active.remove(connection_id);
        inner.in_flight.remove(connection_id);
        inner.generation += 1;
        true
    }

    /// `resetScopedObservations`: every connection's tickets so far are spent.
    pub fn reset(&self) {
        let mut inner = lock(&self.inner);
        let spent: Vec<(String, u64)> = inner.latest_ticket.iter().map(|(id, ticket)| (id.clone(), *ticket)).collect();
        for (id, ticket) in spent {
            inner.retired_through.insert(id, ticket);
        }
        inner.active.clear();
        inner.in_flight.clear();
        inner.generation += 1;
    }

    pub fn generation(&self) -> u64 {
        lock(&self.inner).generation
    }

    /// Finish only this explicit verification's pending receipt. Replacing
    /// its private token makes a producer that ignores cancellation inert.
    pub fn finish_timed_out(&self, binding: &Binding, ticket: u64) -> Entry<T> {
        let connection = &binding.explicit_scope.connection_id;
        let key = binding.explicit_scope.key();
        let mut inner = lock(&self.inner);
        let pending = inner.active.get(connection).filter(|a| {
            a.ticket == ticket && exact(Some(a), binding, &key) && a.verification.state == "checking"
        }).map(|a| a.token);
        let mut finished = None;
        if let Some(token) = pending {
            let facet_only = inner.in_flight.get(connection).is_some_and(|flight| flight.token == token && flight.facet_only);
            inner.next_token += 1;
            let next_token = inner.next_token;
            let authority = inner.active.get_mut(connection).expect("exact pending authority");
            authority.token = next_token;
            if !facet_only { authority.failure = Some("provider_catalog_probe_failed"); }
            authority.verification.state = "failed";
            authority.verification.observed_at_ms = Some((self.now)());
            if inner.in_flight.get(connection).is_some_and(|flight| flight.token == token) {
                finished = inner.in_flight.remove(connection).map(|flight| flight.done);
            }
            inner.generation += 1;
        }
        let entry = self.publish_locked(&inner, binding, None);
        drop(inner);
        if let Some(done) = finished {
            let (flag, signal) = &*done;
            *lock(flag) = true;
            signal.notify_all();
        }
        entry
    }

    /// `settledScoped`: waits for the operation running for exactly this scope.
    pub fn settled(&self, binding: &Binding) {
        let key = binding.explicit_scope.key();
        let done = {
            let inner = lock(&self.inner);
            inner
                .in_flight
                .get(&binding.explicit_scope.connection_id)
                .filter(|p| p.provider_id == binding.provider_id && p.scope_key == key)
                .map(|p| p.done.clone())
        };
        if let Some(done) = done {
            let (flag, signal) = &*done;
            let mut finished = lock(flag);
            while !*finished {
                finished = signal.wait(finished).unwrap_or_else(|poisoned| poisoned.into_inner());
            }
        }
    }

    /// `resolveScoped`. `produce` runs once on its own thread unless this
    /// authority already has an operation running; the call waits for it for
    /// at most the budget (none at all for a budget of zero or less).
    pub fn resolve<F>(&self, input: Resolution, produce: F) -> Entry<T>
    where
        F: FnOnce() -> Production<T> + Send + 'static,
    {
        let binding = input.binding.clone();
        let connection = binding.explicit_scope.connection_id.clone();
        let (token, operation) = {
            let mut inner = lock(&self.inner);
            if !Self::begin_locked(&mut inner, &binding, input.ticket) {
                return self.publish_locked(&inner, &binding, Some(-1));
            }
            let (token, ticket) = {
                let a = inner.active.get(&connection).expect("just begun");
                (a.token, a.ticket)
            };
            let _ = ticket;
            let verification = input.verification.as_ref();
            if verification.is_some_and(|v| v.intent == Intent::Defer || (v.potentially_billable && v.intent != Intent::Verify)) {
                return self.publish_locked(&inner, &binding, Some(i128::from(token)));
            }
            let verifying = verification.is_some_and(|v| v.intent == Intent::Verify);
            {
                let a = inner.active.get(&connection).expect("just begun");
                let fresh = a.known.as_ref().is_some_and(|(_, at)| a.failure.is_none() && !a.partial && at + self.ttl_ms > (self.now)());
                if fresh && !input.refresh && !verifying {
                    return self.publish_locked(&inner, &binding, Some(i128::from(token)));
                }
            }
            let joined = inner.in_flight.get(&connection).filter(|p| p.token == token).map(|p| p.done.clone());
            let operation = match joined {
                Some(done) => done,
                None => {
                    if let Some(v) = verification.filter(|v| v.intent == Intent::Verify) {
                        let a = inner.active.get_mut(&connection).expect("just begun");
                        a.verification = Receipt {
                            state: "checking",
                            facet: Some(v.facet),
                            effects: v.effects.clone(),
                            observed_at_ms: None,
                        };
                    }
                    inner.generation += 1;
                    let done = Arc::new((Mutex::new(false), Condvar::new()));
                    let scope_key = inner.active.get(&connection).expect("just begun").scope_key.clone();
                    inner.in_flight.insert(
                        connection.clone(),
                        Flight {
                            token,
                            scope_key,
                            provider_id: binding.provider_id.clone(),
                            facet_only: input.facet_only,
                            done: done.clone(),
                        },
                    );
                    let this = self.clone();
                    let verification = input.verification.clone();
                    let facet_only = input.facet_only;
                    let finished = done.clone();
                    let connection = connection.clone();
                    std::thread::spawn(move || {
                        let produced = produce();
                        this.record(&connection, token, facet_only, verification.as_ref(), produced);
                        let mut inner = lock(&this.inner);
                        if inner.in_flight.get(&connection).is_some_and(|p| Arc::ptr_eq(&p.done, &finished)) {
                            inner.in_flight.remove(&connection);
                        }
                        drop(inner);
                        let (flag, signal) = &*finished;
                        *lock(flag) = true;
                        signal.notify_all();
                    });
                    done
                }
            };
            (token, operation)
        };
        let budget = input.budget_ms.unwrap_or(self.budget_ms);
        if budget > 0 {
            let (flag, signal) = &*operation;
            let mut finished = lock(flag);
            let deadline = std::time::Instant::now() + Duration::from_millis(budget as u64);
            while !*finished {
                let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) else { break };
                finished = signal.wait_timeout(finished, left).unwrap_or_else(|poisoned| poisoned.into_inner()).0;
            }
        }
        self.publish_locked(&lock(&self.inner), &binding, Some(i128::from(token)))
    }

    fn record(
        &self,
        connection: &str,
        token: u64,
        facet_only: bool,
        verification: Option<&VerificationRequest>,
        produced: Production<T>,
    ) {
        let mut inner = lock(&self.inner);
        let now = (self.now)();
        let verifying = verification.filter(|v| v.intent == Intent::Verify);
        let Some(authority) = inner.active.get_mut(connection).filter(|a| a.token == token) else { return };
        let applied = match produced {
            // `facetOnly` accepts a facet-only result and nothing else.
            Ok(Produced { probed, outcome }) if !(facet_only && !matches!(probed, Probed::FacetOnly)) => {
                match probed {
                    Probed::Complete(value) => {
                        authority.known = Some((value, now));
                        authority.partial = false;
                        authority.failure = None;
                    }
                    // Whatever a partial result carries is not kept: only a complete one is knowledge.
                    Probed::Partial(_) => {
                        authority.partial = true;
                        authority.failure = None;
                    }
                    Probed::FacetOnly => {}
                }
                if let Some(v) = verifying {
                    authority.verification = Receipt {
                        state: match outcome {
                            Some(Outcome::Verified) => "verified",
                            Some(Outcome::Failed) => "failed",
                            _ => "inconclusive",
                        },
                        facet: Some(v.facet),
                        effects: v.effects.clone(),
                        observed_at_ms: Some(now),
                    };
                }
                true
            }
            _ => false,
        };
        if !applied {
            // Never a vendor error, a key, a command line or process output.
            if !facet_only {
                authority.failure = Some("provider_catalog_probe_failed");
            }
            if let Some(v) = verifying {
                authority.verification = Receipt {
                    state: "failed",
                    facet: Some(v.facet),
                    effects: v.effects.clone(),
                    observed_at_ms: Some(now),
                };
            }
        }
        inner.generation += 1;
    }
}
