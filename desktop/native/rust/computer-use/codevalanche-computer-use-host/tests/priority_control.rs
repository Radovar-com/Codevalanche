#![expect(
    clippy::indexing_slicing,
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
use codevalanche_computer_use_host::{
    ApplicationRule, BackendObservation, ComputerUseBackend, ComputerUseGrantStore,
    ComputerUseHost, ControlAppliedState, ControlRequest, ControlScope, GrantDecision, GrantScope,
    NativeControl, OwnedInputCleanup,
};
use codevalanche_computer_use_protocol::{
    AccessibilityState, Application, ApplicationIdentity, CapabilitySnapshot, ComputerUseAction,
    ComputerUseError, ComputerUseErrorCode, ComputerUsePlatform, ComputerUseResponse, ControlTier,
    MouseButton, PermissionStatus, Rect, Screenshot, StopReason, Target,
};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct BackendState {
    action_count: usize,
    agent_left_held: bool,
    human_ctrl_held: bool,
    observation_count: u64,
    release_count: usize,
    emergency_stop: bool,
    stop_after_actions: Option<usize>,
    cleanup_blocked: bool,
    action_fails: bool,
}

struct TestBackend {
    state: Arc<Mutex<BackendState>>,
    target: Option<Target>,
    block: Option<(
        BlockAt,
        std::sync::mpsc::Sender<()>,
        std::sync::mpsc::Receiver<()>,
    )>,
    port: Option<NativeControl>,
}

impl TestBackend {
    fn one_window() -> (Self, Arc<Mutex<BackendState>>) {
        let state = Arc::new(Mutex::new(BackendState::default()));
        (
            Self {
                state: state.clone(),
                block: None,
                port: None,
                target: Some(Target {
                    id: "window-1".to_owned(),
                    app_id: "app-1".to_owned(),
                    title: Some("Fixture".to_owned()),
                    bounds: Rect {
                        x: 0.0,
                        y: 0.0,
                        width: 800.0,
                        height: 600.0,
                    },
                    scale_factor: 1.0,
                    control_tier: ControlTier::Full,
                }),
            },
            state,
        )
    }
}

impl ComputerUseBackend for TestBackend {
    fn capabilities(&self) -> Result<CapabilitySnapshot, ComputerUseError> {
        Ok(CapabilitySnapshot {
            platform: ComputerUsePlatform::Windows,
            capture: true,
            accessibility: true,
            input: true,
            global_escape: true,
            screen_recording_permission: PermissionStatus::NotRequired,
            accessibility_permission: PermissionStatus::Granted,
        })
    }

    fn list_apps(&mut self) -> Result<Vec<Application>, ComputerUseError> {
        self.park(BlockAt::Begin);
        Ok(self
            .target
            .clone()
            .map(|target| Application {
                id: target.app_id.clone(),
                identity: test_identity(),
                display_name: "Fixture".to_owned(),
                is_running: true,
                windows: vec![target],
            })
            .into_iter()
            .collect())
    }

    fn list_windows(&mut self, app_id: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        Ok(self
            .target
            .clone()
            .filter(|target| app_id.is_none_or(|app_id| target.app_id == app_id))
            .into_iter()
            .collect())
    }

    fn launch_app(&mut self, _app_id: &str) -> Result<(), ComputerUseError> {
        Ok(())
    }

    fn observe(&mut self, target: &Target) -> Result<BackendObservation, ComputerUseError> {
        self.park(BlockAt::Observe);
        let mut state = self.state.lock().unwrap();
        state.observation_count += 1;
        Ok(BackendObservation {
            captured_at_ms: 1_788_048_000_000 + state.observation_count,
            screenshot: Some(Screenshot {
                id: format!("backend-shot-{}", state.observation_count),
                mime_type: "image/png".to_owned(),
                data_base64: "iVBORw0KGgo=".to_owned(),
                width: 800,
                height: 600,
                origin_x: target.bounds.x,
                origin_y: target.bounds.y,
                scale_factor: target.scale_factor,
            }),
            accessibility: Some(AccessibilityState {
                tree: "button Fixture [index=1]".to_owned(),
                focused_element: None,
                selected_text: None,
            }),
        })
    }

