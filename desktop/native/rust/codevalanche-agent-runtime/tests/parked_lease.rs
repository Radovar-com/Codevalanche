//! L5e: a parked Claude process still owns the credential it was launched with
//! (`retainClaudeCliConnectionProcessRevocation`): revoking its managed lease
//! ends the child after its turn has ended, and still ends it once a later run
//! has adopted it. Everything is synthetic; the Claude CLI is the fixture.
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{self, ControlCommand, ControlReply},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    provider_routes::managed::ConnectionRun,
    AgentResult,
};
use codevalanche_ai_connections::connections_runtime::RuntimeAuthority;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

const EPOCH: &str = "epoch_parked";
const CONNECTION: &str = "cvconn_00000001-0000-4000-8000-000000000001";

/// The fixture's model reservation, holding the managed connection a real
/// Claude reservation would hold.
struct Managed {
    inner: Arc<dyn ModelReservation>,
    run: ConnectionRun,
}
impl ModelReservation for Managed {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.inner.launch_material(args)
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.run.assert_current()?;
        self.inner.assert_current()
    }
    fn admit_turn(&self) -> AgentResult<()> {
        self.run.admit_turn()
    }
    fn managed_run(&self) -> Option<&ConnectionRun> {
        Some(&self.run)
    }
}

fn authority() -> (Arc<RuntimeAuthority>, String) {
    let authority = Arc::new(RuntimeAuthority::new());
    let incarnation = authority.apply(&json!({"operation": "challenge"}))["incarnationId"].as_str().unwrap().to_owned();
    let frame = json!({"operation": "snapshot", "incarnationId": incarnation, "storeEpoch": EPOCH, "storeRevision": 1, "legacyDefaults": {},
        "connections": [{"connectionId": CONNECTION, "providerId": "anthropic", "credentialValue": "synthetic-parked-key", "runConfig": {},
            "activation": {"activationId": "act_1", "connectionId": CONNECTION, "configRevision": 1, "credentialRef": {"credentialId": "cred_1", "version": "v1"},
                "storeEpoch": EPOCH, "policyId": "codevalanche-api-key", "policyRevision": 1, "enabledForNewRuns": true}}]});
    assert_eq!(authority.apply(&frame)["ok"], true);
    (authority, incarnation)
}
fn revoke(authority: &RuntimeAuthority, incarnation: &str) {
    let frame = json!({"operation": "fence", "incarnationId": incarnation, "storeEpoch": EPOCH, "connectionId": CONNECTION, "mutationId": "mut_revoke", "expectedActivationId": "act_1"});
    assert_eq!(authority.apply(&frame)["ok"], true);
}
/// Resources whose model holds a lease on the managed connection.
fn managed(root: &std::path::Path, runner: Arc<support::FixtureRunner>, sink: Arc<support::Sink>, authority: &Arc<RuntimeAuthority>) -> actors::ActorResources {
    let mut resources = support::resources(root, runner, sink);
    let lease = authority.capture(CONNECTION, "anthropic").unwrap().expect("a lease");
    resources.model = Arc::new(Managed { inner: resources.model.clone(), run: ConnectionRun::new(authority.clone(), "anthropic", Some(lease), true) });
    resources
}
fn park(sink: &support::Sink, actor: &actors::RunningActor) {
    support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e["kind"] == "native_request"));
    actor
        .handle
        .submit(ControlCommand::Respond { id: json!("permission-fixture"), result: json!({"behavior": "allow", "updatedInput": {}}), error: None })
        .unwrap()
        .recv_timeout(Duration::from_secs(3))
        .unwrap();
    support::wait_until(|| actor.handle.is_retained());
}
fn run() -> actors::claude::ClaudeRun {
    actors::claude::ClaudeRun {
        helper: support::helper(),
        launch_options: json!({"model": "fixture-model", "streamInput": true, "extraArgs": ["claude-bg"]}),
        collector_options: json!({}),
        initial_input: json!({"type": "user"}),
        accepts_effort: true,
        mcp: None,
        parked: None,
        plugin: None,
    }
}

