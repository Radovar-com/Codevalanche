//! Permission catalog projection over qualified native metadata probes.
//! This never calls model acquisition or reserves quota.
use crate::{AgentContext, AgentError, AgentResult};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub struct PermissionBinding {
    pub harness: String,
    pub binary_identity: String,
    pub credential_generation: String,
    pub workspace_scope: Option<String>,
    pub policy_revision: Option<String>,
}
impl PermissionBinding {
    fn verify(&self, current: &Self, mut checking: codevalanche_projects::answer_steps::Laps) -> AgentResult<()> {
        if self == current {
            return Ok(());
        }
        // Slow-answer traces may contain fixed step names only, never binding data.
        checking.lap(if self.binary_identity != current.binary_identity {
            "changed_binary"
        } else if self.credential_generation != current.credential_generation {
            "changed_account"
        } else if self.workspace_scope != current.workspace_scope {
            "changed_workspace"
        } else if self.policy_revision != current.policy_revision {
            "changed_policy"
        } else {
            "changed_harness"
        });
        Err(AgentError::new(503, "permission_binding_changed", "permission_binding_changed"))
    }
}
#[derive(Clone, Debug)]
pub struct PermissionProfile {
    pub id: String,
    pub description: Option<String>,
    pub allowed: bool,
}
pub struct PermissionSelection {
    pub harness_id: String,
    pub driver_id: String,
}
/// Lease is issued from the actual qualified program and account authority;
/// each operation is the native CLI's metadata probe, not a handler response.
/// Implementations enforce the discovery owner's stdout budget and deadline.
pub trait PermissionLease: Send + Sync {
    fn binding(&self) -> &PermissionBinding;
    fn assert_current(&self) -> AgentResult<()>;
    fn codex_profiles(
        &self,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<(Vec<PermissionProfile>, usize)>;
    fn codex_start_mode(
        &self,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Option<Value>>;
    fn claude_modes(
        &self,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Vec<String>>;
    fn gemini_modes(
        &self,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Vec<String>>;
}
pub trait PermissionFacts: Send + Sync {
    /// Ratify the exact model/harness pair against the native model registry.
    fn catalog_harness(
        &self,
        ctx: &AgentContext,
        model: &str,
        harness: &str,
    ) -> AgentResult<Option<PermissionSelection>>;
    /// Qualified metadata-only lease; MUST NOT reserve a model or invoke a provider.
    fn lease(
        &self,
        ctx: &AgentContext,
        harness: &str,
        driver: &str,
        connection: &str,
        workspace: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Arc<dyn PermissionLease>>;
    fn gemini_plan_enabled(&self, ctx: &AgentContext, workspace: &str) -> AgentResult<bool>;
    /// None means the installation is ready; Some is its observed refusal reason.
    fn zcode_installation(&self, ctx: &AgentContext) -> AgentResult<Option<String>>;
    /// Raw observed native starting mode; None means the harness did not report one.
    fn harness_mode(
        &self,
        ctx: &AgentContext,
        model: &str,
        harness: &str,
        connection: &str,
        workspace: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Option<Value>>;
}
struct Cached {
    until: Instant,
    payload: Value,
}
#[derive(PartialEq, Eq, Hash)]
enum Probe {
    Catalog,
    StartMode,
}
pub struct PermissionService {
    facts: Arc<dyn PermissionFacts>,
    cache: Mutex<HashMap<PermissionBinding, Cached>>,
    vocabulary: Mutex<HashMap<PermissionBinding, (Instant, Vec<String>)>>,
    modes: Mutex<HashMap<PermissionBinding, (Instant, Option<Value>)>>,
    flights: Mutex<HashMap<(PermissionBinding, Probe), Arc<Mutex<()>>>>,
    snapshots: Mutex<HashMap<String, Value>>,
    revalidations: Mutex<std::collections::HashSet<String>>,
    /// Claude's own start mode by `snapshots::mode_slot`: when it was read and
    /// what it said.
    reported: Mutex<HashMap<String, (Instant, Option<Value>)>>,
    reported_flights: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    reported_refreshes: Mutex<std::collections::HashSet<String>>,
}
/// How long Claude's reported start mode is answered without asking again.
const REPORTED_FRESH: Duration = Duration::from_secs(60);
#[path = "permission_codex.rs"]
mod codex;
pub use codex::CodexPermissionLease;

#[path = "permission_budget.rs"]
mod budget;
use budget::{check_budget, PROBE_BUDGET};
impl PermissionService {
    pub fn new(facts: Arc<dyn PermissionFacts>) -> Self {
        Self {
            facts,
            cache: Mutex::new(HashMap::new()),
            vocabulary: Mutex::new(HashMap::new()),
            modes: Mutex::new(HashMap::new()),
            flights: Mutex::new(HashMap::new()),
            snapshots: Mutex::new(HashMap::new()),
            revalidations: Mutex::new(std::collections::HashSet::new()),
            reported: Mutex::new(HashMap::new()),
            reported_flights: Mutex::new(HashMap::new()),
            reported_refreshes: Mutex::new(std::collections::HashSet::new()),
        }
    }
    fn flight(&self, binding: &PermissionBinding, probe: Probe) -> AgentResult<Arc<Mutex<()>>> {
        let key = (binding.clone(), probe);
        let mut flights = self.flights.lock().map_err(|_| {
            AgentError::new(
                503,
                "permission_cache_unavailable",
                "permission_cache_unavailable",
            )
        })?;
        if flights.len() >= 128 && !flights.contains_key(&key) {
            flights.retain(|_, value| Arc::strong_count(value) > 1);
            if flights.len() >= 128 {
                return Err(AgentError::new(
                    503,
                    "permission_discovery_busy",
                    "permission_discovery_busy",
                ));
            }
        }
        Ok(flights
            .entry(key)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone())
    }

    fn join<'a>(
        flight: &'a Mutex<()>,
        cancelled: &std::sync::atomic::AtomicBool,
        joined_until: Instant,
    ) -> AgentResult<std::sync::MutexGuard<'a, ()>> {
        loop {
            check_budget(cancelled, joined_until)?;
            match flight.try_lock() {
                Ok(guard) => return Ok(guard),
                Err(std::sync::TryLockError::WouldBlock) => {
                    std::thread::sleep(Duration::from_millis(5))
                }
                Err(_) => {
                    return Err(AgentError::new(
                        503,
                        "permission_cache_unavailable",
                        "permission_cache_unavailable",
                    ))
                }
            }
        }
    }

    pub fn catalog(
        &self,
        ctx: &AgentContext,
        request_lease: &dyn crate::http::RequestLease,
        model: &str,
        harness: &str,
        connection: &str,
        workspace: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Value> {
        request_lease.assert_current()?;
        let result = self.catalog_inner(
            ctx,
            request_lease,
            model,
            harness,
            connection,
            workspace,
            cancelled,
            deadline,
        );
        request_lease.assert_current()?;
        if result.is_err()
            && check_budget(cancelled, deadline).is_ok()
            && self
                .facts
                .catalog_harness(ctx, model, harness)
                .ok()
                .flatten()
                .is_some_and(|s| s.harness_id == "gemini-cli")
        {
            return Ok(
                json!({"ok":true,"harnessId":"gemini-cli","providerSupported":false,"profiles":[]}),
            );
        }
        result
    }
    fn catalog_inner(
        &self,
        ctx: &AgentContext,
        request_lease: &dyn crate::http::RequestLease,
        model: &str,
        harness: &str,
        connection: &str,
        workspace: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Value> {
        check_budget(cancelled, deadline)?;
        let selected = self.facts.catalog_harness(ctx, model, harness)?;
        let Some(selection) = selected else {
            return Ok(
                json!({"ok":true,"harnessId":harness,"providerSupported":false,"profiles":[]}),
            );
        };
        let selected = selection.harness_id;
        let connection = if selection.driver_id == "creator-local" {
            ""
        } else {
            connection
        };
        if selected == "zcode" {
            let reason = self.facts.zcode_installation(ctx)?;
            let profiles: Vec<Value> = if reason.is_none() {
                ["plan", "build", "edit", "yolo", "auto"]
                    .iter()
                    .map(|id| json!({"id":id,"description":null,"allowed":true}))
                    .collect()
            } else {
                Vec::new()
            };
            let mut value = json!({"ok":true,"harnessId":"zcode","providerSupported":reason.is_none(),"profiles":profiles});
            if let Some(reason) = reason {
                value["reason"] = json!(reason);
            }
            check_budget(cancelled, deadline)?;
            return Ok(value);
        }
        if !matches!(selected.as_str(), "codex" | "claude-code" | "gemini-cli") {
            return Err(AgentError::new(
                503,
                "permission_discovery_unavailable",
                "permission_discovery_unavailable",
            ));
        }
        let mut laps = codevalanche_projects::answer_steps::Laps::start();
        let lease = self.facts.lease(
            ctx,
            &selected,
            &selection.driver_id,
            connection,
            workspace,
            cancelled,
            deadline,
        )?;
        laps.lap("binding");
        let key = lease.binding().clone();
        if key.harness != selected
            || key.binary_identity.is_empty()
            || key.credential_generation.is_empty()
            || (selected == "codex" && key.workspace_scope.as_deref() != Some(workspace))
            || (selected != "codex"
                && (key.workspace_scope.is_some() || key.policy_revision.is_some()))
        {
            return Err(AgentError::new(
                503,
                "permission_binding_unavailable",
                "permission_binding_unavailable",
            ));
        }
        lease.assert_current()?;
        // Callers sharing an exact binding join one metadata probe.
        let flight = self.flight(&key, Probe::Catalog)?;
        // Ș5 FINAL-10: a caller joining a running probe waits for its answer.
        let joined_until = deadline + PROBE_BUDGET;
        let _flight = Self::join(&flight, cancelled, joined_until)?;
        lease.assert_current()?;
        laps.lap("join");
        // A cache hit and a fresh probe both owe a new, independently checked binding.
        let recheck = || -> AgentResult<Arc<dyn PermissionLease>> {
            let settle_cancelled = std::sync::atomic::AtomicBool::new(false);
            let checking = codevalanche_projects::answer_steps::Laps::start();
            let current = self.facts.lease(
                ctx,
                &selected,
                &selection.driver_id,
                connection,
                workspace,
                &settle_cancelled,
                Instant::now() + Duration::from_secs(5),
            )?;
            current.assert_current()?;
            key.verify(current.binding(), checking)?;
            Ok(current)
        };
        let cached = self
            .cache
            .lock()
            .map_err(|_| {
                AgentError::new(
                    503,
                    "permission_cache_unavailable",
                    "permission_cache_unavailable",
                )
            })?
            .get(&key)
            .filter(|e| e.until > Instant::now())
            .map(|e| e.payload.clone());
        if let Some(mut value) = cached {
            lease.assert_current()?;
            let _current = recheck()?;
            if selected == "gemini-cli" {
                filter_gemini(&mut value, self.facts.gemini_plan_enabled(ctx, workspace)?);
            }
            check_budget(cancelled, joined_until)?;
            request_lease.assert_current()?;
            self.remember(ctx, &selected, connection, workspace, &value);
            laps.lap("cached_check");
            return Ok(value);
        }
        request_lease.assert_current()?;
        // Ș5 FINAL-10: the CLI has its own budget; a page that left does not cut it off.
        let probe_cancelled = std::sync::atomic::AtomicBool::new(false);
        let (cancelled_caller, cancelled, deadline) = (cancelled, &probe_cancelled, Instant::now() + PROBE_BUDGET);
        let mut probe = codevalanche_projects::answer_steps::Laps::start();
        let mut vocabulary = None;
        let mut payload = match selected.as_str() {
            "codex" => {
                let (profiles, dropped) = lease.codex_profiles(cancelled, deadline)?;
                lease.assert_current()?;
                request_lease.assert_current()?;
                let rows: Vec<Value> = profiles
                    .iter()
                    .map(|p| json!({"id":p.id,"description":p.description,"allowed":p.allowed}))
                    .collect();
                vocabulary = Some(profiles);
                json!({"ok":true,"harnessId":"codex","providerSupported":true,"profiles":rows,"droppedEntryCount":dropped})
            }
            "claude-code" => {
                let modes = lease.claude_modes(cancelled, deadline)?;
                if modes.iter().map(String::len).sum::<usize>() > 64 * 1024 {
                    return Err(AgentError::new(
                        503,
                        "claude_permission_discovery_unavailable",
                        "claude_permission_discovery_unavailable",
                    ));
                }
                json!({"ok":true,"harnessId":"claude-code","providerSupported":true,"profiles":modes.iter().map(|id|json!({"id":id,"description":null,"allowed":true})).collect::<Vec<_>>()})
            }
            _ => {
                let modes = lease.gemini_modes(cancelled, deadline)?;
                if modes.iter().map(String::len).sum::<usize>() > 64 * 1024 {
                    return Err(AgentError::new(
                        503,
                        "gemini_permission_discovery_unavailable",
                        "gemini_permission_discovery_unavailable",
                    ));
                }
                json!({"ok":true,"harnessId":"gemini-cli","providerSupported":!modes.is_empty(),"profiles":modes.iter().map(|id|json!({"id":id,"description":null,"allowed":true})).collect::<Vec<_>>()})
            }
        };
        probe.lap("probe");
        lease.assert_current()?;
        // The probe has answered. A budget that ran out while it ran (a busy
        // boot, a slow first start of the CLI) no longer throws its catalogue
        // away: the binding is re-checked on a short budget of its own, the
        // answer is cached, and it is returned late rather than refused. Only
        // a caller that went away gets no answer, and the next one reads the
        // cache instead of repeating the same slow probe.
        let _current = recheck()?;
        probe.lap("recheck");
        request_lease.assert_current()?;
        // A rejected probe must not populate even the cross-workspace vocabulary.
        if let Some(profiles) = vocabulary {
            let mut vocabulary_key = key.clone();
            vocabulary_key.workspace_scope = None;
            vocabulary_key.policy_revision = None;
            let mut vocabularies = self.vocabulary.lock().map_err(|_| {
                AgentError::new(
                    503,
                    "permission_cache_unavailable",
                    "permission_cache_unavailable",
                )
            })?;
            let ids = vocabularies
                .get(&vocabulary_key)
                .filter(|(until, _)| *until > Instant::now())
                .map(|(_, ids)| ids.clone())
                .unwrap_or_else(|| {
                    let ids = profiles.iter().map(|p| p.id.clone()).collect::<Vec<_>>();
                    if vocabularies.len() >= 128 {
                        vocabularies.clear();
                    }
                    vocabularies.insert(
                        vocabulary_key,
                        (Instant::now() + Duration::from_secs(60), ids.clone()),
                    );
                    ids
                });
            payload["vocabularyProfileIds"] = json!(ids);
        }
        let mut cache = self.cache.lock().map_err(|_| {
            AgentError::new(
                503,
                "permission_cache_unavailable",
                "permission_cache_unavailable",
            )
        })?;
        if cache.len() >= 128 {
            cache.clear();
        }
        cache.insert(
            key,
            Cached {
                until: Instant::now() + Duration::from_secs(60),
                payload: payload.clone(),
            },
        );
        drop(cache);
        let mut value = payload;
        if selected == "gemini-cli" {
            filter_gemini(&mut value, self.facts.gemini_plan_enabled(ctx, workspace)?);
        }
        if cancelled_caller.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(AgentError::new(
                503,
                "permission_discovery_cancelled",
                "permission_discovery_cancelled",
            ));
        }
        request_lease.assert_current()?;
        self.remember(ctx, &selected, connection, workspace, &value);
        Ok(value)
    }
    pub fn mode(
        self: &Arc<Self>,
        ctx: &AgentContext,
        request_lease: Arc<dyn crate::http::RequestLease>,
        model: &str,
        harness: &str,
        connection: &str,
        workspace: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Value> {
        request_lease.assert_current()?;
        check_budget(cancelled, deadline)?;
        let selected = self.facts.catalog_harness(ctx, model, harness)?;
        let effective = selected
            .as_ref()
            .map(|s| s.harness_id.as_str())
            .unwrap_or(harness);
        let connection = if selected
            .as_ref()
            .is_some_and(|s| s.driver_id == "creator-local")
        {
            ""
        } else {
            connection
        };
        let mode = if let Some(selection) = selected.as_ref() {
            if selection.harness_id == "codex" {
                self.codex_mode(
                    ctx,
                    &selection.driver_id,
                    connection,
                    workspace,
                    cancelled,
                    deadline,
                )
                .ok()
                .flatten()
            } else if selection.harness_id == "claude-code" {
                self.reported_mode(
                    ctx,
                    &request_lease,
                    model,
                    &selection.driver_id,
                    connection,
                    workspace,
                    cancelled,
                    deadline,
                )
            } else {
                self.facts
                    .harness_mode(
                        ctx,
                        model,
                        &selection.harness_id,
                        connection,
                        workspace,
                        cancelled,
                        deadline,
                    )
                    .ok()
                    .flatten()
            }
        } else {
            None
        };
        let profile = if let Some(mode) = mode.as_ref() {
            let slot = super::snapshots::slot(
                &ctx.projects.tenant_id,
                &ctx.projects.owner_id,
                connection,
                effective,
                workspace,
            );
            let snapshot = if effective == "gemini-cli" {
                self.facts
                    .lease(
                        ctx,
                        effective,
                        selected
                            .as_ref()
                            .map(|s| s.driver_id.as_str())
                            .unwrap_or(""),
                        connection,
                        workspace,
                        cancelled,
                        deadline,
                    )
                    .ok()
                    .and_then(|lease| {
                        if lease.assert_current().is_err() {
                            return None;
                        }
                        self.cache
                            .lock()
                            .ok()
                            .and_then(|c| c.get(lease.binding()).map(|entry| entry.payload.clone()))
                    })
                    .map(|mut v| {
                        if let Ok(plan) = self.facts.gemini_plan_enabled(ctx, workspace) {
                            filter_gemini(&mut v, plan);
                        }
                        v
                    })
            } else {
                self.snapshots
                    .lock()
                    .ok()
                    .and_then(|s| s.get(&slot).cloned())
                    .or_else(|| super::snapshots::read(&ctx.projects.profile_dir, &slot))
            };
            let listed: Vec<String> = snapshot
                .as_ref()
                .and_then(|s| s["profiles"].as_array())
                .into_iter()
                .flatten()
                .filter(|p| p["allowed"] == true)
                .filter_map(|p| p["id"].as_str())
                .filter(|id| {
                    *id != "codevalanche:harness-default"
                        && !(effective == "claude-code" && *id == "dontAsk")
                })
                .map(str::to_owned)
                .collect();
            mode_profile_id(effective, mode, &listed)
        } else {
            None
        };
        request_lease.assert_current()?;
        check_budget(cancelled, deadline + PROBE_BUDGET)?; // FINAL-10: a slow read answers late, not 503
        Ok(json!({"ok":true,"harnessId":effective,"mode":mode,"profileId":profile}))
    }
    /// Claude's start mode is read by starting the Claude CLI (1.3-15 s).
    /// A fresh answer is reused; a kept one, in memory or from the last app
    /// run, answers at once while the CLI is asked again behind it; only
    /// with nothing kept does the caller wait, and callers that ask together
    /// share one read. A failed read keeps nothing.
    #[allow(clippy::too_many_arguments)]
    fn reported_mode(
        self: &Arc<Self>,
        ctx: &AgentContext,
        request_lease: &Arc<dyn crate::http::RequestLease>,
        model: &str,
        driver: &str,
        connection: &str,
        workspace: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> Option<Value> {
        const HARNESS: &str = "claude-code";
        let slot = super::snapshots::mode_slot(
            &ctx.projects.tenant_id,
            &ctx.projects.owner_id,
            HARNESS,
            driver,
            connection,
            workspace,
        );
        let in_memory = |service: &Self| {
            service
                .reported
                .lock()
                .ok()
                .and_then(|kept| kept.get(&slot).cloned())
        };
        let kept = match in_memory(self) {
            Some((at, mode)) if at.elapsed() < REPORTED_FRESH => return mode,
            Some((_, mode)) => Some(mode),
            None => super::snapshots::read_mode(&ctx.projects.profile_dir, HARNESS, &slot),
        };
        if let Some(kept) = kept {
            let start = self
                .reported_refreshes
                .lock()
                .map(|mut active| active.insert(slot.clone()))
                .unwrap_or(false);
            if start {
                let service = Arc::clone(self);
                let context = ctx.clone();
                let lease = Arc::clone(request_lease);
                let (model, connection, workspace) =
                    (model.to_owned(), connection.to_owned(), workspace.to_owned());
                let slot = slot.clone();
                std::thread::spawn(move || {
                    if lease.assert_current().is_ok() {
                        let cancelled = std::sync::atomic::AtomicBool::new(false);
                        if let Ok(mode) = service.facts.harness_mode(
                            &context,
                            &model,
                            HARNESS,
                            &connection,
                            &workspace,
                            &cancelled,
                            Instant::now() + Duration::from_secs(15),
                        ) {
                            service.keep_reported(&context, &slot, mode);
                        }
                    }
                    if let Ok(mut active) = service.reported_refreshes.lock() {
                        active.remove(&slot);
                    }
                });
            }
            return kept;
        }
        let flight = {
            let mut flights = self.reported_flights.lock().ok()?;
            if flights.len() >= 128 && !flights.contains_key(&slot) {
                flights.retain(|_, value| Arc::strong_count(value) > 1);
            }
            flights
                .entry(slot.clone())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _flight = loop {
            check_budget(cancelled, deadline).ok()?;
            match flight.try_lock() {
                Ok(guard) => break guard,
                Err(std::sync::TryLockError::WouldBlock) => {
                    std::thread::sleep(Duration::from_millis(5))
                }
                Err(_) => return None,
            }
        };
        // A caller that waited on another's read takes its answer.
        if let Some((at, mode)) = in_memory(self) {
            if at.elapsed() < REPORTED_FRESH {
                return mode;
            }
        }
        let mode = self
            .facts
            .harness_mode(ctx, model, HARNESS, connection, workspace, &std::sync::atomic::AtomicBool::new(false), Instant::now() + PROBE_BUDGET)
            .ok()?;
        self.keep_reported(ctx, &slot, mode.clone());
        mode
    }
    fn keep_reported(&self, ctx: &AgentContext, slot: &str, mode: Option<Value>) {
        if let Ok(mut kept) = self.reported.lock() {
            if kept.len() >= 128 && !kept.contains_key(slot) {
                kept.clear();
            }
            kept.insert(slot.to_owned(), (Instant::now(), mode.clone()));
        }
        let now = chrono::DateTime::parse_from_rfc3339(&ctx.now)
            .map(|v| v.timestamp_millis())
            .unwrap_or(0);
        let _ = super::snapshots::write_mode(&ctx.projects.profile_dir, "claude-code", slot, &mode, now);
    }
    fn codex_mode(
        &self,
        ctx: &AgentContext,
        driver: &str,
        connection: &str,
        workspace: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Option<Value>> {
        let lease = self.facts.lease(
            ctx, "codex", driver, connection, workspace, cancelled, deadline,
        )?;
        lease.assert_current()?;
        let key = lease.binding().clone();
        let flight = self.flight(&key, Probe::StartMode)?;
        let _flight = Self::join(&flight, cancelled, deadline + PROBE_BUDGET)?;
        lease.assert_current()?;
        if let Some(value) = self
            .modes
            .lock()
            .map_err(|_| {
                AgentError::new(
                    503,
                    "permission_cache_unavailable",
                    "permission_cache_unavailable",
                )
            })?
            .get(&key)
            .filter(|(until, _)| *until > Instant::now())
            .map(|(_, v)| v.clone())
        {
            lease.assert_current()?;
            return Ok(value);
        }
        let (cancelled, deadline) = (&std::sync::atomic::AtomicBool::new(false), Instant::now() + PROBE_BUDGET); // FINAL-10
        let value = lease.codex_start_mode(cancelled, deadline)?;
        lease.assert_current()?;
        let checking = codevalanche_projects::answer_steps::Laps::start();
        let current = self.facts.lease(
            ctx, "codex", driver, connection, workspace, cancelled, deadline,
        )?;
        current.assert_current()?;
        key.verify(current.binding(), checking)?;
        let mut modes = self.modes.lock().map_err(|_| {
            AgentError::new(
                503,
                "permission_cache_unavailable",
                "permission_cache_unavailable",
            )
        })?;
        if modes.len() >= 128 {
            modes.clear();
        }
        modes.insert(
            key,
            (Instant::now() + Duration::from_secs(60), value.clone()),
        );
        Ok(value)
    }
    fn remember(
        &self,
        ctx: &AgentContext,
        harness: &str,
        connection: &str,
        workspace: &str,
        value: &Value,
    ) {
        if !matches!(harness, "codex" | "claude-code") {
            return;
        }
        let slot = super::snapshots::slot(
            &ctx.projects.tenant_id,
            &ctx.projects.owner_id,
            connection,
            harness,
            workspace,
        );
        if let Ok(mut snapshots) = self.snapshots.lock() {
            snapshots.insert(slot.clone(), value.clone());
        }
        let now = chrono::DateTime::parse_from_rfc3339(&ctx.now)
            .map(|v| v.timestamp_millis())
            .unwrap_or(0);
        let _ = super::snapshots::write(&ctx.projects.profile_dir, &slot, value, now);
    }
    /// A boot answer uses only a previously qualified snapshot and revalidates
    /// behind it. The request lease is checked again before background probing.
    pub fn boot(
        self: &Arc<Self>,
        ctx: &AgentContext,
        model: &str,
        harness: &str,
        connection: &str,
        workspace: &str,
        request_lease: Arc<dyn crate::http::RequestLease>,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Value> {
        request_lease.assert_current()?;
        check_budget(cancelled, deadline)?;
        let selected = self.facts.catalog_harness(ctx, model, harness)?;
        let Some(selected) =
            selected.filter(|s| matches!(s.harness_id.as_str(), "codex" | "claude-code"))
        else {
            return self.catalog(
                ctx,
                request_lease.as_ref(),
                model,
                harness,
                connection,
                workspace,
                cancelled,
                deadline,
            );
        };
        let connection = if selected.driver_id == "creator-local" {
            ""
        } else {
            connection
        };
        let slot = super::snapshots::slot(
            &ctx.projects.tenant_id,
            &ctx.projects.owner_id,
            connection,
            &selected.harness_id,
            workspace,
        );
        let memory = self
            .snapshots
            .lock()
            .map_err(|_| {
                AgentError::new(
                    503,
                    "permission_cache_unavailable",
                    "permission_cache_unavailable",
                )
            })?
            .get(&slot)
            .cloned();
        let (snapshot, served) = if let Some(value) = memory {
            (Some(value), "memory-snapshot")
        } else {
            (
                super::snapshots::read(&ctx.projects.profile_dir, &slot),
                "persisted-snapshot",
            )
        };
        let Some(mut snapshot) = snapshot else {
            return self.catalog(
                ctx,
                request_lease.as_ref(),
                model,
                harness,
                connection,
                workspace,
                cancelled,
                deadline,
            );
        };
        request_lease.assert_current()?;
        let should_start = self
            .revalidations
            .lock()
            .map_err(|_| {
                AgentError::new(
                    503,
                    "permission_cache_unavailable",
                    "permission_cache_unavailable",
                )
            })?
            .insert(slot.clone());
        if should_start {
            let service = Arc::clone(self);
            let context = ctx.clone();
            let model = model.to_owned();
            let harness = harness.to_owned();
            let connection = connection.to_owned();
            let workspace = workspace.to_owned();
            std::thread::spawn(move || {
                if request_lease.assert_current().is_ok() {
                    let cancelled = std::sync::atomic::AtomicBool::new(false);
                    let _ = service.catalog(
                        &context,
                        request_lease.as_ref(),
                        &model,
                        &harness,
                        &connection,
                        &workspace,
                        &cancelled,
                        Instant::now() + Duration::from_secs(15),
                    );
                }
                if let Ok(mut active) = service.revalidations.lock() {
                    active.remove(&slot);
                }
            });
        }
        snapshot["servedFrom"] = json!(served);
        snapshot["revalidating"] = json!(true);
        Ok(snapshot)
    }
}
fn filter_gemini(value: &mut Value, plan: bool) {
    if !plan {
        if let Some(rows) = value["profiles"].as_array_mut() {
            rows.retain(|row| row["id"] != "plan");
        }
    }
}

/// Resolve the checked row only from a previously qualified catalog and the
/// harness's reported mode. Unknown/custom ids remain opaque.
pub fn mode_profile_id(harness: &str, mode: &Value, listed: &[String]) -> Option<String> {
    if mode["harnessId"].as_str() != Some(harness) {
        return None;
    }
    let id = mode["modeId"].as_str()?;
    if harness == "claude-code" && id == "default" && !listed.iter().any(|x| x == id) {
        return listed
            .iter()
            .any(|x| x == "manual")
            .then(|| "manual".into());
    }
    if !listed.iter().any(|x| x == id) {
        return None;
    }
    if harness == "codex" {
        if mode["legacySandbox"] == true {
            return None;
        }
        let expected = match id {
            ":read-only" => Some(("on-request", "user")),
            ":workspace" => Some(("on-request", "auto_review")),
            ":danger-full-access" => Some(("never", "user")),
            _ => None,
        };
        if let Some((policy, reviewer)) = expected {
            if mode["approvalPolicy"] != policy || mode["approvalsReviewer"] != reviewer {
                return None;
            }
        }
    }
    Some(id.into())
}

/// Registry and non-Codex metadata facts supplied by their native owners.
/// These are individual facts/probes, never a complete HTTP catalog.
pub trait OtherPermissionFacts: Send + Sync {
    fn select(
        &self,
        ctx: &AgentContext,
        model: &str,
        harness: &str,
    ) -> AgentResult<Option<PermissionSelection>>;
    fn lease(
        &self,
        ctx: &AgentContext,
        harness: &str,
        driver: &str,
        connection: &str,
        workspace: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Arc<dyn PermissionLease>>;
    fn gemini_plan_enabled(&self, ctx: &AgentContext, workspace: &str) -> AgentResult<bool>;
    fn zcode_installation(&self, ctx: &AgentContext) -> AgentResult<Option<String>>;
    fn mode(
        &self,
        ctx: &AgentContext,
        model: &str,
        harness: &str,
        connection: &str,
        workspace: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Option<Value>>;
}
pub struct NativePermissionFacts {
    pub fn2: Arc<crate::fn2_adapter::Fn2AiPort>,
    pub other: Arc<dyn OtherPermissionFacts>,
    pub supervisor_helper: std::path::PathBuf,
}
impl PermissionFacts for NativePermissionFacts {
    fn catalog_harness(
        &self,
        ctx: &AgentContext,
        model: &str,
        harness: &str,
    ) -> AgentResult<Option<PermissionSelection>> {
        self.other.select(ctx, model, harness)
    }
    fn lease(
        &self,
        ctx: &AgentContext,
        harness: &str,
        driver: &str,
        connection: &str,
        workspace: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Arc<dyn PermissionLease>> {
        if !matches!(harness, "codex" | "claude-code") {
            return self.other.lease(
                ctx, harness, driver, connection, workspace, cancelled, deadline,
            );
        }
        check_budget(cancelled, deadline)?;
        let program = self
            .fn2
            .metadata_program(&crate::fn2_adapter::ProgramMetadataQuery {
                connection_id: connection.into(),
                driver_id: driver.into(),
                harness_id: harness.into(),
                workspace: std::path::PathBuf::from(workspace),
                native_account_ref: None,
            })?;
        let binding = PermissionBinding {
            harness: harness.into(),
            binary_identity: program.binary_identity().into(),
            credential_generation: program.account_generation().into(),
            workspace_scope: if harness == "codex" {
                Some(workspace.into())
            } else {
                None
            },
            policy_revision: program.policy_revision().map(str::to_owned),
        };
        if harness == "codex" {
            Ok(Arc::new(CodexPermissionLease::new(
                binding,
                program,
                self.supervisor_helper.clone(),
            )?))
        } else {
            Ok(Arc::new(ClaudePermissionLease { binding, program }))
        }
    }
    fn gemini_plan_enabled(&self, ctx: &AgentContext, workspace: &str) -> AgentResult<bool> {
        self.other.gemini_plan_enabled(ctx, workspace)
    }
    fn zcode_installation(&self, ctx: &AgentContext) -> AgentResult<Option<String>> {
        self.other.zcode_installation(ctx)
    }
    fn harness_mode(
        &self,
        ctx: &AgentContext,
        model: &str,
        harness: &str,
        connection: &str,
        workspace: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Option<Value>> {
        if harness == "codex" {
            let selection = self.other.select(ctx, model, harness)?.ok_or_else(|| {
                AgentError::new(
                    503,
                    "permission_binding_unavailable",
                    "permission_binding_unavailable",
                )
            })?;
            let lease = self.lease(
                ctx,
                harness,
                &selection.driver_id,
                connection,
                workspace,
                cancelled,
                deadline,
            )?;
            return lease.codex_start_mode(cancelled, deadline);
        }
        self.other.mode(
            ctx, model, harness, connection, workspace, cancelled, deadline,
        )
    }
}

pub fn read_codex_configured_mode(config: &Value) -> Option<Value> {
    if !config.is_object() {
        return None;
    }
    fn valid_id(v: &Value) -> Option<&str> {
        v.as_str().filter(|s| {
            regex::Regex::new(r"^:?[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
                .unwrap()
                .is_match(s)
        })
    }
    fn approval(v: &Value) -> Option<&str> {
        v.as_str().filter(|s| {
            regex::Regex::new(r"^[a-z][a-z_-]{0,31}$")
                .unwrap()
                .is_match(s)
        })
    }
    let policy = approval(&config["approval_policy"])
        .map(str::to_owned)
        .or_else(|| {
            config["approval_policy"]
                .as_object()
                .filter(|v| v.len() == 1 && v.contains_key("granular"))
                .map(|_| "granular".into())
        });
    let reviewer = approval(&config["approvals_reviewer"]).map(str::to_owned);
    if let Some(id) = valid_id(&config["default_permissions"]) {
        return Some(
            json!({"harnessId":"codex","modeId":id,"approvalPolicy":policy.unwrap_or("on-request".into()),"approvalsReviewer":reviewer.unwrap_or("user".into())}),
        );
    }
    if let Some(id) = valid_id(&config["sandbox_mode"]) {
        let mut value = json!({"harnessId":"codex","modeId":id,"legacySandbox":true});
        if let Some(policy) = policy {
            value["approvalPolicy"] = json!(policy);
        }
        if let Some(reviewer) = reviewer {
            value["approvalsReviewer"] = json!(reviewer);
        }
        return Some(value);
    }
    None
}

struct ClaudePermissionLease {
    binding: PermissionBinding,
    program: crate::fn2_adapter::MetadataProgramLease,
}
impl PermissionLease for ClaudePermissionLease {
    fn binding(&self) -> &PermissionBinding {
        &self.binding
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.program.assert_current()
    }
    fn codex_profiles(
        &self,
        _: &std::sync::atomic::AtomicBool,
        _: Instant,
    ) -> AgentResult<(Vec<PermissionProfile>, usize)> {
        Err(AgentError::new(
            503,
            "codex_permissions_unavailable",
            "codex_permissions_unavailable",
        ))
    }
    fn codex_start_mode(
        &self,
        _: &std::sync::atomic::AtomicBool,
        _: Instant,
    ) -> AgentResult<Option<Value>> {
        Err(AgentError::new(
            503,
            "codex_permissions_unavailable",
            "codex_permissions_unavailable",
        ))
    }
    fn claude_modes(
        &self,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Vec<String>> {
        self.program.claude_permission_modes(cancelled, deadline)
    }
    fn gemini_modes(
        &self,
        _: &std::sync::atomic::AtomicBool,
        _: Instant,
    ) -> AgentResult<Vec<String>> {
        Err(AgentError::new(
            503,
            "gemini_permission_discovery_unavailable",
            "gemini_permission_discovery_unavailable",
        ))
    }
}