    fn act(
        &mut self,
        _target: &Target,
        _action: &ComputerUseAction,
    ) -> Result<(), ComputerUseError> {
        let uncancellable = self
            .block
            .as_ref()
            .is_some_and(|(at, _, _)| *at == BlockAt::InsideSdk);
        self.park(if uncancellable {
            BlockAt::InsideSdk
        } else {
            BlockAt::BeforeEffect
        });
        if !uncancellable && self.port.as_ref().is_some_and(|p| !p.permits_own_input()) {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::Interrupted,
                "fake boundary fenced",
                false,
            ));
        }
        let mut state = self.state.lock().unwrap();
        state.action_count += 1;
        state.agent_left_held = uncancellable;
        if uncancellable {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::InputFailed,
                "fake late accepted down",
                false,
            ));
        }
        if state.stop_after_actions == Some(state.action_count) {
            state.emergency_stop = true;
        }
        if state.action_fails {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::InputFailed,
                "fixture partial effect",
                false,
            ));
        }
        Ok(())
    }

    fn release_inputs(&mut self) {
        self.state.lock().unwrap().release_count += 1;
    }

    fn try_release_inputs(&mut self) -> Result<(), ComputerUseError> {
        let mut state = self.state.lock().unwrap();
        state.release_count += 1;
        if state.cleanup_blocked {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::Unavailable,
                "computer_use_owned_input_cleanup_unconfirmed",
                false,
            ));
        }
        state.agent_left_held = false;
        Ok(())
    }

    fn emergency_stop_requested(&self) -> bool {
        self.state.lock().unwrap().emergency_stop
    }
}

fn test_identity() -> ApplicationIdentity {
    ApplicationIdentity {
        canonical_id: "windows:test-fixture".to_owned(),
        digest: "a".repeat(64),
    }
}

fn approved_store() -> ComputerUseGrantStore {
    let mut store = ComputerUseGrantStore::empty("unused-rules.json".into());
    store
        .upsert(ApplicationRule {
            grant_id: "grant-1".to_owned(),
            identity: test_identity(),
            display_name: "Fixture".to_owned(),
            control_tier: ControlTier::Full,
            decision: GrantDecision::Allow,
            scope: GrantScope::Always,
            session_id: None,
            approved_at_ms: 1_788_048_000_000,
            revoked_at_ms: None,
        })
        .unwrap();
    store
}

