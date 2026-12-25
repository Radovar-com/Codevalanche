use super::*;
use crate::actors::controls::control_channel;

fn physical(handle: ActorHandle, owner: &str) -> PhysicalActor {
    PhysicalActor {
        handle,
        current: Mutex::new(owner.into()),
        closed: Mutex::new(None),
        changed: Condvar::new(),
        adoption: Mutex::new(()),
        key: None,
        choice: ModelChoice { connection_id: "c".into(), driver_id: "d".into(), model_id: "m".into(), harness_id: "claude".into() },
        credential_generation: "g".into(),
        launch: None,
        tasks: Mutex::new(Vec::new()),
        last_used_at: Mutex::new(std::time::Instant::now()),
        live_mode: Default::default(),
    }
}

#[test]
fn n10_s4_r5_a_stop_for_a_taken_before_b_adopts_never_reaches_b() {
    let (handle, inbox) = control_channel(4);
    let actor = physical(handle.clone(), "run-a");
    // Stop A passes its checks and holds A's handle...
    let for_a = actor.bound_handle("run-a").expect("A holds the actor");
    // ...B adopts the same actor and works...
    actor.hand_to("run-b").unwrap();
    inbox.adopted();
    assert!(actor.bound_handle("run-a").is_none(), "A no longer holds it");
    // ...then the old Stop resumes.
    let snapshot = for_a.stop();
    for_a.retire();
    assert!(!snapshot.answered_before_abort);
    assert!(!handle.stop_requested(), "B's turn got no Stop");
    assert!(!inbox.retire_requested(), "B's actor was not retired");
    // Control: B's own Stop reaches it.
    actor.bound_handle("run-b").expect("B holds it").stop();
    assert!(handle.stop_requested());
}

/// RV1 r5 H1: an adoption the actor refuses gives it back to A as a
/// hand-over of its own: a handle bound for B in that window stops
/// nothing, and A's Stop taken now reaches it.
#[test]
fn n10_s4_r5_a_refused_adoption_gives_the_actor_back_as_a_handover() {
    let (handle, _inbox) = control_channel(4);
    let actor = physical(handle.clone(), "run-a");
    actor.hand_to("run-b").unwrap();
    let for_b = actor.bound_handle("run-b").expect("B holds it in the window");
    actor.hand_to("run-a").unwrap();
    for_b.stop();
    for_b.retire();
    assert!(!handle.stop_requested(), "B's handle from the window stops nothing");
    actor.bound_handle("run-a").expect("A holds it again").stop();
    assert!(handle.stop_requested(), "A's Stop taken now reaches it");
}

/// RV2 G1/G2: every change of who holds a kept actor (an adoption, the
/// parked CLI's own turn, each way back after a refusal) goes through
/// `hand_to`, so each is a new generation. Nothing else writes the owner.
#[test]
fn n10_s4_r5_every_change_of_holder_is_a_handover() {
    let source = include_str!("retained.rs");
    let code = source.split("#[cfg(test)]").next().unwrap_or_default();
    let compact: String = code.split_whitespace().collect();
    assert!(!compact.contains("*physical.current"), "the holder is written only in hand_to");
    assert_eq!(compact.matches("*owner=id.into();").count(), 1, "one write, in hand_to");
    let harness_turn = code.split("fn adopt_harness_turn").nth(1).expect("the parked CLI's own turn");
    let harness_turn = harness_turn.split("\n    pub").next().unwrap_or(harness_turn);
    assert!(harness_turn.contains("physical.hand_to(id)?"), "the own turn takes the actor by a hand-over");
    assert!(harness_turn.contains("physical.hand_to(&previous)?"), "and gives it back by one");
}

/// RV2 G3: a run acts on its actor only while it holds it, and the handle
/// it took then stops nothing once the actor was handed over.
#[test]
fn n10_s4_r5_a_run_acts_on_its_actor_only_while_it_holds_it() {
    let (handle, _inbox) = control_channel(4);
    let actor = Arc::new(physical(handle.clone(), "run-a"));
    let for_a = held_handle(Some(&handle), Some(&actor), "run-a").expect("A holds it");
    assert!(held_handle(Some(&handle), Some(&actor), "run-b").is_none(), "B does not hold it yet");
    actor.hand_to("run-b").unwrap();
    assert!(held_handle(Some(&handle), Some(&actor), "run-a").is_none(), "A no longer holds it");
    for_a.stop();
    for_a.retire();
    assert!(!handle.stop_requested(), "A's earlier handle stops nothing of B's");
    assert!(held_handle(None, Some(&actor), "run-b").is_none(), "a run without an actor acts on nothing");
    let (own, _own_inbox) = control_channel(4);
    held_handle(Some(&own), None, "run-c").expect("an actor that is not kept is its run's").stop();
    assert!(own.stop_requested());
}