#[test]
fn revoking_the_lease_of_a_parked_process_ends_its_cli_and_closing_ends_it() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let (authority, incarnation) = authority();
    let sink = Arc::new(support::Sink::default());
    let actor = actors::claude::spawn(managed(temp.path(), runner, sink.clone(), &authority), run(), 4);
    park(&sink, &actor);
    // Parked and current: the child stays.
    assert!(actor.completion.recv_timeout(Duration::from_millis(300)).is_err());
    revoke(&authority, &incarnation);
    // P13 (execuție 36): the CLI ends; what the agent left running stays
    // until the agent is closed.
    support::wait_until(|| actor.handle.cli_ended());
    assert!(actor.completion.recv_timeout(Duration::from_millis(300)).is_err(), "the Job outlived the CLI");
    actor.handle.retire();
    let done = actor.completion.recv_timeout(Duration::from_secs(5)).expect("closing the agent ends it");
    assert!(done.closure_confirmed, "{done:?}");
    assert_eq!(done.failure.as_deref(), Some("claude_cli_credential_rotated"));
}

#[test]
fn a_metadata_fence_leaves_a_parked_process_alone() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let (authority, incarnation) = authority();
    let sink = Arc::new(support::Sink::default());
    let actor = actors::claude::spawn(managed(temp.path(), runner, sink.clone(), &authority), run(), 4);
    park(&sink, &actor);
    let frame = json!({"operation": "fence", "incarnationId": incarnation, "storeEpoch": EPOCH, "connectionId": CONNECTION, "mutationId": "mut_label", "expectedActivationId": "act_1", "mutationEffect": "preserve_active"});
    assert_eq!(authority.apply(&frame)["ok"], true);
    assert!(actor.completion.recv_timeout(Duration::from_millis(500)).is_err());
    actor.handle.retire();
    assert!(actor.completion.recv_timeout(Duration::from_secs(5)).unwrap().closure_confirmed);
}

#[test]
fn revoking_the_launch_lease_ends_the_cli_a_later_run_adopted() {
    check_adopted_lease(true);
}
#[test]
fn revoking_the_launch_lease_during_an_adopted_approval_closes_the_active_run() {
    check_adopted_lease(false);
}
fn check_adopted_lease(parked: bool) {
    struct Transfer;
    impl actors::parked::RetainedHandoffAuthority for Transfer {
        fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
            Ok(Box::new(()))
        }
    }
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let (authority, incarnation) = authority();
    let first = Arc::new(support::Sink::default());
    let actor = actors::claude::spawn(managed(temp.path(), runner.clone(), first.clone(), &authority), run(), 4);
    park(&first, &actor);
    // The adopting run has no managed connection of its own.
    let second = Arc::new(support::Sink::default());
    let handoff = actors::claude::ClaudeHandoff {
        resources: support::resources(temp.path(), runner, second.clone()),
        authority: Box::new(Transfer),
        initial_input: json!({"type": "user"}),
        collector_options: json!({}),
        accepts_effort: true,
        mcp: None,
        parked: None,
    };
    let reply = actor.handle.submit(ControlCommand::ClaudeHandoff(Box::new(handoff))).unwrap().recv_timeout(Duration::from_secs(3)).unwrap();
    assert_eq!(reply, ControlReply::Accepted);
    if parked {
        // Finish the adopting run before asking for the parked CLI and Job lifecycle.
        park(&second, &actor);
    } else {
        support::wait_until(|| second.0.lock().unwrap().iter().any(|e| e["kind"] == "native_request"));
        assert!(!actor.handle.is_retained());
    }
    assert!(actor.completion.recv_timeout(Duration::from_millis(300)).is_err());
    revoke(&authority, &incarnation);
    if !parked {
        let done = actor.completion.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(done.closure_confirmed, "{done:?}");
        assert_eq!(done.failure.as_deref(), Some("claude_cli_credential_rotated"));
        return;
    }
    // P13 (execuție 36): the CLI ends; what the agent left running stays
    // until the agent is closed.
    support::wait_until(|| actor.handle.cli_ended());
    assert!(actor.completion.recv_timeout(Duration::from_millis(300)).is_err(), "the Job outlived the CLI");
    actor.handle.retire();
    let done = actor.completion.recv_timeout(Duration::from_secs(5)).expect("closing the agent ends the adopted child");
    assert!(done.closure_confirmed, "{done:?}");
    assert_eq!(done.failure.as_deref(), Some("claude_cli_credential_rotated"));
    let _: Value = json!(null);
}
