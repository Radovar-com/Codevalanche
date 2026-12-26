//! Replays Node's automation executor and runner answers
//! (`scripts/fn7/automation-executor-oracle.mts`).
use super::*;
use crate::native_composition::agents_automations_restart::cut_by_restart;

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/fn7-automations/automation-executor-node.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn outcome_text(outcome: &CompletionOutcomeV1) -> String {
    serde_json::to_value(outcome).unwrap().as_str().unwrap().to_owned()
}

/// The row the domain's `finish` writes from these fields, without its own
/// receipts (`effectProofId`, the native identities).
fn finished_row(running: &Value, settled: &Settled, agent_run_id: Option<&str>, finished_at: &str) -> Value {
    let mut row = running.clone();
    row["outcome"] = json!(outcome_text(&settled.outcome));
    row["finishedAt"] = json!(finished_at);
    if let Some(id) = agent_run_id {
        row["agentRunId"] = json!(id);
    }
    if let Some(error) = &settled.error {
        row["error"] = json!(error);
    }
    if let Some(path) = settled.worktree_path.as_deref().filter(|s| !s.is_empty()) {
        row["worktreePath"] = json!(path);
    }
    if let Some(summary) = &settled.summary {
        row["summary"] = json!(summary);
    }
    if let Some(id) = &settled.pending_diff_approval_id {
        row["pendingDiffApprovalId"] = json!(id);
    }
    if settled.outcome == CompletionOutcomeV1::Canceled {
        row["canceledAt"] = json!(finished_at);
    }
    row
}

#[test]
fn hosted_errors_and_run_ids_are_node_shaped() {
    assert_eq!(hosted_error("start_refused", "x"), "codevalanche_desktop_automation_hosted_run_start_refused:x");
    assert_eq!(hosted_error("state_unavailable", ""), "codevalanche_desktop_automation_hosted_run_state_unavailable");
    let id = delivery_run_id("adv1:delivery");
    assert_eq!(id, delivery_run_id("adv1:delivery"));
    assert_ne!(id, delivery_run_id("adv1:other"));
    assert!(id.len() <= 160 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
    // The cut never splits a surrogate pair.
    let long = format!("{}{}", "a".repeat(1_999), "\u{1F600}");
    assert_eq!(js_slice_2000(&long).chars().count(), 1_999);
}

#[test]
fn the_tool_request_carries_nodes_input() {
    let input = json!({"modelId": "codex:gpt-5.1-codex", "connectionId": "conn", "harnessId": "codex", "reasoningEffort": " high ",
        "nativePermission": {"contractId": "codex", "value": ":read-only", "native": {"permissions": ":read-only"}}});
    let workspace = json!({"id": "cws", "rootRef": "local:/p", "conversationId": "cwc"});
    let binding = start_binding(&input, "Check.", &workspace).unwrap();
    let tool = tool_request(&binding, &input, "/p", "Check.\n\n[trailer]", "Check.", "run_x");
    assert_eq!(
        tool,
        json!({"capabilityId": "external_agent.run", "providerId": "external-agent", "toolCallId": "automation_external_run_x",
            "toolInput": {"nativePermission": binding.native_permission, "workspaceRoot": "/p", "selectedModelId": "codex:gpt-5.1-codex",
                "prompt": "Check.\n\n[trailer]", "displayPrompt": "Check.", "modelChoice": binding.payload["engine"]["modelChoice"],
                "reasoningEffort": " high "}})
    );
    assert_eq!(binding.payload["engine"]["reasoningEffort"], "high");
}

#[test]
fn the_beat_stands_down_in_nodes_order() {
    let now = domain::millis("2026-11-03T08:00:00.000Z").unwrap();
    // A tick from any driver under 45 s ago coalesces the beat.
    assert_eq!(beat_skip(Some("2026-11-03T07:59:30.000Z"), now, None, false), Some("coalesced"));
    assert_eq!(beat_skip(Some("2026-11-03T07:59:15.000Z"), now, None, false), None);
    // Coalescing is asked before the identity, the identity before the boot window.
    assert_eq!(beat_skip(Some("2026-11-03T07:59:30.000Z"), now, Some("identity_not_configured"), true), Some("coalesced"));
    assert_eq!(beat_skip(None, now, Some("identity_not_configured"), true), Some("identity_refused"));
    assert_eq!(beat_skip(None, now, None, true), Some("boot_window"));
    assert_eq!(beat_skip(Some("not a time"), now, None, false), None);
}

#[test]
fn the_identity_refusal_is_nodes() {
    let values = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<std::collections::BTreeMap<_, _>>();
    assert_eq!(identity_refusal(&values(&[("CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY", "local-owner")])), None);
    assert_eq!(identity_refusal(&values(&[])), Some("identity_not_configured"));
    assert_eq!(
        identity_refusal(&values(&[("CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY", "local-owner"), ("CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH", "1")])),
        Some("identity_accounts_mode_unsupported")
    );
}

#[test]
fn the_background_health_has_nodes_keys() {
    use domain::BeatCollaborator;
    let beat = NativeBeat::new(false, Some("identity_not_configured"), Box::new(|_, _| Ok(json!({}))));
    let health = beat.background_health();
    for key in [
        "started", "notStartedReason", "identityRefusal", "state", "lastTick", "lastResume",
        "lastVoiceEngineIdleSweep", "lastUnpublishedRecovery", "lastPromptQueueWake", "recentEvents",
    ] {
        assert!(health.get(key).is_some(), "{key}");
    }
    assert_eq!(health["started"], false);
    assert_eq!(health["notStartedReason"], "disabled_by_env");
    assert_eq!(health["identityRefusal"], "identity_not_configured");
}

#[test]
fn a_state_notification_is_a_revision_under_the_source_name() {
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join(".state-notifications");
    publish_state_notification(&directory, "automation-health").unwrap();
    let first: Value = serde_json::from_slice(&std::fs::read(directory.join("automation-health.json")).unwrap()).unwrap();
    publish_state_notification(&directory, "automation-health").unwrap();
    let second: Value = serde_json::from_slice(&std::fs::read(directory.join("automation-health.json")).unwrap()).unwrap();
    assert_eq!(first["source"], "automation-health");
    assert_eq!(first.as_object().unwrap().len(), 2);
    assert_ne!(first["revision"], second["revision"]);
    assert!(!directory.join("automation-health.native.tmp").exists());
}

#[test]
fn native_automation_owner_publishes_health_and_running_changes_without_node_demand() {
    let fixture = super::super::agents::tests::Fixture::new();
    let composed = super::super::agents::compose_runtime(
        super::super::agents::tests::complete_owners(&fixture.root, &fixture.profile.join("journal")),
    ).unwrap();
    let values = std::collections::BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), fixture.profile.to_string_lossy().into_owned()),
    ]);
    let owner = Owner::open(
        fixture.profile.join("automations"), composed.runtime, fixture.base(), &values,
        Box::new(|_, _| Ok(json!({}))),
    ).unwrap();
    owner.publish_notifications();
    let directory = fixture.profile.join(".state-notifications");
    let first_health = std::fs::read(directory.join("automation-health.json")).unwrap();
    let first_runs = std::fs::read(directory.join("automations.json")).unwrap();
    owner.publish_notifications();
    assert_ne!(std::fs::read(directory.join("automation-health.json")).unwrap(), first_health);
    assert_eq!(std::fs::read(directory.join("automations.json")).unwrap(), first_runs);
}