/// S37-05 (RV2 N1): during a hand-over from A to B the actor is kept by
/// B, not by A; an actor that is not kept is kept by nobody.
#[test]
fn n10_s37_05_a_kept_actor_is_kept_by_its_holder_only() {
    let (handle, inbox) = control_channel(4);
    let actor = Arc::new(physical(handle.clone(), "run-a"));
    assert!(!kept_by(Some(&handle), Some(&actor), "run-a"), "not kept yet");
    inbox.set_retained(true);
    assert!(kept_by(Some(&handle), Some(&actor), "run-a"));
    actor.hand_to("run-b").unwrap();
    assert!(!kept_by(Some(&handle), Some(&actor), "run-a"), "A handed it over");
    assert!(kept_by(Some(&handle), Some(&actor), "run-b"));
    assert!(kept_by(Some(&handle), None, "run-c"), "an actor that is not shared is its run's");
    assert!(!kept_by(None, Some(&actor), "run-b"));
}

/// RV2 G3: every Stop or retirement on a run's behalf takes the run's
/// handle through `held_handle`/`bound_handle`; the stored handle is never
/// copied out raw, and the kept actor's own handle is never stopped directly.
#[test]
fn n10_s4_r5_every_stop_on_behalf_of_a_run_goes_through_its_holding() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/runtime");
    let mut seen = 0;
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("rs") {
            continue;
        }
        let source = std::fs::read_to_string(&path).unwrap();
        let code = source.split("#[cfg(test)]").next().unwrap_or_default();
        let compact: String = code.split_whitespace().collect();
        for raw in [".actor.clone()", ".actor.as_ref().and_then(", ".handle.stop()", ".handle.retire()"] {
            assert!(!compact.contains(raw), "{} uses `{raw}`", path.display());
        }
        seen += 1;
    }
    assert!(seen > 10, "the runtime sources were read");
}

/// RV2 N2: a parked child's own turn whose parking run no longer holds
/// the actor is marked ended, so it does not keep the child alive.
#[test]
fn n10_s4_r5_a_parked_turn_of_a_run_that_handed_over_is_ended() {
    use super::super::harness_turns::{harness_opening, HarnessOpening};
    let (handle, inbox) = control_channel(4);
    handle.enable_harness_turns();
    let actor = Arc::new(physical(handle.clone(), "run-a"));
    assert!(inbox.observe_parked_frame(&serde_json::json!({"type":"system","subtype":"init"}), true).is_some());
    inbox.observe_parked_frame(&serde_json::json!({"type":"result"}), true);
    assert!(inbox.harness_turn_holds(), "precondition: the child's own turn is open");
    actor.hand_to("run-b").unwrap();
    let held = held_handle(Some(&handle), Some(&actor), "run-a");
    assert!(matches!(harness_opening(Some(actor.clone()), true, held, "run-a"), HarnessOpening::Ended));
    assert!(!inbox.harness_turn_holds(), "the turn no run will open does not hold the child");
    assert!(matches!(harness_opening(Some(actor.clone()), true, None, "run-b"), HarnessOpening::Open(_)));
}

fn subagent_stop() -> ControlCommand {
    ControlCommand::Subagent { stop: true, child_id: "child".into(), message: String::new(), message_id: String::new() }
}

/// RV2: a command taken for a run that handed the actor over is refused.
#[test]
fn n10_s4_r5_a_command_for_a_run_that_handed_over_is_refused() {
    let (handle, _inbox) = control_channel(4);
    let actor = physical(handle.clone(), "run-a");
    let for_a = actor.bound_handle("run-a").unwrap();
    actor.hand_to("run-b").unwrap();
    assert_eq!(for_a.submit(subagent_stop()).err(), Some("actor_handed_over"));
    assert!(actor.bound_handle("run-b").unwrap().submit(subagent_stop()).is_ok(), "B's own command goes through");
}

#[test]
fn n10_s4_r5_a_stop_applied_before_the_handover_stays_with_a() {
    let (handle, inbox) = control_channel(4);
    let actor = physical(handle.clone(), "run-a");
    actor.bound_handle("run-a").unwrap().stop();
    assert!(handle.stop_requested(), "A's Stop applies while A holds it");
    actor.hand_to("run-b").unwrap();
    inbox.adopted();
    assert!(!handle.stop_requested(), "the adoption starts B without A's Stop");
}

#[test]
fn claude_on_creator_local_spawns_fresh_resume_instead_of_reusing_revoked_round_env() {
    let local_claude = ModelChoice {
        connection_id: "local".into(),
        driver_id: crate::provider_routes::engine::DRIVER_ID.into(),
        model_id: "qwen4:q4".into(),
        harness_id: "claude-code".into(),
    };
    let cloud_claude = ModelChoice {
        connection_id: "anthropic".into(),
        driver_id: "anthropic".into(),
        model_id: "claude-sonnet-4".into(),
        harness_id: "claude-code".into(),
    };
    let local_codex = ModelChoice {
        connection_id: "local".into(),
        driver_id: crate::provider_routes::engine::DRIVER_ID.into(),
        model_id: "qwen4:q4".into(),
        harness_id: "codex".into(),
    };
    assert!(claude_local_round_requires_fresh_process(true, &local_claude));
    assert!(!claude_local_round_requires_fresh_process(true, &cloud_claude));
    assert!(!claude_local_round_requires_fresh_process(false, &local_codex));
}

include!("retained_idle_tests.rs");
