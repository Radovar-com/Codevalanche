use codevalanche_automation_delivery::{CompletionOutcomeV1, DeliveryLeaseV1};
use codevalanche_automations_domain::*;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};
const NOW: i64 = 1_800_000_000_000;
struct Projects(Workspace);
impl ProjectsAuthority for Projects {
    fn resolve(&self, c: &AdmittedContext, r: &str) -> Result<Workspace> {
        if c.tenant_id != "tenant" || r != self.0.root {
            Err(DomainError::new(403, "workspace_root_not_authorized"))
        } else {
            Ok(self.0.clone())
        }
    }
    fn enumerate(&self, c: &AdmittedContext) -> Result<Vec<Workspace>> {
        self.resolve(c, &self.0.root).map(|w| vec![w])
    }
}
#[derive(Default)]
struct Agent {
    starts: Mutex<Vec<ExecutionRequest>>,
    terminals: Mutex<Vec<ExecutionTerminal>>,
    cancels: Mutex<Vec<String>>,
    cancel_accepts: Mutex<Vec<String>>,
    cancel_failures: Mutex<usize>,
    running: Mutex<bool>,
    absent: Mutex<bool>,
    crash_after_effect: Mutex<Option<PathBuf>>,
    start_gate: Mutex<Option<Arc<std::sync::Barrier>>>,
    start_metadata: Mutex<serde_json::Map<String, Value>>,
    pending: Mutex<bool>,
    effective_model: Mutex<Option<String>>,
    admissions: Mutex<std::collections::HashSet<String>>,
    proof_unavailable: Mutex<bool>,
    start_unavailable: Mutex<bool>,
    held: Mutex<bool>,
}
impl AgentExecution for Agent {
    fn routines_held(&self, _: &Workspace) -> bool { *self.held.lock().unwrap() }
    fn pending_admission(&self, _: &AdmittedContext, _: &Workspace, lease: &DeliveryLeaseV1) -> Result<Option<String>> {
        if *self.proof_unavailable.lock().unwrap() { return Err(DomainError::new(503,"synthetic_native_custody_unavailable")); }
        // Native absence stays true when the coordinator becomes idle, until
        // this exact delivery is actually admitted (not merely attempted).
        Ok((!self.admissions.lock().unwrap().contains(&lease.delivery_id))
            .then(||format!("native-never-admitted:{}",lease.delivery_id)))
    }
    fn mission_selected_model(&self, _: &Workspace, _: &DeliveryLeaseV1) -> Result<Option<String>> { Ok(self.effective_model.lock().unwrap().clone()) }
    fn start(&self, r: &ExecutionRequest) -> Result<ExecutionAccepted> {
        self.starts.lock().unwrap().push(r.clone());
        if let Some(directory) = self.crash_after_effect.lock().unwrap().as_ref() {
            // Only set by the synthetic child process. Record every effect,
            // then terminate with neither a receipt nor a graceful unlock.
            let effect = directory.join(format!("effect-{}", uuid::Uuid::new_v4()));
            std::fs::write(effect, r.lease.delivery_id.as_bytes()).unwrap();
            std::process::exit(73);
        }
        if *self.start_unavailable.lock().unwrap() { return Err(DomainError::new(503,"synthetic_preparation_unavailable")); }
        if !*self.pending.lock().unwrap() { self.admissions.lock().unwrap().insert(r.lease.delivery_id.clone()); }
        if let Some(gate) = self.start_gate.lock().unwrap().clone() {
            gate.wait();
            gate.wait();
        }
        Ok(ExecutionAccepted {
            conversation_id: Some(format!("conversation-{}", r.lease.run_id)),
            agent_run_id: format!("agent-{}", r.lease.run_id),
            run_metadata: self.start_metadata.lock().unwrap().clone(),
        })
    }
    fn cancel(&self, _: &AdmittedContext, _: &Workspace, run: &Value) -> Result<()> {
        self.cancels
            .lock()
            .unwrap()
            .push(run["runId"].as_str().unwrap().into());
        let mut failures = self.cancel_failures.lock().unwrap();
        if *failures > 0 {
            *failures -= 1;
            return Err(DomainError::new(
                503,
                "native_cancel_temporarily_unavailable",
            ));
        }
        self.cancel_accepts
            .lock()
            .unwrap()
            .push(run["runId"].as_str().unwrap().into());
        Ok(())
    }
    fn observe(
        &self,
        _: &AdmittedContext,
        _: &Workspace,
        lease: &DeliveryLeaseV1,
    ) -> Result<ExecutionObservation> {
        if *self.absent.lock().unwrap() {
            return Ok(ExecutionObservation::Absent {
                proof_id: format!("gone:{}", lease.run_id),
            });
        }
        if *self.running.lock().unwrap() {
            return Ok(ExecutionObservation::Running {
                agent_run_id: format!("agent-{}", lease.run_id),
                conversation_id: Some(format!("conversation-{}", lease.run_id)),
            });
        }
        Ok(self
            .terminals
            .lock()
            .unwrap()
            .iter()
            .find(|t| t.run_id == lease.run_id)
            .cloned()
            .map(|terminal| ExecutionObservation::Terminal(Box::new(terminal)))
            .unwrap_or(ExecutionObservation::Unknown))
    }
}
#[derive(Default)]
struct Beat {
    events: Mutex<Vec<String>>,
}
impl BeatCollaborator for Beat {
    fn housekeeping(&self, _: &AdmittedContext) -> Result<()> {
        self.events.lock().unwrap().push("housekeeping".into());
        Ok(())
    }
    fn reconcile_archive(&self, _: &AdmittedContext, _: i64) -> Result<Value> {
        self.events.lock().unwrap().push("archive".into());
        Ok(json!({"archived":0,"considered":0}))
    }
    fn background_health(&self) -> Value {
        json!({"running":false})
    }
}
fn fixture_identity(p: &std::path::Path) -> (Workspace, AdmittedContext) {
    let w = Workspace {
        id: "w".into(),
        root: p.join("registered-root").to_string_lossy().into(),
        metadata_root: p.join("tenant-metadata"),
        time_zone: "Europe/Helsinki".into(),
    };
    let c = AdmittedContext {
        tenant_id: "tenant".into(),
        session_id: "admitted-by-131".into(),
        user_id: "local-user".into(),
    };
    (w,c)
}

fn fixture() -> (
    PathBuf,
    AutomationDomain,
    Arc<Agent>,
    Arc<Beat>,
    AdmittedContext,
    Workspace,
) {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/.tmp")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&p).unwrap();
    let (w,c) = fixture_identity(&p);
    let a = Arc::new(Agent::default());
    let b = Arc::new(Beat::default());
    let domain = AutomationDomain::open(
        p.join("profile"),
        Arc::new(Projects(w.clone())),
        a.clone(),
        b.clone(),
    )
    .unwrap();
    (p, domain, a, b, c, w)
}
fn body(w: &Workspace) -> Value {
    json!({"workspaceRoot":w.root,"name":"job","instructions":" \r\nprompt original  ","modelId":"model-exact","connectionId":"account-exact","harnessId":"grok","trigger":{"type":"manual"},"enabled":false})
}
fn req(c: &AdmittedContext, method: &str, path: &str, body: Value, now: i64) -> RouteRequest {
    RouteRequest {
        context: c.clone(),
        method: method.into(),
        path: path.into(),
        query: vec![],
        body,
        now_ms: now,
    }
}
fn created(d: &AutomationDomain, c: &AdmittedContext, w: &Workspace) -> String {
    let r = d.handle(req(
        c,
        "POST",
        "/api/codevalanche-desktop/automations",
        body(w),
        NOW,
    ));
    assert_eq!(r.status, 200, "{}", r.body);
    r.body["automation"]["id"].as_str().unwrap().into()
}