#[test]
fn projects_resolve_and_enumerate_the_registry_with_the_creator_folder() {
    use domain::ProjectsAuthority;
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    for dir in ["workspaces", "profile", "home", "code"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let base = ProjectsContext {
        storage_root: root.join("workspaces"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: String::new(),
        owner_id: String::new(),
        now: String::new(),
        authorization: Some(Arc::new(super::super::projects_owners::LocalDevWorkspaceAuthorization)),
    };
    let admitted = AdmittedContext { tenant_id: "local-dev".into(), session_id: "s".into(), user_id: "local-user".into() };
    let mut scoped = agent_context(&base, &admitted, "req_test").projects;
    scoped.authorization = base.authorization.clone();
    let manifest = codevalanche_projects::registry::handle(
        &scoped,
        "POST",
        None,
        &std::collections::BTreeMap::new(),
        &json!({"name": "Automation fixture", "rootDir": root.join("code"), "fidelityMode": "close"}),
    )
    .unwrap()["workspace"]
        .clone();
    let projects = NativeProjects::new(base);
    let listed = projects.enumerate(&admitted).unwrap();
    assert_eq!(listed.len(), 1);
    let metadata = codevalanche_projects::registry::metadata_root(&scoped, &manifest).unwrap();
    assert_eq!(listed[0].id, manifest["id"].as_str().unwrap());
    assert_eq!(listed[0].metadata_root, metadata.join(".creator"));
    assert!(!listed[0].time_zone.is_empty());
    let resolved = projects.resolve(&admitted, &root.join("code").to_string_lossy()).unwrap();
    assert_eq!(resolved.id, listed[0].id);
    assert_eq!(resolved.metadata_root, listed[0].metadata_root);
    let refused = projects.resolve(&admitted, &root.join("home").to_string_lossy()).unwrap_err();
    assert_eq!(refused.status, 403);
}

/// A Codex/Claude turn refused for its subscription usage limit is
/// checkpointed: the run stays `running`, no executor holds it, and its
/// resolved tool call carries the quota record. The shell's beat resumes that
/// same run once the limit resets (`background_resume`). Observed as settled,
/// it became a failed automation run: the delivery was released, a retry
/// policy started a second run, and the resumed first run did the work too.
#[test]
fn a_run_parked_on_its_usage_limit_stays_in_custody_and_is_never_settled_as_failed() {
    let quota = json!({"codevalancheSubscriptionQuota": {"format": "codevalanche-agent-subscription-quota/v1",
        "details": {"provider": "codex", "modelId": "codex:m", "authRoute": "codex_chatgpt_subscription"}}});
    let parked = json!({"runId": "r", "status": "running", "toolCalls": [
        {"capabilityId": "external_agent.run", "status": "resolved", "output": quota}]});
    // What the old observation made of it: the run's one terminal, a failure.
    assert_eq!(settle(&project_settled(&parked, "r", None)).outcome, CompletionOutcomeV1::Failed);
    assert!(hosted_run_in_custody(false, &parked), "a parked run is resumed by the beat, not finished");

    // Controls: a live executor, a dead run with no pause (restart), a finished
    // run and a parked run the owner stopped are not held back.
    assert!(hosted_run_in_custody(true, &json!({"status": "running", "toolCalls": []})));
    let dead = json!({"runId": "r", "status": "running", "toolCalls": [
        {"capabilityId": "external_agent.run", "status": "requested"}]});
    assert!(!hosted_run_in_custody(false, &dead));
    let finished = json!({"runId": "r", "status": "finished", "toolCalls": [
        {"capabilityId": "external_agent.run", "status": "resolved", "output": {"assistantMessage": "Done."}}]});
    assert!(!hosted_run_in_custody(false, &finished));
    let mut stopped = parked.clone();
    stopped["status"] = json!("cancel_requested");
    assert!(!hosted_run_in_custody(false, &stopped));
    assert_eq!(settle(&project_settled(&stopped, "r", None)).outcome, CompletionOutcomeV1::Canceled);
}

/// A crash leaves the run's agent call failed by the restart, and the resume
/// closes the run as cancelled. Only that is told apart from the owner's Stop.
#[test]
fn a_run_the_restart_cut_is_not_told_as_stopped_by_the_owner() {
    let cut = json!({"runId": "r", "status": "cancelled", "toolCalls": [{"capabilityId": "external_agent.run", "status": "failed",
        "error": {"code": "external_agent_interrupted_by_runtime_restart", "message": "Codevalanche restarted while the external agent was running."}}]});
    assert_eq!(settle(&project_settled(&cut, "r", None)).outcome, CompletionOutcomeV1::Canceled);
    assert!(cut_by_restart(&cut));
    let stopped = json!({"runId": "r", "status": "cancelled", "toolCalls": [{"capabilityId": "external_agent.run", "status": "cancelled"}]});
    assert!(!cut_by_restart(&stopped));
}

/// A delivery whose project was deleted while it was starting (the start was
/// refused by the deletion's reservation) proves that nothing of it survives,
/// so the domain can end the one global lease instead of refusing every beat.
/// Anything that may still run, or that ended with its effects possibly done,
/// is never reported absent.
#[test]
fn a_delivery_without_its_project_is_absent_only_when_nothing_of_it_can_survive() {
    let parked = json!({"runId": "r", "status": "running", "toolCalls": [{"capabilityId": "external_agent.run", "status": "resolved",
        "output": {"codevalancheSubscriptionQuota": {"format": "codevalanche-agent-subscription-quota/v1",
            "details": {"provider": "codex", "modelId": "codex:m", "authRoute": "codex_chatgpt_subscription"}}}}]});
    let failed = json!({"runId": "r", "status": "failed", "failedReason": "x", "toolCalls": []});
    let finished = json!({"runId": "r", "status": "finished", "toolCalls": [
        {"capabilityId": "external_agent.run", "status": "resolved", "output": {"assistantMessage": "Done."}}]});
    let dead = json!({"runId": "r", "status": "running", "toolCalls": []});
    assert_eq!(unregistered_observation(None, true, None), UnregisteredRun::Gone("refusal"));
    assert_eq!(unregistered_observation(None, false, None), UnregisteredRun::Gone("run-absent"));
    assert_eq!(unregistered_observation(None, false, Some((false, &failed))), UnregisteredRun::Gone("run-ended"));
    assert_eq!(unregistered_observation(None, false, Some((false, &dead))), UnregisteredRun::Gone("run-ended"));
    assert_eq!(unregistered_observation(Some(true), false, None), UnregisteredRun::Gone("retention-settled"));
    assert_eq!(unregistered_observation(Some(false), false, None), UnregisteredRun::Alive);
    assert_eq!(unregistered_observation(None, false, Some((true, &dead))), UnregisteredRun::Alive);
    assert_eq!(unregistered_observation(None, false, Some((false, &parked))), UnregisteredRun::Alive);
    assert_eq!(unregistered_observation(None, false, Some((false, &finished))), UnregisteredRun::Undetermined);
}
