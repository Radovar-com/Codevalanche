//! 28 Nov 2026 (DRUM-ZI-28n): on Maintainer's PC the Codex permission read ran past
//! its 15 s budget 29 times since 22 Nov, mostly during a busy boot. A probe
//! that had already answered was then thrown away (`permission_discovery_cancelled`):
//! the picker said "Permissions unavailable" and the next try started the
//! same slow probe again. A late answer is now kept, cached and returned.
use codevalanche_agent_runtime::{
    http::metadata::permissions::{
        PermissionBinding, PermissionFacts, PermissionLease, PermissionProfile, PermissionSelection,
        PermissionService,
    },
    AgentContext, AgentResult,
};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

struct Guard;
impl codevalanche_agent_runtime::http::RequestLease for Guard {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

struct Lease {
    key: PermissionBinding,
    probes: Arc<AtomicUsize>,
    slow: Duration,
    cancel_during_probe: Option<Arc<AtomicBool>>,
}
impl PermissionLease for Lease {
    fn binding(&self) -> &PermissionBinding {
        &self.key
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn codex_profiles(&self, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<(Vec<PermissionProfile>, usize)> {
        self.probes.fetch_add(1, Ordering::SeqCst);
        // Like the real Codex session: it gives up when the budget it was
        // handed runs out before the CLI answers, or when it is cancelled.
        let answered = Instant::now() + self.slow;
        while Instant::now() < answered {
            if cancelled.load(Ordering::SeqCst) || Instant::now() >= deadline {
                return Err(codevalanche_agent_runtime::AgentError::new(503, "permission_discovery_cancelled", "permission_discovery_cancelled"));
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        if let Some(cancel) = &self.cancel_during_probe {
            cancel.store(true, Ordering::SeqCst);
        }
        let id = if self.key.policy_revision.as_deref() == Some("retired") { ":obsolete" } else { ":workspace" };
        Ok((vec![PermissionProfile { id: id.into(), description: None, allowed: true }], 0))
    }
    fn codex_start_mode(&self, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Option<serde_json::Value>> {
        self.probes.fetch_add(1, Ordering::SeqCst);
        let answered = Instant::now() + self.slow;
        while Instant::now() < answered {
            if cancelled.load(Ordering::SeqCst) || Instant::now() >= deadline {
                return Err(codevalanche_agent_runtime::AgentError::new(503, "permission_discovery_cancelled", "permission_discovery_cancelled"));
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        Ok(Some(serde_json::json!({"harnessId":"codex","modeId":"workspace-write"})))
    }
    fn claude_modes(&self, _: &AtomicBool, _: Instant) -> AgentResult<Vec<String>> {
        unreachable!()
    }
    fn gemini_modes(&self, _: &AtomicBool, _: Instant) -> AgentResult<Vec<String>> {
        unreachable!()
    }
}

struct Facts {
    change: Option<Box<dyn Fn(&mut PermissionBinding) + Send + Sync>>,
    /// How long resolving the binding takes before the probe starts.
    resolving: Duration,
    probes: Arc<AtomicUsize>,
    slow: Duration,
    cancel_during_probe: Option<Arc<AtomicBool>>,
}
impl PermissionFacts for Facts {
    fn catalog_harness(&self, _: &AgentContext, _: &str, h: &str) -> AgentResult<Option<PermissionSelection>> {
        Ok(Some(PermissionSelection { harness_id: h.into(), driver_id: "codex".into() }))
    }
    fn lease(&self, _: &AgentContext, h: &str, _: &str, _: &str, w: &str, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Arc<dyn PermissionLease>> {
        // The real Codex lease refuses an exhausted budget the same way.
        if cancelled.load(Ordering::SeqCst) || Instant::now() >= deadline {
            return Err(codevalanche_agent_runtime::AgentError::new(503, "permission_discovery_cancelled", "permission_discovery_cancelled"));
        }
        std::thread::sleep(self.resolving);
        let mut key = PermissionBinding {
            harness: h.into(),
            binary_identity: "binary".into(),
            credential_generation: "home".into(),
            workspace_scope: Some(w.into()),
            policy_revision: Some("revision".into()),
        };
        if let Some(change) = &self.change {
            change(&mut key);
        }
        Ok(Arc::new(Lease {
            key,
            probes: self.probes.clone(),
            slow: self.slow,
            cancel_during_probe: self.cancel_during_probe.clone(),
        }))
    }
    fn gemini_plan_enabled(&self, _: &AgentContext, _: &str) -> AgentResult<bool> {
        unreachable!()
    }
    fn zcode_installation(&self, _: &AgentContext) -> AgentResult<Option<String>> {
        unreachable!()
    }
    fn harness_mode(&self, _: &AgentContext, _: &str, _: &str, _: &str, _: &str, _: &AtomicBool, _: Instant) -> AgentResult<Option<serde_json::Value>> {
        Ok(None)
    }
}

fn ctx() -> AgentContext {
    let p = std::env::temp_dir();
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: p.clone(),
            profile_dir: p.clone(),
            home_dir: p,
            tenant_id: "t".into(),
            owner_id: "u".into(),
            now: "2026-11-28T00:00:00Z".into(),
            authorization: None,
        },
        request_id: "r".into(),
        now: "2026-11-28T00:00:00Z".into(),
    }
}

fn read(service: &PermissionService, cancelled: &AtomicBool, budget: Duration) -> AgentResult<serde_json::Value> {
    service.catalog(&ctx(), &Guard, "codex:model", "codex", "connection", "workspace", cancelled, Instant::now() + budget)
}

#[test]
fn a_probe_that_answers_after_the_budget_is_returned_and_kept() {
    let probes = Arc::new(AtomicUsize::new(0));
    let service = PermissionService::new(Arc::new(Facts { change: None, resolving: Duration::ZERO, probes: probes.clone(), slow: Duration::from_millis(150), cancel_during_probe: None }));
    let late = read(&service, &AtomicBool::new(false), Duration::from_millis(50)).expect("a late answer is returned, not refused");
    assert_eq!(late["profiles"][0]["id"], ":workspace");
    let again = read(&service, &AtomicBool::new(false), Duration::from_secs(5)).unwrap();
    assert_eq!(again["profiles"][0]["id"], ":workspace");
    assert_eq!(probes.load(Ordering::SeqCst), 1, "the next read comes from the cache");
}

#[test]
fn a_caller_that_went_away_gets_no_answer_but_the_next_one_reads_the_cache() {
    let probes = Arc::new(AtomicUsize::new(0));
    let cancel = Arc::new(AtomicBool::new(false));
    let service = PermissionService::new(Arc::new(Facts { change: None, resolving: Duration::ZERO, probes: probes.clone(), slow: Duration::from_millis(10), cancel_during_probe: Some(cancel.clone()) }));
    let error = read(&service, &cancel, Duration::from_secs(5)).unwrap_err();
    assert_eq!(error.code, "permission_discovery_cancelled");
    let next = read(&service, &AtomicBool::new(false), Duration::from_secs(5)).unwrap();
    assert_eq!(next["profiles"][0]["id"], ":workspace");
    assert_eq!(probes.load(Ordering::SeqCst), 1);
}

// Ș5 FINAL-10 (28 Nov 2026): 123 refusals in Maintainer's main.log came from the
// real Codex probe itself. It was handed the request's budget, so time spent
// before it (resolving the binding, waiting behind another probe) and a page
// that stopped waiting cut the CLI off before it answered, and nothing was
// kept for the next try.

fn service(resolving: Duration, slow: Duration, probes: &Arc<AtomicUsize>) -> PermissionService {
    PermissionService::new(Arc::new(Facts { change: None, resolving, probes: probes.clone(), slow, cancel_during_probe: None }))
}

#[test]
fn the_probe_gets_its_own_budget_however_long_the_caller_waited_before_it() {
    let probes = Arc::new(AtomicUsize::new(0));
    let service = service(Duration::from_millis(80), Duration::from_millis(60), &probes);
    let answer = read(&service, &AtomicBool::new(false), Duration::from_millis(100)).expect("the probe had its own time");
    assert_eq!(answer["profiles"][0]["id"], ":workspace");
}

#[test]
fn a_caller_that_joins_a_slow_probe_waits_for_it_instead_of_giving_up() {
    let probes = Arc::new(AtomicUsize::new(0));
    let service = Arc::new(service(Duration::ZERO, Duration::from_millis(200), &probes));
    let first = {
        let service = service.clone();
        std::thread::spawn(move || read(&service, &AtomicBool::new(false), Duration::from_millis(50)))
    };
    std::thread::sleep(Duration::from_millis(20));
    let joined = read(&service, &AtomicBool::new(false), Duration::from_millis(50)).expect("the joined caller reads the probe's answer");
    assert_eq!(joined["profiles"][0]["id"], ":workspace");
    assert!(first.join().unwrap().is_ok());
    assert_eq!(probes.load(Ordering::SeqCst), 1, "one probe for both");
}

#[test]
fn a_page_that_stops_waiting_does_not_stop_the_probe_the_next_read_needs() {
    let probes = Arc::new(AtomicUsize::new(0));
    let service = service(Duration::ZERO, Duration::from_millis(100), &probes);
    let cancel = Arc::new(AtomicBool::new(false));
    let leaving = {
        let cancel = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            cancel.store(true, Ordering::SeqCst);
        })
    };
    let error = read(&service, &cancel, Duration::from_secs(5)).unwrap_err();
    leaving.join().unwrap();
    assert_eq!(error.code, "permission_discovery_cancelled");
    let next = read(&service, &AtomicBool::new(false), Duration::from_secs(5)).unwrap();
    assert_eq!(next["profiles"][0]["id"], ":workspace");
    assert_eq!(probes.load(Ordering::SeqCst), 1, "the page's probe was finished and kept");
}

#[test]
fn a_slow_start_mode_read_answers_late_instead_of_503() {
    // In the probe after the first fix the picker's other read (`part=harness-mode`)
    // still answered 503 at exactly 15 s, 3 cold starts out of 3.
    let probes = Arc::new(AtomicUsize::new(0));
    let service = Arc::new(service(Duration::ZERO, Duration::from_millis(120), &probes));
    let answer = service
        .mode(&ctx(), Arc::new(Guard), "codex:model", "codex", "connection", "workspace", &AtomicBool::new(false), Instant::now() + Duration::from_millis(50))
        .expect("a late start mode is answered");
    assert_eq!(answer["mode"]["modeId"], "workspace-write");
}

#[test]
fn permission_binding_changes_during_fresh_and_cached_reads_are_refused() {
    for cached in [false, true] {
        for field in ["account", "binary", "workspace", "policy"] {
            let leases = Arc::new(AtomicUsize::new(0));
            let attempts = leases.clone();
            let probes = Arc::new(AtomicUsize::new(0));
            let service = PermissionService::new(Arc::new(Facts {
                resolving: Duration::ZERO,
                probes: probes.clone(),
                slow: Duration::ZERO,
                cancel_during_probe: None,
                change: Some(Box::new(move |key| {
                    let attempt = attempts.fetch_add(1, Ordering::SeqCst);
                    if attempt != (if cached { 3 } else { 1 }) {
                        return;
                    }
                    match field {
                        "account" => key.credential_generation = "other".into(),
                        "binary" => key.binary_identity = "other".into(),
                        "workspace" => key.workspace_scope = Some("other".into()),
                        "policy" => key.policy_revision = Some("other".into()),
                        _ => unreachable!(),
                    }
                })),
            }));
            let catalog = || read(&service, &AtomicBool::new(false), Duration::from_secs(5));
            if cached {
                catalog().unwrap();
            }
            codevalanche_projects::answer_steps::begin();
            assert_eq!(catalog().unwrap_err().code, "permission_binding_changed", "{field}, cached={cached}");
            let steps = codevalanche_projects::answer_steps::finish().unwrap();
            assert!(steps.contains(&format!("changed_{field}:")), "{steps}");
            assert_eq!(leases.load(Ordering::SeqCst), if cached { 4 } else { 2 });
            assert_eq!(probes.load(Ordering::SeqCst), 1);
        }
    }
}

#[test]
fn rejected_permission_probe_cannot_seed_the_next_valid_vocabulary() {
    let calls = AtomicUsize::new(0);
    let service = PermissionService::new(Arc::new(Facts {
        resolving: Duration::ZERO, slow: Duration::ZERO,
        probes: Arc::new(AtomicUsize::new(0)), cancel_during_probe: None,
        change: Some(Box::new(move |key| {
            if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                key.policy_revision = Some("retired".into());
            }
        })),
    }));
    let catalog = || read(&service, &AtomicBool::new(false), Duration::from_secs(5));
    let refused = catalog().unwrap_err();
    assert_eq!(refused.status, 503);
    assert_eq!(refused.code, "permission_binding_changed");
    let accepted = catalog().unwrap();
    assert_eq!(accepted["profiles"][0]["id"], ":workspace");
    assert_eq!(accepted["vocabularyProfileIds"], serde_json::json!([":workspace"]));
}

#[test]
fn concurrent_mode_reads_share_the_probe_and_keep_the_reported_selection() {
    let probes = Arc::new(AtomicUsize::new(0));
    let service = Arc::new(service(Duration::ZERO, Duration::from_millis(120), &probes));
    let barrier = std::sync::Barrier::new(4);
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                barrier.wait();
                let mode = service.mode(&ctx(), Arc::new(Guard), "codex:model", "codex",
                    "connection", "workspace", &AtomicBool::new(false), Instant::now() + Duration::from_secs(5)).unwrap();
                assert_eq!(mode["mode"]["modeId"], "workspace-write");
            });
        }
    });
    assert_eq!(probes.load(Ordering::SeqCst), 1);
}