// No WindowsBackend, subprocess, hook, capture or input SDK is instantiated.
#[derive(Clone, Copy, PartialEq)]
enum BlockAt {
    Begin,
    Observe,
    BeforeEffect,
    InsideSdk,
}
impl TestBackend {
    fn park(&mut self, at: BlockAt) {
        if self.block.as_ref().is_some_and(|(kind, _, _)| *kind == at) {
            let (_, entered, gate) = self.block.take().unwrap();
            entered.send(()).unwrap();
            gate.recv().unwrap();
        }
    }
}
struct Trace {
    before: codevalanche_computer_use_host::StopAck,
    after: codevalanche_computer_use_host::StopAck,
    result: Result<(), ComputerUseError>,
    events: Vec<ComputerUseResponse>,
    state: Arc<Mutex<BackendState>>,
}
fn blocked(at: BlockAt, physical: bool, cleanup_blocked: bool) -> Trace {
    let (mut backend, state) = TestBackend::one_window();
    state.lock().unwrap().human_ctrl_held = true;
    state.lock().unwrap().cleanup_blocked = cleanup_blocked;
    let sink = state.clone();
    let port = NativeControl::new("fake-independent-worker".into(), move || {
        let Ok(mut os) = sink.try_lock() else {
            return OwnedInputCleanup::Pending;
        };
        if os.cleanup_blocked {
            return OwnedInputCleanup::Pending;
        }
        os.agent_left_held = false;
        OwnedInputCleanup::Complete
    });
    let (entered, entry) = std::sync::mpsc::channel();
    let (release, gate) = std::sync::mpsc::channel();
    backend.block = Some((at, entered, gate));
    backend.port = Some(port.clone());
    let native_port = port.clone();
    let worker = std::thread::spawn(move || {
        let mut host =
            ComputerUseHost::new(backend, approved_store()).with_control_port(native_port);
        let result = (|| {
            let session = host.begin_session("run-1", "turn-1", "app-1", "window-1", "grant-1")?;
            if at == BlockAt::Observe {
                host.observe(&session.id)?;
            }
            if matches!(at, BlockAt::BeforeEffect | BlockAt::InsideSdk) {
                let shot = host.observe(&session.id)?;
                host.act(
                    &session.id,
                    &session.target.id,
                    &shot.id,
                    vec![ComputerUseAction::Click {
                        x: 1.0,
                        y: 1.0,
                        button: MouseButton::Left,
                        count: 1,
                    }],
                )?;
            }
            Ok(())
        })();
        host.poll_emergency_stop();
        (result, host.take_host_events())
    });
    entry
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    let snap = port.snapshot();
    if physical {
        port.latch_physical_escape();
    } // physical key-up does not reset this
    let request = ControlRequest {
        control_seq: 1,
        authority_epoch: snap.authority_epoch,
        scope: ControlScope {
            host_epoch: snap.host_epoch,
            generation: Some(snap.owner.as_ref().unwrap().generation),
            run_id: Some("run-1".into()),
            turn_id: Some("turn-1".into()),
            session_id: snap.owner.as_ref().unwrap().session_id.clone(),
        },
        reason: if physical {
            StopReason::EscapePressed
        } else {
            StopReason::UserRequested
        },
        deadline: 0,
    };
    port.control(request).unwrap();
    port.service_cleanup();
    let before = port.receipt(1).unwrap();
    release.send(()).unwrap();
    let (result, events) = worker.join().unwrap();
    port.service_cleanup();
    let after = port.receipt(1).unwrap();
    Trace {
        before,
        after,
        result,
        events,
        state,
    }
}
#[test]
fn priority_native_stop_of_blocked_begin_never_publishes_the_late_session() {
    let trace = blocked(BlockAt::Begin, false, false);
    assert_eq!(trace.before.applied_state, ControlAppliedState::Stopped);
    assert!(trace.result.is_err());
    assert!(trace.events.is_empty());
    assert_eq!(trace.state.lock().unwrap().action_count, 0);
}
#[test]
fn priority_native_physical_escape_cleans_while_capture_remains_blocked() {
    let trace = blocked(BlockAt::Observe, true, false);
    assert_eq!(trace.before.applied_state, ControlAppliedState::Stopped);
    assert!(trace.result.is_err());
    assert_eq!(
        trace
            .events
            .iter()
            .filter(|event| matches!(
                event,
                ComputerUseResponse::SessionStopped {
                    reason: StopReason::EscapePressed,
                    ..
                }
            ))
            .count(),
        1
    );
    assert!(trace.state.lock().unwrap().human_ctrl_held);
}
#[test]
fn priority_native_fence_at_fake_sdk_boundary_prevents_parked_effect() {
    let trace = blocked(BlockAt::BeforeEffect, false, false);
    assert_eq!(trace.before.applied_state, ControlAppliedState::Unknown);
    assert_eq!(trace.before.unknown_effects.len(), 1);
    assert!(trace.result.is_err());
    assert_eq!(trace.state.lock().unwrap().action_count, 0);
    assert_eq!(trace.after.applied_state, ControlAppliedState::Stopped);
}
#[test]
fn priority_native_sdk_already_in_flight_stays_unknown_then_cleans_late_prefix() {
    let trace = blocked(BlockAt::InsideSdk, false, false);
    assert_eq!(trace.before.applied_state, ControlAppliedState::Unknown);
    assert_eq!(trace.before.unknown_effects.len(), 1);
    assert!(trace.result.is_err());
    assert_eq!(trace.after.applied_state, ControlAppliedState::Stopped);
    assert_eq!(trace.after.unknown_effects.len(), 1);
    let os = trace.state.lock().unwrap();
    assert_eq!(os.action_count, 1);
    assert!(!os.agent_left_held);
    assert!(os.human_ctrl_held);
}
#[test]
fn priority_native_unconfirmed_cleanup_never_publishes_terminal_stop() {
    let trace = blocked(BlockAt::Observe, true, true);
    assert_eq!(trace.before.applied_state, ControlAppliedState::Unknown);
    assert_eq!(trace.after.applied_state, ControlAppliedState::Unknown);
    assert!(trace.result.is_err());
    assert!(!trace
        .events
        .iter()
        .any(|event| matches!(event, ComputerUseResponse::SessionStopped { .. })));
    assert!(trace
        .events
        .iter()
        .any(|event| matches!(event, ComputerUseResponse::Error { .. })));
    assert!(trace.state.lock().unwrap().human_ctrl_held);
}

#[test]
fn priority_native_standby_host_cannot_cleanup_another_hosts_live_generation() {
    let (owner_backend, _) = TestBackend::one_window();
    let (standby_backend, standby_state) = TestBackend::one_window();
    let port = NativeControl::new("shared-fake-boot".into(), || OwnedInputCleanup::Complete);
    let mut owner =
        ComputerUseHost::new(owner_backend, approved_store()).with_control_port(port.clone());
    let mut standby =
        ComputerUseHost::new(standby_backend, approved_store()).with_control_port(port.clone());
    let session = owner
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-1")
        .unwrap();
    let result = standby.try_shutdown();
    let releases = standby_state.lock().unwrap().release_count;
    assert!(
        result.is_err(),
        "a host without that positive owner must not enter global cleanup"
    );
    assert_eq!(releases, 0);
    assert_eq!(port.snapshot().owner.unwrap().session_id, Some(session.id));
}