#[test]
fn manual_run_disabled_override_exact_cancel_and_no_lease_success() {
    let (p, d, a, _, c, w) = fixture();
    let id = created(&d, &c, &w);
    let path = format!("/api/codevalanche-desktop/automations/{id}/run");
    let r = d.handle(req(
        &c,
        "POST",
        &path,
        json!({"workspaceRoot":w.root}),
        NOW + 1,
    ));
    assert_eq!(r.status, 200, "{}", r.body);
    let run = r.body["runId"].as_str().unwrap();
    assert_eq!(
        r.body.as_object().unwrap().len(),
        3,
        "Run now response has exactly ok/runId/conversationId"
    );
    assert_eq!(a.starts.lock().unwrap().len(), 1);
    let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
    assert_eq!(g.runs().unwrap()[0]["outcome"], "running");
    drop(g);
    let stale = d.handle(req(
        &c,
        "POST",
        &format!("/api/codevalanche-desktop/automations/{id}/cancel"),
        json!({"workspaceRoot":w.root,"runId":"stale"}),
        NOW + 2,
    ));
    assert_eq!(stale.status, 409);
    let cancel = d.handle(req(
        &c,
        "POST",
        &format!("/api/codevalanche-desktop/automations/{id}/cancel"),
        json!({"workspaceRoot":w.root,"runId":run}),
        NOW + 3,
    ));
    assert_eq!(cancel.status, 200);
    assert_eq!(a.cancels.lock().unwrap().as_slice(), [run]);
    assert_eq!(
        WorkspaceStore::open(&w)
            .unwrap()
            .lock()
            .unwrap()
            .runs()
            .unwrap()[0]["outcome"],
        "running"
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn captured_retry_and_terminal_proof_precede_delivery_completion() {
    let (p, d, a, _, c, w) = fixture();
    let id = created(&d, &c, &w);
    let path = format!("/api/codevalanche-desktop/automations/{id}");
    let start = d.handle(req(
        &c,
        "POST",
        &format!("{path}/run"),
        json!({"workspaceRoot":w.root}),
        NOW + 1,
    ));
    assert_eq!(start.status, 200, "{}", start.body);
    let first = a.starts.lock().unwrap()[0].clone();
    a.terminals.lock().unwrap().push(ExecutionTerminal {
        run_id: first.lease.run_id.clone(),
        delivery_id: first.lease.delivery_id.clone(),
        outcome: CompletionOutcomeV1::Failed,
        effect_proof_id: "durable-native-receipt".into(),
        selected_model_id: "model-exact".into(),
        run_metadata: serde_json::Map::new(),
        summary: Some("real failure".into()),
        findings: vec![],
        changed_paths: vec![],
        pending_diff_approval_id: None,
    });
    d.poll(&c, NOW + 2).unwrap();
    let patch = d.handle(req(
        &c,
        "PATCH",
        &path,
        json!({"workspaceRoot":w.root,"instructions":"new prompt"}),
        NOW + 3,
    ));
    assert_eq!(patch.status, 200);
    let retry = d.handle(req(
        &c,
        "POST",
        &format!("{path}/retry"),
        json!({"workspaceRoot":w.root,"runId":first.lease.run_id}),
        NOW + 4,
    ));
    assert_eq!(retry.status, 200, "{}", retry.body);
    assert_eq!(retry.body["attempt"], 2);
    assert_eq!(
        a.starts.lock().unwrap()[1].definition["instructions"],
        " \r\nprompt original  "
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn tick_includes_archive_and_housekeeping_with_real_workspace_authorization() {
    let (p, d, _, b, c, w) = fixture();
    let mut invalid = body(&w);
    invalid["workspaceRoot"] = json!("C:/not-registered");
    let bad = d.handle(req(
        &c,
        "POST",
        "/api/codevalanche-desktop/automations",
        invalid,
        NOW,
    ));
    assert_eq!(bad.status, 403);
    let tick = d.handle(req(
        &c,
        "POST",
        "/api/codevalanche-desktop/automations/tick",
        Value::Null,
        NOW,
    ));
    assert_eq!(tick.status, 200, "{}", tick.body);
    assert!(tick.body.get("archive").is_some());
    assert_eq!(
        b.events.lock().unwrap().as_slice(),
        ["housekeeping", "archive"]
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

fn terminal(a: &Arc<Agent>, request: &ExecutionRequest, outcome: CompletionOutcomeV1) {
    a.terminals.lock().unwrap().push(ExecutionTerminal {
        run_id: request.lease.run_id.clone(),
        delivery_id: request.lease.delivery_id.clone(),
        outcome,
        effect_proof_id: "native-proof".into(),
        selected_model_id: request.definition["modelId"].as_str().unwrap().into(),
        run_metadata: serde_json::Map::new(),
        summary: Some("observed".into()),
        findings: vec![],
        changed_paths: vec![],
        pending_diff_approval_id: None,
    });
}

#[test]
fn automatic_retry_uses_old_definition_and_consumes_pending_source() {
    let (p, d, a, _, c, w) = fixture();
    let mut draft = body(&w);
    draft["enabled"] = json!(true);
    draft["retryPolicy"] = json!({"strategy":"fixed","maxAttempts":2,"baseDelayMs":1000});
    let created = d.handle(req(
        &c,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft,
        NOW,
    ));
    let id = created.body["automation"]["id"].as_str().unwrap();
    let path = format!("/api/codevalanche-desktop/automations/{id}");
    assert_eq!(
        d.handle(req(
            &c,
            "POST",
            &format!("{path}/run"),
            json!({"workspaceRoot":w.root}),
            NOW + 1
        ))
        .status,
        200
    );
    let first = a.starts.lock().unwrap()[0].clone();
    terminal(&a, &first, CompletionOutcomeV1::Failed);
    d.poll(&c, NOW + 2).unwrap();
    assert_eq!(
        d.handle(req(
            &c,
            "PATCH",
            &path,
            json!({"workspaceRoot":w.root,"instructions":"edited after failure"}),
            NOW + 3
        ))
        .status,
        200
    );
    let tick = d.tick(&c, NOW + 1003).unwrap();
    assert_eq!(tick["retried"][0]["retryOfRunId"], first.lease.run_id);
    assert_eq!(tick["retried"][0]["attempt"], 2);
    assert_eq!(tick["retried"].as_array().unwrap().len(), 1, "{tick}");
    let second = a.starts.lock().unwrap()[1].clone();
    assert_eq!(
        second.definition["instructions"],
        first.definition["instructions"]
    );
    assert_eq!(second.run["attempt"], 2);
    let rows = WorkspaceStore::open(&w)
        .unwrap()
        .lock()
        .unwrap()
        .runs()
        .unwrap();
    assert!(rows
        .iter()
        .find(|r| r["runId"] == first.lease.run_id)
        .unwrap()
        .get("retryScheduledFor")
        .is_none());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn simultaneous_due_slot_remains_deferred_then_runs_once() {
    let (p, d, a, _, c, w) = fixture();
    for name in ["first", "second"] {
        let mut draft = body(&w);
        draft["name"] = json!(name);
        draft["enabled"] = json!(true);
        draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
        assert_eq!(
            d.handle(req(
                &c,
                "POST",
                "/api/codevalanche-desktop/automations",
                draft,
                NOW
            ))
            .status,
            200
        );
    }
    d.tick(&c, NOW).unwrap();
    let first_tick = d.tick(&c, NOW + 60_000).unwrap();
    assert_eq!(
        first_tick["fired"].as_array().unwrap().len(),
        1,
        "{first_tick}"
    );
    assert_eq!(first_tick["skipped"].as_array().unwrap().len(), 1);
    assert!(d.clock_inventory(&c, NOW + 60_001).unwrap()["blocked"]
        .as_bool()
        .unwrap());
    let first = a.starts.lock().unwrap()[0].clone();
    terminal(&a, &first, CompletionOutcomeV1::Success);
    let next = d.tick(&c, NOW + 60_002).unwrap();
    assert_eq!(next["fired"].as_array().unwrap().len(), 1, "{next}");
    assert_eq!(a.starts.lock().unwrap().len(), 2);
    let again = d.tick(&c, NOW + 60_003).unwrap();
    assert!(again["fired"].as_array().unwrap().is_empty());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn stale_definition_deleted_and_running_delete_guards_are_durable() {
    let (p, d, a, _, c, w) = fixture();
    let id = created(&d, &c, &w);
    let path = format!("/api/codevalanche-desktop/automations/{id}");
    d.handle(req(
        &c,
        "POST",
        &format!("{path}/run"),
        json!({"workspaceRoot":w.root}),
        NOW + 1,
    ));
    let mut del = req(&c, "DELETE", &path, Value::Null, NOW + 2);
    del.query.push(("workspaceRoot".into(), w.root.clone()));
    assert_eq!(d.handle(del.clone()).status, 409);
    let first = a.starts.lock().unwrap()[0].clone();
    terminal(&a, &first, CompletionOutcomeV1::Success);
    d.poll(&c, NOW + 3).unwrap();
    del.now_ms = NOW + 4;
    assert_eq!(d.handle(del).status, 200);
    assert!(d.custody_snapshot().unwrap().authorities.is_empty());
    assert!(d.tick(&c, NOW + 5).unwrap()["fired"]
        .as_array()
        .unwrap()
        .is_empty());
    for entry in std::fs::read_dir(w.metadata_root.join("automations")).unwrap() {
        let entry = entry.unwrap();
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with("native-definitions-")
        {
            let cached: Vec<Value> =
                serde_json::from_slice(&std::fs::read(entry.path()).unwrap()).unwrap();
            assert!(
                cached.is_empty(),
                "deleted definitions must not permanently consume cache capacity"
            );
        }
    }
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn clock_regression_refuses_new_admission() {
    let (p, d, _, _, c, w) = fixture();
    let id = created(&d, &c, &w);
    let path = format!("/api/codevalanche-desktop/automations/{id}/run");
    assert_eq!(
        d.handle(req(
            &c,
            "POST",
            &path,
            json!({"workspaceRoot":w.root}),
            NOW + 100
        ))
        .status,
        200
    );
    let result = d.handle(req(
        &c,
        "POST",
        &path,
        json!({"workspaceRoot":w.root}),
        NOW + 50,
    ));
    assert_eq!(result.status, 503);
    assert_eq!(
        result.body["error"],
        "codevalanche_desktop_automation_delivery_unavailable:clock_regressed"
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn terminal_effect_proof_rejects_wrong_model_or_delivery() {
    let (p, d, a, _, c, w) = fixture();
    let id = created(&d, &c, &w);
    d.handle(req(
        &c,
        "POST",
        &format!("/api/codevalanche-desktop/automations/{id}/run"),
        json!({"workspaceRoot":w.root}),
        NOW + 1,
    ));
    let first = a.starts.lock().unwrap()[0].clone();
    terminal(&a, &first, CompletionOutcomeV1::Success);
    a.terminals.lock().unwrap()[0].selected_model_id = "different-model".into();
    assert_eq!(
        d.poll(&c, NOW + 2).unwrap_err().code,
        "native_agent_effect_proof_invalid"
    );
    assert!(d.custody_snapshot().unwrap().active.is_some());
    assert_eq!(
        WorkspaceStore::open(&w)
            .unwrap()
            .lock()
            .unwrap()
            .runs()
            .unwrap()[0]["outcome"],
        "running"
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn projection_replay_does_not_reopen_terminal_history() {
    let (p, d, a, _, c, w) = fixture();
    let id = created(&d, &c, &w);
    d.handle(req(
        &c,
        "POST",
        &format!("/api/codevalanche-desktop/automations/{id}/run"),
        json!({"workspaceRoot":w.root}),
        NOW + 1,
    ));
    let first = a.starts.lock().unwrap()[0].clone();
    terminal(&a, &first, CompletionOutcomeV1::Success);
    d.poll(&c, NOW + 2).unwrap();
    let store = codevalanche_automation_delivery::AuthorityStore::open(
        &p.join("profile/automation-delivery"),
    )
    .unwrap();
    store
        .transact(|s| {
            s.projection_generation += 1;
            s.projections.push(
                codevalanche_automation_delivery::AuthorityProjectionEventV1 {
                    projection_id: format!("aproj1_{}_{}", s.state_epoch, s.projection_generation),
                    kind: "delivery_claimed".into(),
                    authority_id: first.lease.authority_id.clone(),
                    delivery_id: Some(first.lease.delivery_id.clone()),
                    run_id: Some(first.lease.run_id.clone()),
                    scheduled_for_ms: None,
                    skip_reason: None,
                    outcome: None,
                    interrupted_by_restart: false,
                    completion_source: None,
                    occurred_at_ms: NOW + 1,
                    lease: Some(first.lease.clone()),
                },
            );
            Ok(())
        })
        .unwrap();
    d.poll(&c, NOW + 3).unwrap();
    assert_eq!(
        WorkspaceStore::open(&w)
            .unwrap()
            .lock()
            .unwrap()
            .runs()
            .unwrap()[0]["outcome"],
        "success"
    );
    assert_eq!(a.starts.lock().unwrap().len(), 1);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn acknowledged_success_retires_only_unreferenced_effect_evidence() {
    let (p, d, a, _, c, w) = fixture();
    let id = created(&d, &c, &w);
    d.handle(req(
        &c,
        "POST",
        &format!("/api/codevalanche-desktop/automations/{id}/run"),
        json!({"workspaceRoot":w.root}),
        NOW + 1,
    ));
    let first = a.starts.lock().unwrap()[0].clone();
    terminal(&a, &first, CompletionOutcomeV1::Success);
    d.poll(&c, NOW + 2).unwrap();
    assert!(WorkspaceStore::open(&w)
        .unwrap()
        .lock()
        .unwrap()
        .read::<Value>("native-success-evidence.json")
        .unwrap()
        .is_empty());
    assert!(d.custody_snapshot().unwrap().projections.is_empty());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn success_observed_after_lease_expiry_never_reexecutes_effects_on_retry() {
    let (p, d, a, _, c, w) = fixture();
    let mut draft = body(&w);
    draft["enabled"] = json!(true);
    draft["retryPolicy"] = json!({"strategy":"fixed","maxAttempts":2,"baseDelayMs":1000});
    let created = d.handle(req(
        &c,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft,
        NOW,
    ));
    let id = created.body["automation"]["id"].as_str().unwrap();
    d.handle(req(
        &c,
        "POST",
        &format!("/api/codevalanche-desktop/automations/{id}/run"),
        json!({"workspaceRoot":w.root}),
        NOW + 1,
    ));
    let first = a.starts.lock().unwrap()[0].clone();
    terminal(&a, &first, CompletionOutcomeV1::Success);
    d.poll(&c, NOW + 61_001).unwrap();
    let tick = d.tick(&c, NOW + 62_002).unwrap();
    assert_eq!(tick["retried"], json!([]), "{tick}");
    assert_eq!(a.starts.lock().unwrap().len(), 1);
    let rows = WorkspaceStore::open(&w).unwrap().lock().unwrap().runs().unwrap();
    assert_eq!(rows.len(), 1, "no synthetic retry for a verified success");
    assert_eq!(rows[0]["outcome"], "success");
    assert!(rows[0].get("retryScheduledFor").is_none());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn action_passthrough_keeps_unknown_fields_opaque() {
    let (p, d, _, _, c, w) = fixture();
    let id = created(&d, &c, &w);
    let r = d.handle(req(
        &c,
        "POST",
        &format!("/api/codevalanche-desktop/automations/{id}/run"),
        json!({"workspaceRoot":w.root,"enabled":"opaque future field","trigger":72}),
        NOW + 1,
    ));
    assert_eq!(r.status, 200, "{}", r.body);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn all_seven_route_methods_and_read_response_shapes() {
    let (p, d, _, _, c, w) = fixture();
    let id = created(&d, &c, &w);
    for (path, method) in [
        ("/api/codevalanche-desktop/automations".to_owned(), "DELETE"),
        (
            format!("/api/codevalanche-desktop/automations/{id}"),
            "POST",
        ),
        (
            format!("/api/codevalanche-desktop/automations/{id}/run"),
            "GET",
        ),
        (
            format!("/api/codevalanche-desktop/automations/{id}/retry"),
            "GET",
        ),
        (
            format!("/api/codevalanche-desktop/automations/{id}/cancel"),
            "GET",
        ),
        ("/api/codevalanche-desktop/automations/runs".into(), "POST"),
        (
            "/api/codevalanche-desktop/automations/tick".into(),
            "DELETE",
        ),
    ] {
        let r = d.handle(req(&c, method, &path, Value::Null, NOW));
        assert_eq!(r.status, 405, "{path}");
        assert!(r.allow.is_some());
    }
    let mut list = req(
        &c,
        "GET",
        "/api/codevalanche-desktop/automations",
        Value::Null,
        NOW,
    );
    list.query.push(("workspaceRoot".into(), w.root.clone()));
    let r = d.handle(list);
    assert_eq!(r.status, 200);
    assert_eq!(r.body["timeZone"], "Europe/Helsinki");
    for key in [
        "schedulerAlive",
        "lastTickAt",
        "lastTickFired",
        "lastTickSkipped",
        "lastTickError",
        "evidenceErrors",
        "automationErrors",
        "runningCount",
        "runningRunIds",
    ] {
        assert!(r.body["health"].get(key).is_some(), "health.{key}");
    }
    let item = &r.body["items"][0];
    for key in [
        "automation",
        "scheduleLabel",
        "nextRunAt",
        "running",
        "runningRunId",
        "cancelRequested",
        "lastRun",
        "currentAttempt",
        "pendingRetry",
        "retryAttemptsExhausted",
        "cooldownUntil",
        "schedulerError",
        "evidenceErrors",
    ] {
        assert!(item.get(key).is_some(), "{key}");
    }
    let mut ownership = req(
        &c,
        "GET",
        "/api/codevalanche-desktop/automations/runs",
        Value::Null,
        NOW,
    );
    ownership.query = vec![
        ("view".into(), "ownership".into()),
        ("workspaceRoot".into(), w.root.clone()),
        ("workspaceRoot".into(), "C:/unregistered".into()),
    ];
    let r = d.handle(ownership);
    assert_eq!(r.status, 200);
    assert_eq!(r.body["workspaces"][0]["ok"], true);
    assert_eq!(r.body["workspaces"][1]["ok"], false);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn corrupt_evidence_reports_diagnostic_without_inventing_healthy_status() {
    let (p, d, _, _, c, w) = fixture();
    created(&d, &c, &w);
    std::fs::write(
        w.metadata_root
            .join("automations/native-success-evidence.json"),
        b"{invalid",
    )
    .unwrap();
    let mut r = req(
        &c,
        "GET",
        "/api/codevalanche-desktop/automations",
        Value::Null,
        NOW,
    );
    r.query.push(("workspaceRoot".into(), w.root.clone()));
    let response = d.handle(r);
    assert_eq!(response.status, 200);
    assert_eq!(
        response.body["items"][0]["evidenceErrors"][0]["code"],
        "success_evidence_corrupt"
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn inventory_keeps_both_retry_roots_and_does_not_delay_schedule_for_cooldown() {
    let (p, d, a, _, c, w) = fixture();
    let mut draft = body(&w);
    draft["enabled"] = json!(true);
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
    draft["retryPolicy"] = json!({"strategy":"fixed","maxAttempts":2,"baseDelayMs":1000});
    draft["cooldown"] = json!({"enabled":true,"afterConsecutiveFailures":2,"cooldownMs":60_000});
    let created = d.handle(req(
        &c,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft,
        NOW,
    ));
    let id = created.body["automation"]["id"].as_str().unwrap();
    let path = format!("/api/codevalanche-desktop/automations/{id}/run");
    for i in 0..2 {
        assert_eq!(
            d.handle(req(
                &c,
                "POST",
                &path,
                json!({"workspaceRoot":w.root}),
                NOW + 1 + i * 2
            ))
            .status,
            200
        );
        let request = a.starts.lock().unwrap()[i as usize].clone();
        terminal(&a, &request, CompletionOutcomeV1::Failed);
        d.poll(&c, NOW + 2 + i * 2).unwrap();
    }
    d.tick(&c, NOW + 5).unwrap();
    let inventory = d.clock_inventory(&c, NOW + 5).unwrap();
    let deadlines = inventory["deadlines"].as_array().unwrap();
    assert_eq!(deadlines.len(), 3, "{inventory}");
    assert_eq!(deadlines.iter().filter(|d| d["kind"] == "retry").count(), 2);
    assert_eq!(
        deadlines.iter().find(|d| d["kind"] == "schedule").unwrap()["dueAtMs"],
        NOW + 60_000
    );
    assert!(deadlines
        .iter()
        .filter(|d| d["kind"] == "retry")
        .all(|d| d["dueAtMs"] == NOW + 60_004));
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn stale_misfire_policies_skip_or_catch_up_without_replaying_backlog() {
    for (policy, expected) in [("skip", 0), ("run_once", 1)] {
        let (p, d, a, _, c, w) = fixture();
        let mut draft = body(&w);
        draft["enabled"] = json!(true);
        draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
        draft["misfirePolicy"] = json!(policy);
        assert_eq!(
            d.handle(req(
                &c,
                "POST",
                "/api/codevalanche-desktop/automations",
                draft,
                NOW
            ))
            .status,
            200
        );
        d.tick(&c, NOW).unwrap();
        let tick = d.tick(&c, NOW + 30 * 60_000).unwrap();
        assert_eq!(a.starts.lock().unwrap().len(), expected, "{tick}");
        if policy == "skip" {
            assert_eq!(tick["skipped"][0]["skipReason"], "misfire_policy")
        } else {
            assert_eq!(a.starts.lock().unwrap()[0].run["triggerFired"], "catch_up")
        };
        d.tick(&c, NOW + 30 * 60_000 + 1).unwrap();
        assert_eq!(a.starts.lock().unwrap().len(), expected);
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn failed_tick_does_not_age_archive_or_start_housekeeping() {
    let (p, d, _, b, c, w) = fixture();
    created(&d, &c, &w);
    std::fs::write(
        w.metadata_root.join("automations/automations.json"),
        b"{bad",
    )
    .unwrap();
    assert!(d.run_beat(&c, NOW + 1).is_err());
    assert!(b.events.lock().unwrap().is_empty());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn native_running_observation_survives_domain_restart_and_expired_fence_blocks_duplicate() {
    let (p, d, a, b, c, w) = fixture();
    let id = created(&d, &c, &w);
    let path = format!("/api/codevalanche-desktop/automations/{id}/run");
    assert_eq!(
        d.handle(req(
            &c,
            "POST",
            &path,
            json!({"workspaceRoot":w.root}),
            NOW + 1
        ))
        .status,
        200
    );
    drop(d);
    *a.running.lock().unwrap() = true;
    let d = AutomationDomain::open(
        p.join("profile"),
        Arc::new(Projects(w.clone())),
        a.clone(),
        b,
    )
    .unwrap();
    d.poll(&c, NOW + 20_000).unwrap();
    assert_eq!(
        d.custody_snapshot()
            .unwrap()
            .active
            .unwrap()
            .lease_expires_at_ms,
        NOW + 80_000
    );
    let refused = d.handle(req(
        &c,
        "POST",
        &path,
        json!({"workspaceRoot":w.root}),
        NOW + 80_001,
    ));
    assert_eq!(refused.status, 409, "{}", refused.body);
    assert_eq!(
        refused.body["error"],
        "native_agent_running_after_lease_expiry"
    );
    assert_eq!(a.starts.lock().unwrap().len(), 1);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn unknown_execution_after_restart_requires_reconciliation_before_manual_admission() {
    let (p, d, a, b, c, w) = fixture();
    let id = created(&d, &c, &w);
    let path = format!("/api/codevalanche-desktop/automations/{id}/run");
    d.handle(req(
        &c,
        "POST",
        &path,
        json!({"workspaceRoot":w.root}),
        NOW + 1,
    ));
    drop(d);
    let d = AutomationDomain::open(
        p.join("profile"),
        Arc::new(Projects(w.clone())),
        a.clone(),
        b,
    )
    .unwrap();
    let refused = d.handle(req(
        &c,
        "POST",
        &path,
        json!({"workspaceRoot":w.root}),
        NOW + 61_001,
    ));
    assert_eq!(refused.status, 503, "{}", refused.body);
    assert_eq!(
        refused.body["error"],
        "native_agent_execution_reconciliation_required"
    );
    assert!(d.custody_snapshot().unwrap().active.is_some());
    assert_eq!(a.starts.lock().unwrap().len(), 1);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn clock_inventory_refuses_unstaged_or_timezone_stale_authority() {
    let (p, d, a, b, c, w) = fixture();
    let mut draft = body(&w);
    draft["enabled"] = json!(false);
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
    let created = d.handle(req(
        &c,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft,
        NOW,
    ));
    assert_eq!(created.status, 200);
    let path = format!(
        "/api/codevalanche-desktop/automations/{}",
        created.body["automation"]["id"].as_str().unwrap()
    );
    // Explicit resume now stages at the owner's clock, before the next beat.
    assert_eq!(
        d.handle(req(
            &c,
            "PATCH",
            &path,
            json!({"workspaceRoot":w.root,"enabled":true}),
            NOW
        ))
        .status,
        200
    );
    assert_eq!(d.clock_inventory(&c, NOW).unwrap()["blocked"], false);
    // A definition imported without native custody is still genuinely
    // unstaged. It must block the clock until the first sync.
    {
        let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
        let mut rows = g.definitions().unwrap();
        let mut imported = rows[0].clone();
        imported.id = "atm_unstaged".into();
        rows.push(imported);
        g.write_definitions(&rows).unwrap();
    }
    assert_eq!(d.clock_inventory(&c, NOW).unwrap()["blocked"], true);
    d.tick(&c, NOW).unwrap();
    assert_eq!(d.clock_inventory(&c, NOW).unwrap()["blocked"], false);
    drop(d);
    let mut changed = w.clone();
    changed.time_zone = "UTC".into();
    let d = AutomationDomain::open(p.join("profile"), Arc::new(Projects(changed)), a, b).unwrap();
    assert_eq!(d.clock_inventory(&c, NOW).unwrap()["blocked"], true);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn concurrent_http_ticks_and_native_scheduler_claim_one_delivery_and_execute_once() {
    use chrono::Timelike;
    use std::{
        sync::{mpsc, Barrier},
        time::Duration,
    };
    let (p, domain, a, b, c, w) = fixture();
    let d = Arc::new(domain);
    let now = chrono::Utc::now().timestamp_millis();
    let local = chrono::Utc::now().with_timezone(&w.time_zone.parse::<chrono_tz::Tz>().unwrap());
    let mut draft = body(&w);
    draft["enabled"] = json!(true);
    draft["trigger"] =
        json!({"type":"schedule","preset":"hourly","time":format!("0:{:02}",local.minute())});
    assert_eq!(
        d.handle(req(
            &c,
            "POST",
            "/api/codevalanche-desktop/automations",
            draft,
            now - 60_000
        ))
        .status,
        200
    );
    d.tick(&c, now - 60_000).unwrap();
    let gate = Arc::new(Barrier::new(2));
    *a.start_gate.lock().unwrap() = Some(gate.clone());
    let first_domain = d.clone();
    let first_context = c.clone();
    let first = std::thread::spawn(move || {
        first_domain.handle(req(
            &first_context,
            "POST",
            "/api/codevalanche-desktop/automations/tick",
            Value::Null,
            now,
        ))
    });
    gate.wait();
    let (snapshot_tx, snapshot_rx) = mpsc::channel();
    let second_domain = d.clone();
    let second_context = c.clone();
    let second = std::thread::spawn(move || {
        let response = second_domain.handle(req(
            &second_context,
            "POST",
            "/api/codevalanche-desktop/automations/tick",
            Value::Null,
            now,
        ));
        snapshot_tx.send(response).unwrap();
    });
    let overlapping = snapshot_rx.recv_timeout(Duration::from_millis(500));
    let provider_context = c.clone();
    let service = AutomationBeatService::start(
        d.clone(),
        Arc::new(move || Ok(provider_context.clone())),
        Duration::from_secs(60),
    )
    .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_millis(500);
    while b.events.lock().unwrap().is_empty() && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    let scheduler_completed_while_busy = !b.events.lock().unwrap().is_empty();
    let persisted_claim = d.custody_snapshot().unwrap();
    gate.wait();
    let first = first.join().unwrap();
    second.join().unwrap();
    service.stop().unwrap();
    let overlapping =
        overlapping.expect("second HTTP tick must return alreadyTicking while executor is blocked");
    assert_eq!(overlapping.body["alreadyTicking"], true);
    assert!(
        scheduler_completed_while_busy,
        "native scheduler must share the reentrant tick gate"
    );
    assert_eq!(first.status, 200, "{}", first.body);
    assert_eq!(first.body["fired"].as_array().unwrap().len(), 1);
    assert!(first.body["fired"][0]["scheduledFor"].is_string());
    assert!(first.body["fired"][0].get("conversationId").is_none());
    assert_eq!(persisted_claim.generation, 1);
    assert!(persisted_claim.active.is_some());
    assert_eq!(a.starts.lock().unwrap().len(), 1);
    let rows = WorkspaceStore::open(&w)
        .unwrap()
        .lock()
        .unwrap()
        .runs()
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["outcome"], "running");
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn auto_model_routing_and_native_terminal_metadata_survive_projection() {
    let (p, d, a, _, c, w) = fixture();
    let mut draft = body(&w);
    draft["modelId"] = json!("auto");
    let metadata = json!({"resolvedModelId":"creator-local:qwen","modelRouting":{"fallbackChain":[],"attempts":[{"modelId":"creator-local:qwen"}],"executedModelId":"creator-local:qwen"}});
    *a.start_metadata.lock().unwrap() = metadata.as_object().unwrap().clone();
    let response = d.handle(req(
        &c,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft,
        NOW,
    ));
    let id = response.body["automation"]["id"].as_str().unwrap();
    assert_eq!(
        d.handle(req(
            &c,
            "POST",
            &format!("/api/codevalanche-desktop/automations/{id}/run"),
            json!({"workspaceRoot":w.root}),
            NOW + 1
        ))
        .status,
        200
    );
    let rows = WorkspaceStore::open(&w)
        .unwrap()
        .lock()
        .unwrap()
        .runs()
        .unwrap();
    assert_eq!(rows[0]["resolvedModelId"], "creator-local:qwen");
    let first = a.starts.lock().unwrap()[0].clone();
    terminal(&a, &first, CompletionOutcomeV1::WaitingReview);
    let mut meta = metadata.as_object().unwrap().clone();
    meta.insert("worktreePath".into(), json!("native-test-worktree"));
    meta.insert("cancelEscalated".into(), json!(true));
    a.terminals.lock().unwrap()[0].run_metadata = meta;
    d.poll(&c, NOW + 2).unwrap();
    let rows = WorkspaceStore::open(&w)
        .unwrap()
        .lock()
        .unwrap()
        .runs()
        .unwrap();
    assert_eq!(rows[0]["outcome"], "waiting_review");
    assert_eq!(rows[0]["worktreePath"], "native-test-worktree");
    assert_eq!(rows[0]["cancelEscalated"], true);
    assert_eq!(rows[0]["resolvedModelId"], "creator-local:qwen");
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn model_routing_never_records_a_fallback_it_cannot_execute() {
    let (p, d, a, _, c, w) = fixture();
    let id = created(&d, &c, &w);
    d.handle(req(
        &c,
        "POST",
        &format!("/api/codevalanche-desktop/automations/{id}/run"),
        json!({"workspaceRoot":w.root}),
        NOW + 1,
    ));
    let first = a.starts.lock().unwrap()[0].clone();
    terminal(&a, &first, CompletionOutcomeV1::Success);
    a.terminals.lock().unwrap()[0].run_metadata =
        json!({"modelRouting":{"fallbackChain":["other:model"]}})
            .as_object()
            .unwrap()
            .clone();
    assert_eq!(
        d.poll(&c, NOW + 2).unwrap_err().code,
        "automation_model_routing_overclaim"
    );
    assert!(d.custody_snapshot().unwrap().active.is_some());
    assert_eq!(
        WorkspaceStore::open(&w)
            .unwrap()
            .lock()
            .unwrap()
            .runs()
            .unwrap()[0]["outcome"],
        "running"
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn scheduler_renews_live_lease_between_minute_beats_without_reexecuting() {
    use std::time::Duration;
    let (p, domain, a, b, c, w) = fixture();
    let d = Arc::new(domain);
    let now = chrono::Utc::now().timestamp_millis();
    let response = d.handle(req(
        &c,
        "POST",
        "/api/codevalanche-desktop/automations",
        body(&w),
        now,
    ));
    let id = response.body["automation"]["id"].as_str().unwrap();
    assert_eq!(
        d.handle(req(
            &c,
            "POST",
            &format!("/api/codevalanche-desktop/automations/{id}/run"),
            json!({"workspaceRoot":w.root}),
            now + 1
        ))
        .status,
        200
    );
    let context = c.clone();
    let service = AutomationBeatService::start_with_poll_interval(
        d.clone(),
        Arc::new(move || Ok(context.clone())),
        Duration::from_secs(60),
        Duration::from_millis(10),
    )
    .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while d
        .custody_snapshot()
        .unwrap()
        .active
        .unwrap()
        .heartbeat_at_ms
        <= now + 5
        && std::time::Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(5));
    }
    service.stop().unwrap();
    let lease = d.custody_snapshot().unwrap().active.unwrap();
    assert!(lease.heartbeat_at_ms > now + 5);
    assert!(lease.lease_expires_at_ms > now + 60_001);
    assert_eq!(a.starts.lock().unwrap().len(), 1);
    assert_eq!(
        b.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.as_str() == "archive")
            .count(),
        1
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn delete_removes_history_and_occurrences_only_for_deleted_automation() {
    let (p, d, a, _, c, w) = fixture();
    let deleted_id = created(&d, &c, &w);
    let kept_id = created(&d, &c, &w);
    let deleted_path = format!("/api/codevalanche-desktop/automations/{deleted_id}");
    assert_eq!(
        d.handle(req(
            &c,
            "POST",
            &format!("{deleted_path}/run"),
            json!({"workspaceRoot":w.root}),
            NOW + 1
        ))
        .status,
        200
    );
    let completed = a.starts.lock().unwrap()[0].clone();
    terminal(&a, &completed, CompletionOutcomeV1::Success);
    d.poll(&c, NOW + 2).unwrap();
    assert_eq!(
        d.handle(req(
            &c,
            "POST",
            &format!("/api/codevalanche-desktop/automations/{kept_id}/run"),
            json!({"workspaceRoot":w.root}),
            NOW + 3
        ))
        .status,
        200
    );
    let active = d.custody_snapshot().unwrap().active.unwrap();
    let kept_evidence;
    {
        let store = WorkspaceStore::open(&w).unwrap();
        let g = store.lock().unwrap();
        let notes = [(&deleted_id, "deleted-note"), (&kept_id, "kept-note")].into_iter().map(|(id, projection)|json!({"projectionId":projection,"authorityId":format!("adv1:{}:{id}",workspace_digest(&w.root)),"automationId":id,"scheduledForMs":NOW,"occurredAtMs":NOW+4,"skipReason":"misfire_policy"})).collect::<Vec<_>>();
        g.write("occurrence-notes.json", &notes).unwrap();
        // A genuine active delivery with an independently persisted terminal
        // receipt whose custody completion has not yet been acknowledged.
        let mut proof = g
            .runs()
            .unwrap()
            .into_iter()
            .find(|run| run["runId"] == active.run_id)
            .unwrap();
        proof["outcome"] = json!("success");
        proof["finishedAt"] = json!(iso(NOW + 4).unwrap());
        proof["effectProofId"] = json!("unacknowledged-native-effect");
        kept_evidence = vec![proof];
        g.write("native-success-evidence.json", &kept_evidence)
            .unwrap();
    }
    let mut deletion = req(&c, "DELETE", &deleted_path, Value::Null, NOW + 5);
    deletion
        .query
        .push(("workspaceRoot".into(), w.root.clone()));
    let result = d.handle(deletion);
    assert_eq!(result.status, 200, "{}", result.body);
    let mut history = req(
        &c,
        "GET",
        "/api/codevalanche-desktop/automations/runs",
        Value::Null,
        NOW + 6,
    );
    history.query.push(("workspaceRoot".into(), w.root.clone()));
    let plain = d.handle(history.clone());
    assert_eq!(
        plain.body["runs"].as_array().unwrap().len(),
        1,
        "{}",
        plain.body
    );
    assert_eq!(plain.body["runs"][0]["automationId"], kept_id);
    assert_eq!(plain.body["occurrences"].as_array().unwrap().len(), 1);
    history
        .query
        .push(("automationId".into(), deleted_id.clone()));
    let filtered = d.handle(history.clone());
    assert!(filtered.body["runs"].as_array().unwrap().is_empty());
    assert!(filtered.body["occurrences"].as_array().unwrap().is_empty());
    history.query.retain(|(key, _)| key != "automationId");
    history.query.push(("view".into(), "ownership".into()));
    let ownership = d.handle(history);
    assert_eq!(
        ownership.body["workspaces"][0]["runs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        ownership.body["workspaces"][0]["runs"][0]["automationId"],
        kept_id
    );
    let store = WorkspaceStore::open(&w).unwrap();
    let g = store.lock().unwrap();
    let raw_notes: Vec<Value> = g.read("occurrence-notes.json").unwrap();
    assert_eq!(raw_notes.len(), 1);
    assert_eq!(raw_notes[0]["automationId"], kept_id);
    assert_eq!(
        g.read::<Value>("native-success-evidence.json").unwrap(),
        kept_evidence
    );
    assert_eq!(d.custody_snapshot().unwrap().active.unwrap(), active);
    assert_eq!(a.starts.lock().unwrap().len(), 2);
    drop(g);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn restart_replays_durable_cancel_for_exact_run_without_canceling_its_successor() {
    let (p, d, a, b, c, w) = fixture();
    let id = created(&d, &c, &w);
    let path = format!("/api/codevalanche-desktop/automations/{id}");
    assert_eq!(
        d.handle(req(
            &c,
            "POST",
            &format!("{path}/run"),
            json!({"workspaceRoot":w.root}),
            NOW + 1
        ))
        .status,
        200
    );
    let first = a.starts.lock().unwrap()[0].clone();
    let fence = d.custody_snapshot().unwrap().active.unwrap();
    {
        let store = WorkspaceStore::open(&w).unwrap();
        let g = store.lock().unwrap();
        let mut row = g
            .runs()
            .unwrap()
            .into_iter()
            .find(|r| r["runId"] == first.lease.run_id)
            .unwrap();
        row["cancelRequestedAt"] = json!(iso(NOW + 2).unwrap());
        g.upsert_run(row).unwrap();
    }
    // Crash after durable intent and before the only native-owner call.
    drop(d);
    *a.running.lock().unwrap() = true;
    let d = AutomationDomain::open(
        p.join("profile"),
        Arc::new(Projects(w.clone())),
        a.clone(),
        b,
    )
    .unwrap();
    assert_eq!(d.poll(&c, NOW + 3).unwrap(), 0);
    assert_eq!(
        a.cancel_accepts.lock().unwrap().as_slice(),
        [first.lease.run_id.as_str()]
    );
    let active = d.custody_snapshot().unwrap().active.unwrap();
    assert_eq!(active.claim_id, fence.claim_id);
    assert_eq!(active.delivery_id, fence.delivery_id);
    assert_eq!(active.run_id, fence.run_id);
    assert_eq!(active.heartbeat_at_ms, NOW + 3);
    assert_eq!(a.starts.lock().unwrap().len(), 1);
    assert_eq!(
        WorkspaceStore::open(&w)
            .unwrap()
            .lock()
            .unwrap()
            .runs()
            .unwrap()[0]["outcome"],
        "running"
    );
    d.poll(&c, NOW + 4).unwrap();
    assert_eq!(
        a.cancels.lock().unwrap().len(),
        1,
        "accepted intent need not be delivered again in the same process"
    );
    *a.running.lock().unwrap() = false;
    terminal(&a, &first, CompletionOutcomeV1::Canceled);
    d.poll(&c, NOW + 5).unwrap();
    assert_eq!(
        d.handle(req(
            &c,
            "POST",
            &format!("{path}/run"),
            json!({"workspaceRoot":w.root}),
            NOW + 6
        ))
        .status,
        200
    );
    let successor = a.starts.lock().unwrap()[1].clone();
    *a.running.lock().unwrap() = true;
    d.poll(&c, NOW + 7).unwrap();
    let stale = d.handle(req(
        &c,
        "POST",
        &format!("{path}/cancel"),
        json!({"workspaceRoot":w.root,"runId":first.lease.run_id}),
        NOW + 8,
    ));
    assert_eq!(stale.status, 409);
    assert_eq!(a.cancels.lock().unwrap().len(), 1);
    let next = d.handle(req(
        &c,
        "POST",
        &format!("{path}/cancel"),
        json!({"workspaceRoot":w.root,"runId":successor.lease.run_id}),
        NOW + 9,
    ));
    assert_eq!(next.status, 200, "{}", next.body);
    d.poll(&c, NOW + 10).unwrap();
    assert_eq!(
        a.cancel_accepts.lock().unwrap().as_slice(),
        [first.lease.run_id.as_str(), successor.lease.run_id.as_str()]
    );
    assert_eq!(
        d.custody_snapshot().unwrap().active.unwrap().run_id,
        successor.lease.run_id
    );
    assert_eq!(a.starts.lock().unwrap().len(), 2);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn transient_cancel_rejection_retries_durable_intent_while_renewing_exact_fence() {
    let (p, d, a, b, c, w) = fixture();
    let id = created(&d, &c, &w);
    let path = format!("/api/codevalanche-desktop/automations/{id}");
    d.handle(req(
        &c,
        "POST",
        &format!("{path}/run"),
        json!({"workspaceRoot":w.root}),
        NOW + 1,
    ));
    let first = a.starts.lock().unwrap()[0].clone();
    *a.cancel_failures.lock().unwrap() = 2;
    let rejected = d.handle(req(
        &c,
        "POST",
        &format!("{path}/cancel"),
        json!({"workspaceRoot":w.root,"runId":first.lease.run_id}),
        NOW + 2,
    ));
    assert_eq!(rejected.status, 503);
    assert!(a.cancel_accepts.lock().unwrap().is_empty());
    drop(d);
    *a.running.lock().unwrap() = true;
    let d = AutomationDomain::open(
        p.join("profile"),
        Arc::new(Projects(w.clone())),
        a.clone(),
        b,
    )
    .unwrap();
    assert_eq!(
        d.poll(&c, NOW + 3).unwrap_err().code,
        "native_cancel_temporarily_unavailable"
    );
    let active = d.custody_snapshot().unwrap().active.unwrap();
    assert_eq!(active.claim_id, first.lease.claim_id);
    assert_eq!(active.heartbeat_at_ms, NOW + 3);
    assert_eq!(d.poll(&c, NOW + 4).unwrap(), 0);
    d.poll(&c, NOW + 5).unwrap();
    assert_eq!(
        a.cancels.lock().unwrap().as_slice(),
        [
            first.lease.run_id.as_str(),
            first.lease.run_id.as_str(),
            first.lease.run_id.as_str()
        ]
    );
    assert_eq!(
        a.cancel_accepts.lock().unwrap().as_slice(),
        [first.lease.run_id.as_str()]
    );
    assert!(d.custody_snapshot().unwrap().active.is_some());
    assert_eq!(a.starts.lock().unwrap().len(), 1);
    assert_eq!(
        WorkspaceStore::open(&w)
            .unwrap()
            .lock()
            .unwrap()
            .runs()
            .unwrap()[0]["outcome"],
        "running"
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

/// Scheduling semantics approved by the owner (LOT2 0010/0011), tested on the
/// real `AutomationDomain::tick` over `claim_due`, with Node's planner
/// (`scripts/fn7/automation-scheduling-oracle.mts`, fixture
/// `automation-scheduling-node.json`) as the source of the expected values:
/// a missed run happens once when the app is back, a slot twenty minutes old is
/// run under the default policy (no 150 s skip), a second automation due while
/// one runs waits its turn instead of being skipped, the skip policy keeps its
/// honest skip, and every run starts as the signed-in user.
///
/// One difference is deliberate and asserted: when the SAME automation comes
/// due while its own run is still going, Node's (dead) planner records a
/// `previous_run_running` skip and drops the slot; the Rust authority defers it
/// and runs it as soon as that run ends (the owner's wording: overlaps queue).
#[test]
fn scheduling_semantics_replay_nodes_planner_oracle() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../tests/fixtures/fn7-automations/automation-scheduling-node.json");
    let fx: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let t0 = fx["t0Ms"].as_i64().unwrap();
    assert_eq!(t0, NOW);
    for case in fx["cases"].as_array().unwrap() {
        let label = case["name"].as_str().unwrap();
        let (p, d, a, _, c, w) = fixture();
        let mut ids = std::collections::BTreeMap::new();
        for spec in case["automations"].as_array().unwrap() {
            let key = spec["key"].as_str().unwrap();
            let mut draft = body(&w);
            draft["name"] = json!(key);
            draft["enabled"] = json!(true);
            draft["trigger"] = spec["trigger"].clone();
            draft["misfirePolicy"] = spec["misfirePolicy"].clone();
            let r = d.handle(req(&c, "POST", "/api/codevalanche-desktop/automations", draft, t0));
            assert_eq!(r.status, 200, "{label}: {}", r.body);
            ids.insert(key.to_owned(), r.body["automation"]["id"].as_str().unwrap().to_owned());
        }
        let key_of = |id: &str| ids.iter().find(|(_, v)| v.as_str() == id).map(|(k, _)| k.clone()).unwrap();
        d.tick(&c, t0).unwrap();
        // Slots Rust owes after a same-automation overlap (Node drops them).
        let mut owed: std::collections::BTreeMap<String, i64> = Default::default();
        let mut previous = t0;
        for (index, step) in case["steps"].as_array().unwrap().iter().enumerate() {
            for key in step["finish"].as_array().unwrap() {
                let key = key.as_str().unwrap();
                let running = a
                    .starts
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|s| s.definition["name"] == key)
                    .find(|s| !a.terminals.lock().unwrap().iter().any(|t| t.run_id == s.lease.run_id))
                    .cloned()
                    .unwrap_or_else(|| panic!("{label} step {index}: nothing of {key} is running"));
                terminal(&a, &running, CompletionOutcomeV1::Success);
            }
            let before = a.starts.lock().unwrap().len();
            let at = step["atMs"].as_i64().unwrap();
            // The agent reports a run still going until its terminal is recorded.
            let live = a.starts.lock().unwrap().iter().any(|s| !a.terminals.lock().unwrap().iter().any(|t| t.run_id == s.lease.run_id));
            *a.running.lock().unwrap() = live;
            // The app's minute beat renews the live run's lease between the planner's
            // steps; those beats decide nothing here (the run holds the only slot).
            if live {
                let mut beat = previous + 60_000;
                while beat < at {
                    d.tick(&c, beat).unwrap();
                    beat += 60_000;
                }
            }
            previous = at;
            let tick = d.tick(&c, at).unwrap();
            let started: Vec<ExecutionRequest> = a.starts.lock().unwrap()[before..].to_vec();

            // What Node planned, as (key, slot, label) of fires and honest skips.
            let mut expected_fires: Vec<(String, i64, &str)> = vec![];
            let mut expected_skips: Vec<(String, i64)> = vec![];
            for decision in step["decisions"].as_array().unwrap() {
                let key = decision["automationId"].as_str().unwrap().to_owned();
                let slot = decision["scheduledForMs"].as_i64().unwrap();
                match (decision["action"].as_str().unwrap(), decision["skipReason"].as_str()) {
                    ("fire", _) => expected_fires.push((key, slot, if decision["catchUp"] == true { "catch_up" } else { "schedule" })),
                    ("skip", Some("previous_run_running")) => {
                        owed.insert(key, slot);
                    }
                    ("skip", Some("computer_asleep" | "app_closed")) => expected_skips.push((key, slot)),
                    other => panic!("{label}: unexpected planner decision {other:?}"),
                }
            }
            // A slot owed from an overlap runs once the automation's own run has ended.
            let mut owed_now = vec![];
            for (key, slot) in owed.clone() {
                let running_before_this_tick = a.starts.lock().unwrap()[..before].iter().any(|s| {
                    s.definition["name"] == key.as_str() && !a.terminals.lock().unwrap().iter().any(|t| t.run_id == s.lease.run_id)
                });
                if !running_before_this_tick {
                    owed_now.push((key.clone(), slot));
                    owed.remove(&key);
                }
            }
            for (key, slot) in &owed_now {
                // The deferred slot is claimed as it was (a catch-up when stale).
                expected_fires.push((key.clone(), *slot, if at - *slot > 150_000 { "catch_up" } else { "schedule" }));
            }

            let mut fired: Vec<(String, i64)> = tick["fired"]
                .as_array()
                .unwrap()
                .iter()
                .map(|f| (key_of(f["automationId"].as_str().unwrap()), millis(f["scheduledFor"].as_str().unwrap()).unwrap()))
                .collect();
            fired.sort();
            let mut want: Vec<(String, i64)> = expected_fires.iter().map(|(k, s, _)| (k.clone(), *s)).collect();
            want.sort();
            assert_eq!(fired, want, "{label} step {index}: fired slots\n{tick}");
            assert_eq!(started.len(), want.len(), "{label} step {index}: one run per fire");
            for (key, slot, kind) in &expected_fires {
                let run = started.iter().find(|s| s.definition["name"] == key.as_str()).unwrap_or_else(|| panic!("{label} step {index}: {key} did not start"));
                assert_eq!(run.run["triggerFired"], *kind, "{label} step {index}: {key} slot {slot}");
                // Runs start as the signed-in user, with no lease or fingerprint of the user's making.
                assert_eq!(run.context.user_id, c.user_id, "{label}: the run starts as the signed-in user");
            }
            // Honest skips (the opt-in policy) are the only non-deferral skips.
            let mut skipped: Vec<(String, i64)> = tick["skipped"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|s| s["skipReason"] != "previous_run_running")
                .map(|s| {
                    assert_eq!(s["skipReason"], "misfire_policy", "{label} step {index}");
                    (key_of(s["automationId"].as_str().unwrap()), millis(s["scheduledFor"].as_str().unwrap()).unwrap())
                })
                .collect();
            skipped.sort();
            expected_skips.sort();
            assert_eq!(skipped, expected_skips, "{label} step {index}: skipped slots\n{tick}");
            // A deferral is never a lost slot: whatever was deferred stays owed to its automation.
            for s in tick["skipped"].as_array().unwrap().iter().filter(|s| s["skipReason"] == "previous_run_running") {
                let key = key_of(s["automationId"].as_str().unwrap());
                let slot = millis(s["scheduledFor"].as_str().unwrap()).unwrap();
                assert!(fired.iter().all(|(k, _)| *k != key), "{label} step {index}: {key} is both deferred and fired");
                if let Some(planned) = case["steps"].as_array().unwrap().iter().skip(index + 1).find_map(|later| {
                    later["decisions"].as_array().unwrap().iter().find(|dd| dd["automationId"] == key.as_str() && dd["action"] == "fire").map(|dd| dd["scheduledForMs"].as_i64().unwrap())
                }) {
                    // The queued automation runs for the slot it was owed or a newer one (the newest wins).
                    assert!(planned >= slot, "{label}: Node runs the queued automation later, no earlier than the slot Rust deferred");
                }
            }
        }
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn newly_created_schedule_keeps_the_first_slot_when_its_first_beat_is_late() {
    let (p, domain, agent, _, context, workspace) = fixture();
    // These relative times match T137's admitted server timeline. The native
    // heartbeat precedes creation, and the next 60s beat crosses the due minute.
    domain.tick(&context, NOW + 3_992).unwrap();
    let mut draft = body(&workspace);
    draft["enabled"] = json!(true);
    draft["harnessId"] = json!("codex");
    draft["modelId"] = json!("codex:gpt-6-sol");
    draft["nativePermission"] = json!({"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}});
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
    let created = domain.handle(req(
        &context,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft,
        NOW + 7_607,
    ));
    assert_eq!(created.status, 200, "{}", created.body);
    assert!(
        agent.starts.lock().unwrap().is_empty(),
        "saving a schedule grants no immediate execution"
    );
    let tick = domain.tick(&context, NOW + 63_992).unwrap();
    assert_eq!(
        tick["fired"].as_array().unwrap().len(),
        1,
        "the first acknowledged future slot must survive a late first beat: {tick}"
    );
    assert_eq!(tick["fired"][0]["scheduledFor"], iso(NOW + 60_000).unwrap());
    let runs = WorkspaceStore::open(&workspace)
        .unwrap()
        .lock()
        .unwrap()
        .runs()
        .unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0]["triggerFired"], "schedule");
    assert_eq!(runs[0]["scheduledFor"], iso(NOW + 60_000).unwrap());
    *agent.running.lock().unwrap() = true;
    domain.tick(&context, NOW + 64_000).unwrap();
    assert_eq!(
        agent.starts.lock().unwrap().len(),
        1,
        "the occurrence is admitted exactly once"
    );
    drop(domain);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn creating_a_schedule_after_a_slot_does_not_replay_pre_creation_history() {
    let (p, domain, agent, _, context, workspace) = fixture();
    let mut draft = body(&workspace);
    draft["enabled"] = json!(true);
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:00"});
    let created = domain.handle(req(
        &context,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft,
        NOW + 7_607,
    ));
    assert_eq!(created.status, 200, "{}", created.body);
    let tick = domain.tick(&context, NOW + 63_992).unwrap();
    assert!(
        tick["fired"].as_array().unwrap().is_empty(),
        "a due slot before server creation was never owed"
    );
    assert!(agent.starts.lock().unwrap().is_empty());
    drop(domain);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn a_disabled_schedule_reactivates_at_its_existing_boundary_without_old_replay() {
    let (p, domain, agent, _, context, workspace) = fixture();
    let mut draft = body(&workspace);
    draft["enabled"] = json!(true);
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
    let created = domain.handle(req(
        &context,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft,
        NOW,
    ));
    assert_eq!(created.status, 200);
    let path = format!(
        "/api/codevalanche-desktop/automations/{}",
        created.body["automation"]["id"].as_str().unwrap()
    );
    assert_eq!(
        domain
            .handle(req(
                &context,
                "PATCH",
                &path,
                json!({"workspaceRoot":workspace.root,"enabled":false}),
                NOW + 20_000
            ))
            .status,
        200
    );
    domain.tick(&context, NOW + 30_000).unwrap();
    assert_eq!(
        domain
            .handle(req(
                &context,
                "PATCH",
                &path,
                json!({"workspaceRoot":workspace.root,"enabled":true}),
                NOW + 80_000
            ))
            .status,
        200
    );
    let tick = domain.tick(&context, NOW + 80_001).unwrap();
    assert!(
        tick["fired"].as_array().unwrap().is_empty(),
        "a paused task owes no occurrence from the pause"
    );
    assert!(agent.starts.lock().unwrap().is_empty());
    let next = domain.tick(&context, NOW + 3_660_001).unwrap();
    assert_eq!(next["fired"].as_array().unwrap().len(), 1);
    assert_eq!(
        next["fired"][0]["scheduledFor"],
        iso(NOW + 3_660_000).unwrap()
    );
    drop(domain);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn active_edits_keep_the_existing_fresh_occurrence_contract() {
    let (p, domain, agent, _, context, workspace) = fixture();
    let mut draft = body(&workspace);
    draft["enabled"] = json!(true);
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
    let created = domain.handle(req(
        &context,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft,
        NOW,
    ));
    assert_eq!(created.status, 200);
    let path = format!(
        "/api/codevalanche-desktop/automations/{}",
        created.body["automation"]["id"].as_str().unwrap()
    );
    let edited = domain.handle(req(
        &context,
        "PATCH",
        &path,
        json!({"workspaceRoot":workspace.root,"instructions":"edited schedule instructions"}),
        NOW + 30_000,
    ));
    assert_eq!(edited.status, 200);
    let tick = domain.tick(&context, NOW + 63_992).unwrap();
    assert_eq!(tick["fired"].as_array().unwrap().len(), 1);
    let starts = agent.starts.lock().unwrap();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].definition["revision"], 2);
    assert_eq!(
        starts[0].definition["instructions"],
        "edited schedule instructions"
    );
    assert_eq!(starts[0].run["scheduledFor"], iso(NOW + 60_000).unwrap());
    drop(starts);
    drop(domain);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn regressed_creation_clock_refuses_activation_before_definition_publication() {
    let (p, domain, agent, _, context, workspace) = fixture();
    let mut draft = body(&workspace);
    draft["enabled"] = json!(true);
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
    let first = domain.handle(req(
        &context,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft.clone(),
        NOW + 20_000,
    ));
    assert_eq!(first.status, 200);
    let rejected = domain.handle(req(
        &context,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft,
        NOW + 19_000,
    ));
    assert_eq!(rejected.status, 503);
    assert!(rejected.body["error"]
        .as_str()
        .unwrap()
        .ends_with(":clock_regressed"));
    let definitions = WorkspaceStore::open(&workspace)
        .unwrap()
        .lock()
        .unwrap()
        .definitions()
        .unwrap();
    assert_eq!(
        definitions.len(),
        1,
        "unacknowledged regressed creation is never published"
    );
    assert!(agent.starts.lock().unwrap().is_empty());
    drop(domain);
    std::fs::remove_dir_all(p).unwrap();
}

// I3 uses the existing durable scheduler, including its RunOnce misfire policy.
// Keep the synthetic ledger for the Windows handoff; no original user data.
#[test]
fn n10_i3_08_missed_runs_at_most_one() {
    let (p, domain, agent, beat, context, workspace) = fixture();
    let mut draft = body(&workspace);
    draft["enabled"] = json!(true);
    draft["harnessId"] = json!("codex");
    draft["nativePermission"] = json!({"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}});
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"00:00"});
    domain.create_mission_routine(&workspace,"missed-slots-approved",&draft,NOW).unwrap();
    domain.tick(&context, NOW).unwrap();
    assert!(agent.starts.lock().unwrap().is_empty());
    drop(domain);
    // Five due slots pass while the app is closed, with no sleeping test clock.
    let reopened_at = NOW + 5 * 60 * 60 * 1_000;
    *agent.running.lock().unwrap() = true;
    for attempt in 0..3 {
        let restarted = AutomationDomain::open(
            p.join("profile"),
            Arc::new(Projects(workspace.clone())),
            agent.clone(),
            beat.clone(),
        )
        .unwrap();
        restarted
            .tick(&context, reopened_at + attempt * 1_000)
            .unwrap();
        drop(restarted);
    }
    let starts = agent.starts.lock().unwrap();
    assert_eq!(
        starts.len(),
        1,
        "missed slots and repeated app opens must not burst or duplicate"
    );
    assert_eq!(starts[0].run["triggerFired"], "catch_up");
    // The existing Automation UI localizes catch_up as a delayed run. No
    // redundant private flag or second scheduling protocol is needed.
    println!("retained I3 scheduler evidence: {}", p.display());
}

#[test]
fn n10_i3_02_existing_engine_creation_is_idempotent_and_keeps_owner_edits() {
    let (_p,domain,_agent,_beat,_context,workspace)=fixture();
    let mut draft=body(&workspace);
    draft["trigger"]=json!({"type":"schedule","preset":"daily","time":"09:00"});
    let first=domain.create_mission_routine(&workspace,"approved",&draft,NOW).unwrap();
    assert_eq!(first.workspace_id,workspace.id);
    assert_eq!(first.kind,"agent","retain the on-disk schema existing readers understand");
    assert_eq!(first.instructions," \r\nprompt original  ");
    assert!(is_mission_routine_id(&first.id));
    let guard=WorkspaceStore::open(&workspace).unwrap().lock().unwrap();
    let edited=patch_definition(&first,&json!({"enabled":false,"name":"Owner's edited title"}),NOW+1).unwrap();
    guard.write_definitions(&[edited]).unwrap(); drop(guard);
    draft["instructions"]=json!("Different data must not overwrite an existing owner's task");
    let replay=domain.create_mission_routine(&workspace,"approved",&draft,NOW+2).unwrap();
    assert_eq!(first.id,replay.id);
    assert!(!replay.enabled);
    assert_eq!(replay.name,"Owner's edited title");
    assert_eq!(replay.instructions,first.instructions);
    assert_eq!(WorkspaceStore::open(&workspace).unwrap().lock().unwrap().definitions().unwrap().len(),1);
}

#[test]
fn n10_i3_04_card_shows_next_3_runs_local_time() {
    use chrono::{TimeZone,Utc};
    let (_p,_domain,_agent,_beat,_context,mut workspace)=fixture();
    workspace.time_zone="Etc/GMT-2".into();
    let mut draft=body(&workspace);
    draft["trigger"]=json!({"type":"schedule","preset":"daily","time":"09:00"});
    let mut routine=create_definition(&workspace,&draft,&[],NOW).unwrap(); routine.enabled=true;
    let at=|day|Utc.with_ymd_and_hms(2026,11,day,7,0,0).unwrap().timestamp_millis();
    let mut cursor=Utc.with_ymd_and_hms(2026,11,15,0,0,0).unwrap().timestamp_millis();
    let mut runs=vec![];
    for _ in 0..3 {cursor=next_run(&routine,&workspace,cursor).unwrap().unwrap();runs.push(cursor);}
    assert_eq!(runs,vec![at(15),at(16),at(17)]);
}

#[test]
fn n10_i3_07_native_default_needs_no_saved_action_approvals() {
    let (_p,domain,agent,_beat,context,workspace)=fixture();
    let mut draft=body(&workspace);
    draft["trigger"]=json!({"type":"schedule","preset":"hourly"});
    let created=domain.create_mission_routine(&workspace,"approved-native-default",&draft,NOW).unwrap();
    assert!(created.enabled);
    assert!(created.native_permission.is_none(),"the current coordinator determines its native mode at execution");
    assert!(patch_definition(&created,&json!({"enabled":false}),NOW+1).is_ok());
    assert!(patch_definition(&created,&json!({"enabled":true}),NOW+1).is_ok());
    domain.tick(&context,NOW+3_600_000).unwrap();
    let starts=agent.starts.lock().unwrap(); assert_eq!(starts.len(),1);
    assert!(starts[0].definition.get("savedApprovals").is_none());
    assert!(starts[0].definition.get("nativePermission").is_none());
}

#[test]
fn n10_i3_10_limit_is_atomic_in_the_existing_engine() {
    let (_p,domain,_agent,_beat,_context,workspace)=fixture();
    let mut draft=body(&workspace); draft["trigger"]=json!({"type":"schedule","preset":"daily"});
    for index in 0..10 {domain.create_mission_routine(&workspace,&format!("approved-{index}"),&draft,NOW).unwrap();}
    assert_eq!(domain.create_mission_routine(&workspace,"eleven",&draft,NOW).unwrap_err().status,409);
    assert!(domain.create_mission_routine(&workspace,"approved-0",&draft,NOW+1).is_ok(),"idempotent recovery is still allowed at the limit");
    assert_eq!(domain.list_mission_routines(&workspace,NOW).unwrap().len(),10);
}

#[test]
fn n10_i3_12_clock_change_keeps_local_hour() {
    use chrono::{TimeZone,Utc};
    let (_p,_domain,_agent,_beat,_context,workspace)=fixture();
    let mut draft=body(&workspace);draft["trigger"]=json!({"type":"schedule","preset":"daily","time":"09:00"});
    let mut routine=create_definition(&workspace,&draft,&[],NOW).unwrap();routine.enabled=true;
    let utc=|month,day,hour|Utc.with_ymd_and_hms(2026,month,day,hour,0,0).unwrap().timestamp_millis();
    for expected in [vec![utc(3,28,7),utc(3,29,6),utc(3,30,6)],vec![utc(10,24,6),utc(10,25,7),utc(10,26,7)]] {
        let mut cursor=expected[0]-60_000;let mut actual=vec![];
        for _ in 0..3 {cursor=next_run(&routine,&workspace,cursor).unwrap().unwrap();actual.push(cursor);}
        assert_eq!(actual,expected,"the same 09:00 local slot survives both DST transitions without duplicating or skipping a day");
    }
}

#[test]
fn n10_i3_10_resuming_cannot_exceed_active_limit() {
    let (_p,domain,_agent,_beat,context,workspace)=fixture();
    let mut draft=body(&workspace); draft["trigger"]=json!({"type":"schedule","preset":"daily"});
    let mut first=String::new();
    for index in 0..10 {
        let created=domain.create_mission_routine(&workspace,&format!("resume-{index}"),&draft,NOW).unwrap();
        if index==0 {first=created.id;}
    }
    let path=format!("/api/codevalanche-desktop/automations/{first}");
    let paused=domain.handle(req(&context,"PATCH",&path,json!({"workspaceRoot":workspace.root,"enabled":false}),NOW+1));
    assert_eq!(paused.status,200);
    domain.create_mission_routine(&workspace,"replacement",&draft,NOW+2).unwrap();
    let resumed=domain.handle(req(&context,"PATCH",&path,json!({"workspaceRoot":workspace.root,"enabled":true}),NOW+3));
    assert_eq!(resumed.status,409,"resume must enforce the same active limit as creation");
    let rows=domain.list_mission_routines(&workspace,NOW+3).unwrap();
    assert_eq!(rows.iter().filter(|r|r["enabled"]==true).count(),10);
    assert_eq!(rows.iter().find(|r|r["id"]==first).unwrap()["enabled"],false);
}

#[test]
fn n10_i3_busy_retries_same_delivery_after_expired_restart_and_honors_stop() {
    let (p,domain,agent,beat,context,workspace)=fixture();
    let mut draft=body(&workspace);draft["trigger"]=json!({"type":"schedule","preset":"hourly"});
    let routine=domain.create_mission_routine(&workspace,"busy",&draft,NOW).unwrap();
    *agent.pending.lock().unwrap()=true;
    domain.tick(&context,NOW+3_600_000).unwrap();
    let lease=domain.custody_snapshot().unwrap().active.unwrap();
    drop(domain);
    let restarted=AutomationDomain::open(p.join("profile"),Arc::new(Projects(workspace.clone())),agent.clone(),beat).unwrap();
    restarted.poll(&context,NOW+3_600_000+120_000).unwrap();
    let renewed=restarted.custody_snapshot().unwrap().active.expect("a busy coordinator cannot consume an unadmitted delivery on restart");
    assert_eq!(renewed.delivery_id,lease.delivery_id);
    assert_eq!(agent.starts.lock().unwrap().len(),2,"existing poll retries the same frozen admission");
    let cancel=restarted.handle(req(&context,"POST",&format!("/api/codevalanche-desktop/automations/{}/cancel",routine.id),json!({"workspaceRoot":workspace.root,"runId":lease.run_id}),NOW+3_600_000+121_000));
    assert_eq!(cancel.status,200);
    restarted.poll(&context,NOW+3_600_000+122_000).unwrap();
    assert!(restarted.custody_snapshot().unwrap().active.is_none());
    assert_eq!(agent.starts.lock().unwrap().len(),2,"Stop must prevent admission even after the coordinator becomes idle");
    let rows=WorkspaceStore::open(&workspace).unwrap().lock().unwrap().runs().unwrap();
    assert_eq!(rows.iter().find(|r|r["runId"]==lease.run_id).unwrap()["outcome"],"canceled");
}

#[test]
fn n10_i3_current_model_receipt_survives_lost_ack_without_waiving_identity() {
    let (p,domain,agent,beat,context,workspace)=fixture();
    let mut draft=body(&workspace);draft["trigger"]=json!({"type":"schedule","preset":"hourly"});
    domain.create_mission_routine(&workspace,"model-change",&draft,NOW).unwrap();
    domain.tick(&context,NOW+3_600_000).unwrap();
    let lease=domain.custody_snapshot().unwrap().active.unwrap();
    *agent.effective_model.lock().unwrap()=Some("current-coordinator-B".into());
    agent.terminals.lock().unwrap().push(ExecutionTerminal{run_id:lease.run_id.clone(),delivery_id:lease.delivery_id.clone(),outcome:CompletionOutcomeV1::Success,effect_proof_id:"native-run-durable".into(),selected_model_id:"current-coordinator-B".into(),run_metadata:Default::default(),summary:None,findings:vec![],changed_paths:vec![],pending_diff_approval_id:None});
    drop(domain);
    let restarted=AutomationDomain::open(p.join("profile"),Arc::new(Projects(workspace.clone())),agent.clone(),beat).unwrap();
    agent.terminals.lock().unwrap()[0].selected_model_id="forged-other-model".into();
    assert!(restarted.poll(&context,NOW+3_600_001).is_err(),"the native receipt must still bind the exact effective selection");
    assert!(restarted.custody_snapshot().unwrap().active.is_some());
    agent.terminals.lock().unwrap()[0].selected_model_id="current-coordinator-B".into();
    assert_eq!(restarted.poll(&context,NOW+3_600_002).unwrap(),1);
    assert!(restarted.custody_snapshot().unwrap().active.is_none());
    let rows=WorkspaceStore::open(&workspace).unwrap().lock().unwrap().runs().unwrap();
    assert_eq!(rows.iter().find(|r|r["runId"]==lease.run_id).unwrap()["definition"]["modelId"],"current-coordinator-B");
}

/// The Coordinator moved to Automatic after the routine was made: its receipt names no model.
#[test]
fn a_routine_run_on_automatic_ends_and_frees_the_lease() {
    let (_p,domain,agent,_beat,context,workspace)=fixture();
    let mut draft=body(&workspace);draft["trigger"]=json!({"type":"schedule","preset":"hourly"});
    domain.create_mission_routine(&workspace,"automatic",&draft,NOW).unwrap();
    *agent.effective_model.lock().unwrap()=Some(String::new());
    domain.tick(&context,NOW+3_600_000).unwrap();
    let lease=domain.custody_snapshot().unwrap().active.unwrap();
    agent.terminals.lock().unwrap().push(ExecutionTerminal{run_id:lease.run_id.clone(),delivery_id:lease.delivery_id.clone(),outcome:CompletionOutcomeV1::Success,effect_proof_id:"native-run-durable".into(),selected_model_id:String::new(),run_metadata:Default::default(),summary:None,findings:vec![],changed_paths:vec![],pending_diff_approval_id:None});
    assert_eq!(domain.poll(&context,NOW+3_600_002).unwrap(),1);
    assert!(domain.custody_snapshot().unwrap().active.is_none());
    let rows=WorkspaceStore::open(&workspace).unwrap().lock().unwrap().runs().unwrap();
    assert_eq!(rows.iter().find(|r|r["runId"]==lease.run_id).unwrap()["outcome"],"success");
    domain.tick(&context,NOW+2*3_600_000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(),2,"the next slot starts");
}

#[test]
fn n10_i3_pending_recovery_collapses_later_slots_without_second_execution() {
    let (p,domain,agent,beat,context,workspace)=fixture();
    let mut draft=body(&workspace);draft["trigger"]=json!({"type":"schedule","preset":"hourly"});
    domain.create_mission_routine(&workspace,"pending-five-hours",&draft,NOW).unwrap();
    *agent.pending.lock().unwrap()=true;
    domain.tick(&context,NOW+3_600_000).unwrap();
    let first=domain.custody_snapshot().unwrap().active.unwrap();drop(domain);
    assert!(agent.admissions.lock().unwrap().is_empty());
    let mut list=req(&context,"GET","/api/codevalanche-desktop/automations",json!({}),NOW+3_600_001);
    list.query=vec![("workspaceRoot".into(),workspace.root.clone())];
    let restart_at=NOW+6*3_600_000;
    let reopened=AutomationDomain::open(p.join("profile"),Arc::new(Projects(workspace.clone())),agent.clone(),beat).unwrap();
    let visible=reopened.handle(list);
    assert_eq!(visible.status,200);
    assert_eq!(visible.body["items"][0]["admissionPending"],true,"the actual route exposes waiting rather than execution");
    reopened.poll(&context,restart_at).unwrap();
    assert!(agent.admissions.lock().unwrap().is_empty(),"busy never means admitted");
    *agent.pending.lock().unwrap()=false;*agent.running.lock().unwrap()=true;
    reopened.poll(&context,restart_at+1).unwrap();
    assert_eq!(agent.admissions.lock().unwrap().len(),1);
    let request=agent.starts.lock().unwrap().last().unwrap().clone();
    assert_eq!(request.lease.delivery_id,first.delivery_id);
    assert_eq!(request.run["triggerFired"],"catch_up");
    assert_eq!(request.run["admissionState"],"pending");
    *agent.running.lock().unwrap()=false;
    agent.terminals.lock().unwrap().push(ExecutionTerminal{run_id:first.run_id.clone(),delivery_id:first.delivery_id.clone(),outcome:CompletionOutcomeV1::Success,effect_proof_id:"one-native-result".into(),selected_model_id:"model-exact".into(),run_metadata:Default::default(),summary:None,findings:vec![],changed_paths:vec![],pending_diff_approval_id:None});
    reopened.poll(&context,restart_at+2).unwrap();
    reopened.tick(&context,restart_at+3).unwrap();
    reopened.tick(&context,restart_at+4).unwrap();
    assert_eq!(agent.admissions.lock().unwrap().len(),1,"later missed slots were consumed by the same pending delivery");
    assert!(reopened.custody_snapshot().unwrap().active.is_none());
}

#[test]
fn n10_i3_stop_persisted_before_restart_cancels_expired_unadmitted_delivery() {
    let (p,domain,agent,beat,context,workspace)=fixture();
    let mut draft=body(&workspace);draft["trigger"]=json!({"type":"schedule","preset":"hourly"});
    let routine=domain.create_mission_routine(&workspace,"stop-pending",&draft,NOW).unwrap();
    *agent.pending.lock().unwrap()=true;domain.tick(&context,NOW+3_600_000).unwrap();
    let lease=domain.custody_snapshot().unwrap().active.unwrap();
    let cancel=domain.handle(req(&context,"POST",&format!("/api/codevalanche-desktop/automations/{}/cancel",routine.id),json!({"workspaceRoot":workspace.root,"runId":lease.run_id}),NOW+3_600_001));
    assert_eq!(cancel.status,200);drop(domain);
    let reopened=AutomationDomain::open(p.join("profile"),Arc::new(Projects(workspace.clone())),agent.clone(),beat).unwrap();
    assert_eq!(reopened.poll(&context,NOW+3_600_000+120_000).unwrap(),1);
    assert!(reopened.custody_snapshot().unwrap().active.is_none());
    assert_eq!(agent.starts.lock().unwrap().len(),1,"an expired pending cancellation never retries admission");
    assert!(agent.admissions.lock().unwrap().is_empty());
    let rows=WorkspaceStore::open(&workspace).unwrap().lock().unwrap().runs().unwrap();
    assert_eq!(rows.iter().find(|r|r["runId"]==lease.run_id).unwrap()["outcome"],"canceled");
}

#[test]
fn n10_i3_generic_agent_tools_cannot_change_an_owners_mission_routine() {
    let (_p,domain,_agent,_beat,_context,workspace)=fixture();
    let mut draft=body(&workspace);draft["trigger"]=json!({"type":"schedule","preset":"daily"});
    let routine=domain.create_mission_routine(&workspace,"readonly-tool",&draft,NOW).unwrap();
    let result=domain.tool_set_automation_enabled(&workspace,&json!({"automationId":routine.id,"enabled":false}),true,NOW+1);
    assert_eq!(result.unwrap_err().status,403,"I3 remains readonly even through the generic agent tool surface");
    assert_eq!(domain.list_mission_routines(&workspace,NOW+1).unwrap()[0]["enabled"],true);
}

#[test]
fn n10_i3_crash_before_first_payload_does_not_lose_the_claim() {
    let (p,domain,agent,beat,context,workspace)=fixture();
    let mut draft=body(&workspace);draft["trigger"]=json!({"type":"schedule","preset":"hourly"});
    domain.create_mission_routine(&workspace,"preparation-crash",&draft,NOW).unwrap();
    *agent.start_unavailable.lock().unwrap()=true;
    domain.tick(&context,NOW+3_600_000).unwrap();
    let first=domain.custody_snapshot().unwrap().active.unwrap();
    assert!(agent.admissions.lock().unwrap().is_empty());drop(domain);
    *agent.start_unavailable.lock().unwrap()=false;
    let reopened=AutomationDomain::open(p.join("profile"),Arc::new(Projects(workspace.clone())),agent.clone(),beat).unwrap();
    reopened.poll(&context,NOW+3_600_000+120_000).unwrap();
    assert_eq!(reopened.custody_snapshot().unwrap().active.unwrap().delivery_id,first.delivery_id);
    assert_eq!(agent.admissions.lock().unwrap().len(),1);
}

#[test]
fn n10_i3_unavailable_custody_neither_assumes_absence_nor_consumes_the_delivery() {
    let (p,domain,agent,beat,context,workspace)=fixture();
    let mut draft=body(&workspace);draft["trigger"]=json!({"type":"schedule","preset":"hourly"});
    domain.create_mission_routine(&workspace,"unknown-custody",&draft,NOW).unwrap();
    *agent.pending.lock().unwrap()=true;domain.tick(&context,NOW+3_600_000).unwrap();
    let first=domain.custody_snapshot().unwrap().active.unwrap();drop(domain);
    let reopened=AutomationDomain::open(p.join("profile"),Arc::new(Projects(workspace.clone())),agent.clone(),beat).unwrap();
    *agent.proof_unavailable.lock().unwrap()=true;
    assert!(reopened.poll(&context,NOW+3_600_000+120_000).is_err());
    assert_eq!(reopened.custody_snapshot().unwrap().active.unwrap().delivery_id,first.delivery_id);
    assert_eq!(agent.starts.lock().unwrap().len(),1);
    assert!(agent.admissions.lock().unwrap().is_empty());
    *agent.proof_unavailable.lock().unwrap()=false;*agent.pending.lock().unwrap()=false;
    reopened.poll(&context,NOW+3_600_000+120_001).unwrap();
    assert_eq!(agent.admissions.lock().unwrap().len(),1);
}

/// 1.1.70.4 Astra #4: a scheduled run waiting for admission (busy, or the PC
/// asleep) never starts after its automation was turned off.
#[test]
fn n10_r10_04_a_waiting_scheduled_run_does_not_start_after_disable() {
    let (p,domain,agent,beat,context,workspace)=fixture();
    let mut draft=body(&workspace);draft["trigger"]=json!({"type":"schedule","preset":"hourly"});
    let routine=domain.create_mission_routine(&workspace,"busy",&draft,NOW).unwrap();
    *agent.pending.lock().unwrap()=true;
    domain.tick(&context,NOW+3_600_000).unwrap();
    let lease=domain.custody_snapshot().unwrap().active.unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(),1);
    {
        let store=WorkspaceStore::open(&workspace).unwrap();let g=store.lock().unwrap();
        let mut rows=g.definitions().unwrap();
        for row in rows.iter_mut().filter(|a|a.id==routine.id){row.enabled=false;}
        g.write_definitions(&rows).unwrap();
    }
    drop(domain);
    *agent.pending.lock().unwrap()=false;
    let restarted=AutomationDomain::open(p.join("profile"),Arc::new(Projects(workspace.clone())),agent.clone(),beat).unwrap();
    restarted.poll(&context,NOW+3_600_000+120_000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(),1,"no new start after the automation was turned off");
    let rows=WorkspaceStore::open(&workspace).unwrap().lock().unwrap().runs().unwrap();
    assert_eq!(rows.iter().find(|r|r["runId"]==lease.run_id).unwrap()["outcome"],"canceled");
}

fn a39_schedule(d: &AutomationDomain, c: &AdmittedContext, w: &Workspace) -> String {
    let mut draft = body(w);
    draft["enabled"] = json!(true);
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
    draft["stopCondition"] = json!("The synthetic inventory is complete");
    let created = d.handle(req(
        c,
        "POST",
        "/api/codevalanche-desktop/automations",
        draft,
        NOW,
    ));
    assert_eq!(created.status, 200, "{}", created.body);
    created.body["automation"]["id"].as_str().unwrap().into()
}

fn a39_start(
    d: &AutomationDomain,
    c: &AdmittedContext,
    a: &Arc<Agent>,
    now: i64,
) -> ExecutionRequest {
    let tick = d.tick(c, now).unwrap();
    assert_eq!(tick["fired"].as_array().unwrap().len(), 1, "{tick}");
    a.starts.lock().unwrap().last().unwrap().clone()
}

fn a39_reply(
    a: &Arc<Agent>,
    request: &ExecutionRequest,
    outcome: CompletionOutcomeV1,
    reply: &str,
) {
    terminal(a, request, outcome);
    a.terminals.lock().unwrap().last_mut().unwrap().summary = Some(reply.into());
}

fn a39_item(d: &AutomationDomain, c: &AdmittedContext, w: &Workspace, now: i64) -> Value {
    let mut read = req(
        c,
        "GET",
        "/api/codevalanche-desktop/automations",
        Value::Null,
        now,
    );
    read.query.push(("workspaceRoot".into(), w.root.clone()));
    let response = d.handle(read);
    assert_eq!(response.status, 200, "{}", response.body);
    response.body["items"][0].clone()
}

#[test]
fn a39_schedule_continues_after_restart_and_stops_on_a_valid_model_decision() {
    let (p, d, a, b, c, w) = fixture();
    a39_schedule(&d, &c, &w);
    let due = NOW + 60_001;
    let first = a39_start(&d, &c, &a, due);
    a39_reply(&a, &first, CompletionOutcomeV1::Success,
        "Inventory checked.\nCODEVALANCHE_AUTOMATION_DECISION {\"decision\":\"continue\",\"reason\":\"Two entries remain\"}");
    d.poll(&c, due + 1).unwrap();
    let item = a39_item(&d, &c, &w, due + 2);
    assert_eq!(
        item["lastRun"]["stopDecision"],
        json!({"decision":"continue","reason":"Two entries remain"})
    );
    assert_eq!(item["automation"]["enabled"], true);
    assert!(item["nextRunAt"].is_string(), "{item}");
    assert_eq!(
        first.definition["stopCondition"],
        "The synthetic inventory is complete"
    );

    drop(d);
    let reopen = || {
        AutomationDomain::open(
            p.join("profile"),
            Arc::new(Projects(w.clone())),
            a.clone(),
            b.clone(),
        )
        .unwrap()
    };
    let d = reopen();
    let next = due + 3_600_000;
    let malformed = a39_start(&d, &c, &a, next);
    a39_reply(
        &a,
        &malformed,
        CompletionOutcomeV1::Success,
        "CODEVALANCHE_AUTOMATION_DECISION {\"decision\":\"stop\",\"reason\":\"\"}",
    );
    d.poll(&c, next + 1).unwrap();
    let item = a39_item(&d, &c, &w, next + 2);
    assert_eq!(
        item["lastRun"]["stopDecision"],
        json!({"decision":"invalid"})
    );
    assert_eq!(item["automation"]["enabled"], true);
    assert!(item["lastRun"].get("retryScheduledFor").is_none());

    let final_due = next + 3_600_000;
    let last = a39_start(&d, &c, &a, final_due);
    a39_reply(&a, &last, CompletionOutcomeV1::Success,
        "Inventory checked.\nCODEVALANCHE_AUTOMATION_DECISION {\"decision\":\"stop\",\"reason\":\"All entries verified\"}");
    d.poll(&c, final_due + 1).unwrap();
    drop(d);
    let d = reopen();
    let after = final_due + 3_600_000;
    let tick = d.tick(&c, after).unwrap();
    assert_eq!(tick["fired"], json!([]));
    assert_eq!(a.starts.lock().unwrap().len(), 3);
    let item = a39_item(&d, &c, &w, after);
    assert_eq!(
        item["lastRun"]["stopDecision"],
        json!({"decision":"stop","reason":"All entries verified"})
    );
    assert_eq!(item["automation"]["enabled"], false);
    assert!(item["nextRunAt"].is_null(), "{item}");
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn a39_does_not_stop_a_canceled_pending_review_or_edited_schedule() {
    for case in [
        "cancel",
        "waiting_review",
        "edit",
        "pause_resume",
        "no_condition",
    ] {
        let (p, d, a, _, c, w) = fixture();
        let id = a39_schedule(&d, &c, &w);
        let path = format!("/api/codevalanche-desktop/automations/{id}");
        if case == "no_condition" {
            let edit = d.handle(req(
                &c,
                "PATCH",
                &path,
                json!({"workspaceRoot":w.root,"stopCondition":null}),
                NOW + 1,
            ));
            assert_eq!(edit.status, 200, "{}", edit.body);
        }
        let due = NOW + 60_001;
        let active = a39_start(&d, &c, &a, due);
        if case == "pause_resume" {
            for (offset, enabled) in [(1, false), (2, true)] {
                let edit = d.handle(req(
                    &c,
                    "PATCH",
                    &path,
                    json!({"workspaceRoot":w.root,"enabled":enabled}),
                    due + offset,
                ));
                assert_eq!(edit.status, 200, "{}", edit.body);
            }
        }
        if case == "cancel" {
            let canceled = d.handle(req(
                &c,
                "POST",
                &format!("{path}/cancel"),
                json!({"workspaceRoot":w.root,"runId":active.lease.run_id}),
                due + 1,
            ));
            assert_eq!(canceled.status, 200, "{}", canceled.body);
        }
        if case == "edit" {
            let edit = d.handle(req(
                &c,
                "PATCH",
                &path,
                json!({"workspaceRoot":w.root,"stopCondition":"A different condition"}),
                due + 1,
            ));
            assert_eq!(edit.status, 200, "{}", edit.body);
        }
        let outcome = if case == "waiting_review" {
            CompletionOutcomeV1::WaitingReview
        } else {
            CompletionOutcomeV1::Success
        };
        a39_reply(&a, &active, outcome,
            "CODEVALANCHE_AUTOMATION_DECISION {\"decision\":\"stop\",\"reason\":\"Synthetic condition matched\"}");
        d.poll(&c, due + 3).unwrap();
        let item = a39_item(&d, &c, &w, due + 4);
        assert_eq!(item["automation"]["enabled"], true, "{case}: {item}");
        assert!(item["nextRunAt"].is_string(), "{case}: {item}");
        assert!(
            item["lastRun"].get("stopDecision").is_none(),
            "{case}: {item}"
        );
        if case == "edit" {
            assert_eq!(item["automation"]["stopCondition"], "A different condition");
        }
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn a39_replays_a_durable_stop_after_restart_without_another_native_turn() {
    let (p, d, a, b, c, w) = fixture();
    a39_schedule(&d, &c, &w);
    let due = NOW + 60_001;
    let request = a39_start(&d, &c, &a, due);
    {
        let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
        let mut row = g.runs().unwrap().remove(0);
        assert_eq!(
            row["nativeDelivery"]["deliveryId"],
            request.lease.delivery_id
        );
        row["outcome"] = json!("success");
        row["finishedAt"] = json!(iso(due + 1).unwrap());
        row["effectProofId"] = json!("native-proof");
        row["stopDecision"] = json!({"decision":"stop","reason":"Committed before interruption"});
        g.write("native-success-evidence.json", &[row]).unwrap();
    }
    drop(d);
    let d = AutomationDomain::open(
        p.join("profile"),
        Arc::new(Projects(w.clone())),
        a.clone(),
        b,
    )
    .unwrap();
    let after = due + 3_600_000;
    let tick = d.tick(&c, after).unwrap();
    assert_eq!(tick["fired"], json!([]));
    assert_eq!(a.starts.lock().unwrap().len(), 1);
    let item = a39_item(&d, &c, &w, after);
    assert_eq!(item["automation"]["enabled"], false, "{item}");
    assert_eq!(
        item["lastRun"]["stopDecision"]["reason"],
        "Committed before interruption"
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[cfg(windows)]
fn a39_partial_stop_settlement(replay: bool, block_history: bool) {
    use std::os::windows::fs::OpenOptionsExt;

    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;

    let (p, d, a, b, c, w) = fixture();
    let id = a39_schedule(&d, &c, &w);
    let due = NOW + 60_001;
    let request = a39_start(&d, &c, &a, due);
    if replay {
        let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
        let mut terminal = g.runs().unwrap().remove(0);
        terminal["outcome"] = json!("success");
        terminal["finishedAt"] = json!(iso(due + 1).unwrap());
        terminal["effectProofId"] = json!("native-proof");
        terminal["stopDecision"] = json!({"decision":"stop","reason":"Inventory complete"});
        g.write("native-success-evidence.json", &[terminal])
            .unwrap();
    } else {
        a39_reply(&a, &request, CompletionOutcomeV1::Success,
            "CODEVALANCHE_AUTOMATION_DECISION {\"decision\":\"stop\",\"reason\":\"Inventory complete\"}");
    }
    let ledger = if block_history {
        "runs.json"
    } else {
        "automations.json"
    };
    let handle = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .open(w.metadata_root.join("automations").join(ledger))
        .unwrap();
    assert_eq!(
        d.poll(&c, due + 1).unwrap_err().code,
        "automation_storage_unavailable"
    );
    drop(handle);
    let (enabled, outcome) = {
        let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
        assert_eq!(
            g.read::<Value>("native-success-evidence.json").unwrap()[0]["stopDecision"]["decision"],
            "stop"
        );
        (
            g.definitions().unwrap()[0].enabled,
            g.runs().unwrap()[0]["outcome"].clone(),
        )
    };
    assert!(d.custody_snapshot().unwrap().active.is_some());
    println!("replay={replay} blocked={ledger} enabled={enabled} outcome={outcome}");
    assert!(
        enabled,
        "a failed history write must leave the schedule active"
    );
    assert_eq!(outcome, if block_history { "running" } else { "success" });
    drop(d);

    let d = AutomationDomain::open(
        p.join("profile"),
        Arc::new(Projects(w.clone())),
        a.clone(),
        b,
    )
    .unwrap();
    let cancel = d.handle(req(
        &c,
        "POST",
        &format!("/api/codevalanche-desktop/automations/{id}/cancel"),
        json!({"workspaceRoot":w.root,"runId":request.lease.run_id}),
        due + 2,
    ));
    if block_history {
        assert_eq!(cancel.status, 200, "{}", cancel.body);
    } else {
        assert_eq!(cancel.status, 409, "{}", cancel.body);
        assert_eq!(cancel.body["error"], "run_already_finished");
    }
    d.poll(&c, due + 3).unwrap();
    let item = a39_item(&d, &c, &w, due + 4);
    assert_eq!(item["automation"]["enabled"], block_history);
    assert_eq!(
        item["lastRun"].get("cancelRequestedAt").is_some(),
        block_history
    );
    let tick = d.tick(&c, NOW + 3_660_000).unwrap();
    assert_eq!(
        tick["fired"].as_array().unwrap().len(),
        usize::from(block_history)
    );
    assert_eq!(
        a.starts.lock().unwrap().len(),
        1 + usize::from(block_history)
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[cfg(windows)]
#[test]
fn a39_partial_stop_does_not_disable_if_terminal_history_cannot_be_written() {
    for replay in [false, true] {
        a39_partial_stop_settlement(replay, true);
    }
}

#[cfg(windows)]
#[test]
fn a39_partial_stop_rejects_cancel_after_terminal_history_is_committed() {
    for replay in [false, true] {
        a39_partial_stop_settlement(replay, false);
    }
}

#[path = "runtime/interruption.rs"]
mod interruption;
#[path = "runtime/schedule_edits.rs"]
mod schedule_edits;

// F04: a project on pause starts none of its scheduled tasks; the slots that
// passed are one run after it, and the delivery all projects share stays free.
#[test]
fn a_paused_projects_task_waits_and_runs_once_after_the_pause() {
    let (p, domain, agent, _beat, context, workspace) = fixture();
    let mut draft = body(&workspace);
    draft["enabled"] = json!(true);
    draft["harnessId"] = json!("codex");
    draft["nativePermission"] = json!({"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}});
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"00:00"});
    domain.create_mission_routine(&workspace, "held-by-pause", &draft, NOW).unwrap();
    domain.tick(&context, NOW).unwrap();
    const HOUR: i64 = 60 * 60 * 1_000;
    *agent.held.lock().unwrap() = true;
    for hour in 1..5 {
        let beat = domain.tick(&context, NOW + hour * HOUR).unwrap();
        assert_eq!((beat["runningCount"].as_u64(), beat["automationErrors"].as_array().map(Vec::len)), (Some(0), Some(0)), "{beat}");
    }
    assert!(agent.starts.lock().unwrap().is_empty(), "nothing starts during the pause");
    *agent.held.lock().unwrap() = false;
    *agent.running.lock().unwrap() = true;
    for beat in 0..3 {
        domain.tick(&context, NOW + 5 * HOUR + beat * 1_000).unwrap();
    }
    assert_eq!(agent.starts.lock().unwrap().len(), 1, "four missed slots are one run");
    drop(domain);
    std::fs::remove_dir_all(p).unwrap();
}

// A task already claimed and not yet admitted when the pause began is let go,
// so the other projects' tasks do not wait for the pause to end.
#[test]
fn an_automatic_retry_not_yet_admitted_is_let_go_by_the_pause_too() {
    let (p, d, a, _, c, w) = fixture();
    let mut draft = body(&w);
    draft["enabled"] = json!(true);
    draft["harnessId"] = json!("codex");
    draft["nativePermission"] = json!({"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}});
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"00:00"});
    draft["retryPolicy"] = json!({"strategy":"fixed","maxAttempts":2,"baseDelayMs":1000});
    d.create_mission_routine(&w, "failed-then-paused", &draft, NOW).unwrap();
    d.tick(&c, NOW).unwrap();
    const HOUR: i64 = 60 * 60 * 1_000;
    let due = NOW + HOUR;
    d.tick(&c, due).unwrap();
    let first = a.starts.lock().unwrap()[0].clone();
    terminal(&a, &first, CompletionOutcomeV1::Failed);
    d.poll(&c, due + 2).unwrap();
    *a.pending.lock().unwrap() = true;
    d.tick(&c, due + 1_003).unwrap();
    let before = a.starts.lock().unwrap().len();
    assert_eq!(before, 2, "claimed, and not admitted yet");
    *a.held.lock().unwrap() = true;
    let beat = d.tick(&c, due + 6_003).unwrap();
    assert_eq!((beat["runningCount"].as_u64(), a.starts.lock().unwrap().len()), (Some(0), before), "{beat}");
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn a_claimed_task_not_yet_admitted_is_let_go_by_the_pause() {
    let (p, domain, agent, _beat, context, workspace) = fixture();
    let mut draft = body(&workspace);
    draft["enabled"] = json!(true);
    draft["harnessId"] = json!("codex");
    draft["nativePermission"] = json!({"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}});
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"00:00"});
    domain.create_mission_routine(&workspace, "claimed-then-paused", &draft, NOW).unwrap();
    domain.tick(&context, NOW).unwrap();
    const HOUR: i64 = 60 * 60 * 1_000;
    *agent.pending.lock().unwrap() = true;
    domain.tick(&context, NOW + HOUR).unwrap();
    let before = agent.starts.lock().unwrap().len();
    assert_eq!(before, 1, "claimed, and the coordinator was busy");
    *agent.held.lock().unwrap() = true;
    let beat = domain.tick(&context, NOW + HOUR + 5_000).unwrap();
    assert_eq!(beat["runningCount"].as_u64(), Some(0), "{beat}");
    assert_eq!(agent.starts.lock().unwrap().len(), before);
    drop(domain);
    std::fs::remove_dir_all(p).unwrap();
}