#[test]
fn priority_native_ready_metadata_cannot_starve_a_latched_escape() {
    use codevalanche_computer_use_host::run_ndjson_with_emergency_stop;
    let (backend, _) = TestBackend::one_window();
    let port = NativeControl::new("busy-fake-worker".into(), || OwnedInputCleanup::Complete);
    let mut host = ComputerUseHost::new(backend, approved_store()).with_control_port(port.clone());
    host.begin_session("run-1", "turn-1", "app-1", "window-1", "grant-1")
        .unwrap();
    port.latch_physical_escape();
    let mut lines = vec![];
    for (id, kind) in [("ready-hello", "hello"), ("ready-shutdown", "shutdown")] {
        lines.extend(serde_json::to_vec(&serde_json::json!({"protocolVersion":codevalanche_computer_use_protocol::PROTOCOL_VERSION,
            "requestId":id,"runId":"run-1","turnId":"turn-1","request":{"type":kind}})).unwrap());
        lines.push(b'\n');
    }
    let mut output = vec![];
    run_ndjson_with_emergency_stop(std::io::Cursor::new(lines), &mut output, &mut host).unwrap();
    let replies: Vec<serde_json::Value> = String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(replies[0]["response"]["type"], "session_stopped");
    assert_eq!(replies[0]["response"]["reason"], "escape_pressed");
    assert_eq!(replies[1]["requestId"], "ready-hello");
    assert_eq!(replies[2]["response"]["type"], "shutdown");
}

fn v203_fixture() -> (
    ComputerUseHost<TestBackend>,
    Arc<Mutex<BackendState>>,
    String,
    codevalanche_computer_use_protocol::Observation,
) {
    let (backend, state) = TestBackend::one_window();
    let mut host = ComputerUseHost::new(backend, approved_store());
    let session = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-1")
        .unwrap();
    let observation = host.observe(&session.id).unwrap();
    {
        let mut os = state.lock().unwrap();
        os.cleanup_blocked = true;
        os.agent_left_held = true;
        os.human_ctrl_held = true;
    }
    assert!(host
        .stop_session(&session.id, StopReason::UserRequested)
        .is_err());
    (host, state, session.id, observation)
}
#[test]
fn v203_periodic_retry_finalizes_without_another_stop_and_emits_exactly_once() {
    let (mut host, state, id, _) = v203_fixture();
    assert!(host.retry_stopping_cleanup().is_err());
    assert!(host.take_host_events().is_empty());
    state.lock().unwrap().cleanup_blocked = false;
    let receipt = host.retry_stopping_cleanup().unwrap();
    assert!(receipt.cleanup_confirmed);
    assert_eq!(receipt.finalized_session_ids, [id.clone()]);
    assert_eq!(receipt.remaining_stopping_sessions, 0);
    assert!(host.control_port().snapshot().owner.is_none());
    let events = host.take_host_events();
    assert_eq!(events.len(), 1);
    assert!(
        matches!(&events[0],ComputerUseResponse::SessionStopped{session_id,reason:StopReason::UserRequested} if session_id==&id)
    );
    assert!(host
        .retry_stopping_cleanup()
        .unwrap()
        .finalized_session_ids
        .is_empty());
    assert!(host.take_host_events().is_empty());
    let os = state.lock().unwrap();
    assert!(!os.agent_left_held);
    assert!(os.human_ctrl_held);
}
#[test]
fn v203_new_admission_retries_cleanup_before_it_can_use_the_machine() {
    let (mut host, state, id, _) = v203_fixture();
    let blocked = host
        .begin_session("new-run", "turn", "app-1", "window-1", "grant-1")
        .unwrap_err();
    assert!(blocked
        .message
        .contains("Release any held key or mouse button"));
    state.lock().unwrap().cleanup_blocked = false;
    let fresh = host
        .begin_session("new-run", "turn", "app-1", "window-1", "grant-1")
        .unwrap();
    assert_ne!(fresh.id, id);
    assert!(host.observe(&id).is_err());
}
#[test]
fn v203_act_retries_but_never_executes_the_retired_sessions_effect() {
    let (mut host, state, id, shot) = v203_fixture();
    state.lock().unwrap().cleanup_blocked = false;
    let error = host
        .act(
            &id,
            &shot.target_id,
            &shot.id,
            vec![ComputerUseAction::Click {
                x: 1.0,
                y: 1.0,
                button: MouseButton::Left,
                count: 1,
            }],
        )
        .unwrap_err();
    assert_eq!(error.code, ComputerUseErrorCode::SessionNotFound);
    assert_eq!(state.lock().unwrap().action_count, 0);
    assert!(host.control_port().snapshot().owner.is_none());
}
#[test]
fn v203_periodic_retry_leaves_an_unrelated_live_host_owner_untouched() {
    let (owner_backend, _) = TestBackend::one_window();
    let (standby_backend, state) = TestBackend::one_window();
    let port = NativeControl::new("retry-shared-boot".into(), || OwnedInputCleanup::Complete);
    let mut owner =
        ComputerUseHost::new(owner_backend, approved_store()).with_control_port(port.clone());
    let mut standby =
        ComputerUseHost::new(standby_backend, approved_store()).with_control_port(port.clone());
    owner
        .begin_session("owner", "turn", "app-1", "window-1", "grant-1")
        .unwrap();
    assert!(standby.try_shutdown().is_err());
    assert!(standby.retry_stopping_cleanup().is_err());
    assert_eq!(state.lock().unwrap().release_count, 0);
    assert_eq!(port.snapshot().owner.unwrap().run_id, "owner");
}
#[test]
fn v203_idle_retry_does_not_cleanup_an_active_session() {
    let (backend, state) = TestBackend::one_window();
    let mut host = ComputerUseHost::new(backend, approved_store());
    host.begin_session("active", "turn", "app-1", "window-1", "grant-1")
        .unwrap();
    assert!(host
        .retry_stopping_cleanup()
        .unwrap()
        .finalized_session_ids
        .is_empty());
    assert_eq!(state.lock().unwrap().release_count, 0);
}

#[test]
fn v203_normal_heartbeat_recovers_without_a_new_escape_or_stop_request() {
    let (mut host, state, id, _) = v203_fixture();
    state.lock().unwrap().cleanup_blocked = false;
    assert!(host.poll_emergency_stop());
    assert!(host.control_port().snapshot().owner.is_none());
    assert!(host.take_host_events().iter().any(|event|matches!(event,ComputerUseResponse::SessionStopped{session_id,..} if session_id==&id)));
    assert!(!host.poll_emergency_stop());
}
#[test]
fn v203_retry_releases_old_lease_before_a_new_host_can_acquire_it() {
    let root = tempfile::tempdir().unwrap();
    let (backend, state) = TestBackend::one_window();
    let mut host =
        ComputerUseHost::new(backend, approved_store()).with_lease_root(root.path().into());
    let session = host
        .begin_session("old-run", "turn", "app-1", "window-1", "grant-1")
        .unwrap();
    state.lock().unwrap().cleanup_blocked = true;
    assert!(host
        .stop_session(&session.id, StopReason::UserRequested)
        .is_err());
    assert!(root.path().join("computer-use.lock").exists());
    state.lock().unwrap().cleanup_blocked = false;
    host.retry_stopping_cleanup().unwrap();
    assert!(!root.path().join("computer-use.lock").exists());
    let (backend, _) = TestBackend::one_window();
    let mut next =
        ComputerUseHost::new(backend, approved_store()).with_lease_root(root.path().into());
    next.begin_session("fresh-run", "turn", "app-1", "window-1", "grant-1")
        .unwrap();
}
#[test]
fn v203_recovery_event_is_written_before_a_new_session_response() {
    use codevalanche_computer_use_host::run_ndjson;
    let (mut host, state, id, _) = v203_fixture();
    state.lock().unwrap().cleanup_blocked = false;
    let line=serde_json::json!({"protocolVersion":codevalanche_computer_use_protocol::PROTOCOL_VERSION,"requestId":"new-begin","runId":"new-run","turnId":"turn",
        "request":{"type":"begin_session","appId":"app-1","windowId":"window-1","grantId":"grant-1"}}).to_string()+"\n";
    let mut output = vec![];
    run_ndjson(
        std::io::Cursor::new(line.into_bytes()),
        &mut output,
        &mut host,
    )
    .unwrap();
    let responses: Vec<serde_json::Value> = String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(responses[0]["response"]["type"], "session_stopped");
    assert_eq!(responses[0]["response"]["sessionId"], id);
    assert_eq!(responses[1]["response"]["type"], "session_started");
}
