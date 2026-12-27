//! 23 Dec 2026: what an owner's turn that took updates leaves behind when it ends badly.
use std::sync::Arc;

use crate::engine::{CoordinatorTurn, Phase, Role};
use crate::engine_tests::{setup, start, Fake, WS};
use crate::model::{EventKind, COORDINATOR};
use crate::store_tests::open;
use crate::Missions;

fn owner_turn(m: &Missions, fake: &Fake, run: &str) {
    fake.set(run, Phase::Running, "", 1);
    m.on_coordinator_turn(CoordinatorTurn {
        workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_coord".into(),
        run_id: run.into(), model_id: Some("anthropic/claude".into()), words: "How is it going?".into(), by_missions: false,
    }).unwrap();
}

/// After a good wake, the owner's running turn took one update of the given kind.
fn took(kind: EventKind) -> (tempfile::TempDir, Missions, Fake, String) {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.w().dispatched = true;
    fake.w().steer_ok = true;
    fake.set("run_coord_1", Phase::Finished, "Started.", 1);
    start(&m, "call_1", 1);
    fake.finish(&m.store.agents(WS).unwrap()[0].run_id.clone().unwrap());
    m.tick(WS).unwrap();
    let wake = m.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    assert_ne!(wake, "run_coord_1", "the coordinator was woken");
    fake.set(&wake, Phase::Finished, "Read it.", 3);
    m.tick(WS).unwrap();
    // The app's one reminder that the agent was not checked has come and gone.
    fake.advance_for_tests(15 * 60_000);
    m.tick(WS).unwrap();
    let reminded = m.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    fake.set(&reminded, Phase::Finished, "Later.", 5);
    m.tick(WS).unwrap();
    owner_turn(&m, &fake, "run_owner_1");
    let agent = m.store.agents(WS).unwrap()[0].agent_id.clone();
    m.store.push_event(WS, &agent, "Late news.", kind).unwrap();
    m.tick(WS).unwrap();
    assert!(m.store.delivered_by("run_owner_1").unwrap().iter().any(|i| i.body == "Late news."), "the owner's turn took it");
    (dir, m, fake, agent)
}

fn wakes(fake: &Fake) -> usize {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).count()
}
fn tellings(fake: &Fake) -> usize {
    let w = fake.w();
    w.started.iter().filter(|(_, s)| s.role == Role::Coordinator && s.prompt.contains("Late news")).count()
        + w.steers.iter().filter(|(_, text)| text.contains("Late news")).count()
}
fn waiting(m: &Missions) -> usize {
    m.store.pending_inbox(WS, COORDINATOR).unwrap().iter().filter(|i| i.body == "Late news.").count()
}
/// Every Coordinator run the app started itself fails at the provider, as the owner's did.
fn outage(m: &Missions, fake: &Fake, minutes: i64) {
    for _ in 0..minutes * 2 {
        fake.advance_for_tests(30_000);
        m.tick(WS).unwrap();
        let run = m.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
        if !run.starts_with("run_owner") {
            fake.set(&run, Phase::Failed, "", 9);
        }
    }
}

#[test]
fn an_outage_after_the_owners_failed_turn_starts_no_wakes_and_leaves_no_card() {
    for phase in [Phase::Failed, Phase::Interrupted] {
        let (_dir, m, fake, _) = took(EventKind::FileConflict);
        let before = wakes(&fake);
        fake.set("run_owner_1", phase, "", 9);
        outage(&m, &fake, 60);
        assert!(m.store.open_owner_cards(WS).unwrap().is_empty(), "{phase:?}");
        assert_eq!((wakes(&fake) - before, waiting(&m)), (0, 1), "{phase:?}: it waits, once, and nothing is started");
    }
}

#[test]
fn the_owners_next_turn_takes_the_update_exactly_once() {
    for kind in [EventKind::FileConflict, EventKind::OwnerAction] {
        let (_dir, m, fake, _) = took(kind);
        fake.set("run_owner_1", Phase::Failed, "", 9);
        m.tick(WS).unwrap();
        assert_eq!(tellings(&fake), 1);
        owner_turn(&m, &fake, "run_owner_2");
        for _ in 0..5 { fake.advance_for_tests(30_000); m.tick(WS).unwrap(); }
        assert_eq!(tellings(&fake), 2, "{kind:?}: the failed turn, then the next one");
        assert!(m.store.delivered_by("run_owner_2").unwrap().iter().any(|i| i.body == "Late news."));
        fake.set("run_owner_2", Phase::Finished, "All good.", 5);
        outage(&m, &fake, 10);
        assert_eq!((tellings(&fake), waiting(&m)), (2, 0), "{kind:?}: never told again");
        assert!(m.store.open_owner_cards(WS).unwrap().is_empty());
    }
}

#[test]
fn something_new_wakes_the_coordinator_with_both() {
    let (_dir, m, fake, agent) = took(EventKind::FileConflict);
    fake.set("run_owner_1", Phase::Failed, "", 9);
    m.tick(WS).unwrap();
    let before = wakes(&fake);
    m.store.push_event(WS, &agent, "Newer news.", EventKind::FileConflict).unwrap();
    m.tick(WS).unwrap();
    assert_eq!(wakes(&fake) - before, 1);
    let prompt = fake.w().started.last().unwrap().1.prompt.clone();
    assert!(prompt.contains("Late news") && prompt.contains("Newer news"), "{prompt}");
}

#[test]
fn the_owners_stop_keeps_what_the_turn_took() {
    let (_dir, m, fake, _) = took(EventKind::FileConflict);
    let before = wakes(&fake);
    fake.set("run_owner_1", Phase::Cancelled, "", 9);
    outage(&m, &fake, 5);
    assert_eq!((wakes(&fake) - before, waiting(&m), tellings(&fake)), (0, 0, 1));
    assert!(m.store.open_owner_cards(WS).unwrap().is_empty());
}

/// 1.1.90 left the update delivered to a failed owner's turn and closed; the new version starts.
#[test]
fn the_first_start_after_the_update_raises_no_card_for_an_old_failure() {
    let (dir, m, fake, _) = took(EventKind::FileConflict);
    let before = wakes(&fake);
    drop(m);
    fake.set("run_owner_1", Phase::Failed, "", 9);
    fake.advance_for_tests(30 * 24 * 60 * 60_000);
    let m = Missions::new(open(&dir), Arc::new(fake.clone()));
    outage(&m, &fake, 5);
    assert!(m.store.open_owner_cards(WS).unwrap().is_empty());
    assert_eq!((wakes(&fake) - before, waiting(&m)), (0, 1));
}

/// The dead card 1.1.90 could already leave for an owner's turn (no wake before it).
#[test]
fn try_again_works_on_a_card_an_owners_failed_turn_left() {
    let (_dir, m, fake, _) = took(EventKind::FileConflict);
    let counters = m.store.watch_snapshot(WS).unwrap();
    m.store.fail_wake(WS, "run_owner_1", &counters, true, false).unwrap();
    fake.set("run_owner_1", Phase::Failed, "", 9);
    let card = m.store.open_owner_cards(WS).unwrap().remove(0);
    m.retry_owner_card(WS, card.id).unwrap();
    assert!(m.store.open_owner_cards(WS).unwrap().is_empty());
    assert_eq!((tellings(&fake), waiting(&m)), (2, 0), "a wake took it, once");
}

/// An older update set aside with a card, then the owner's failed turn gave back a later one.
fn older_card_and_given_back() -> (tempfile::TempDir, Missions, Fake, i64) {
    let (dir, m, fake, agent) = took(EventKind::FileConflict);
    let counters = m.store.watch_snapshot(WS).unwrap();
    m.store.fail_wake(WS, "run_owner_1", &counters, true, false).unwrap();
    let card = m.store.open_owner_cards(WS).unwrap().remove(0).id;
    fake.set("run_owner_1", Phase::Finished, "Answered.", 5);
    m.tick(WS).unwrap();
    owner_turn(&m, &fake, "run_owner_2");
    m.store.push_event(WS, &agent, "Newer news.", EventKind::FileConflict).unwrap();
    m.tick(WS).unwrap();
    assert!(m.store.delivered_by("run_owner_2").unwrap().iter().any(|i| i.body == "Newer news."));
    fake.set("run_owner_1", Phase::Failed, "", 9);
    fake.set("run_owner_2", Phase::Failed, "", 9);
    m.tick(WS).unwrap();
    (dir, m, fake, card)
}

#[test]
fn try_again_on_an_older_card_starts_even_after_a_later_failed_turn() {
    let (_dir, m, fake, card) = older_card_and_given_back();
    let before = wakes(&fake);
    m.retry_owner_card(WS, card).unwrap();
    assert_eq!(wakes(&fake) - before, 1, "the owner asked for it now");
    let prompt = fake.w().started.last().unwrap().1.prompt.clone();
    assert!(prompt.contains("Late news") && prompt.contains("Newer news"), "{prompt}");
}

#[test]
fn a_restart_of_the_coordinator_hears_what_the_failed_turn_gave_back() {
    let (_dir, m, fake, _) = took(EventKind::FileConflict);
    fake.set("run_owner_1", Phase::Failed, "", 9);
    m.tick(WS).unwrap();
    let before = wakes(&fake);
    m.restart_coordinator(WS, None).unwrap();
    m.tick(WS).unwrap();
    assert_eq!((wakes(&fake) - before, waiting(&m)), (1, 0));
}

/// Each failed try makes a card of its own: the card says its updates were
/// already tried, or the app's own single try starts again on every new card.
#[test]
fn a_card_left_by_a_failed_try_says_its_updates_were_already_tried() {
    let (_dir, m, fake, agent) = took(EventKind::FileConflict);
    let counters = m.store.watch_snapshot(WS).unwrap();
    m.store.fail_wake(WS, "run_owner_1", &counters, true, false).unwrap();
    fake.set("run_owner_1", Phase::Failed, "", 9);
    let shown = m.open_owner_cards_json(WS).unwrap();
    assert_eq!((shown.len(), shown[0].get("retried")), (1, None), "nobody tried it yet: {shown:?}");
    m.retry_owner_card(WS, shown[0]["id"].as_i64().unwrap()).unwrap();
    m.store.push_event(WS, &agent, "Newer news.", EventKind::FileConflict).unwrap();
    outage(&m, &fake, 240);
    let left = m.open_owner_cards_json(WS).unwrap();
    assert!(!left.is_empty(), "the try failed too");
    let of = |body: &str| {
        let cards = m.store.open_owner_cards(WS).unwrap();
        let card = cards.iter().find(|c| m.store.inbox_rows(WS, &c.event_ids).unwrap().iter().any(|i| i.body == body)).unwrap();
        left.iter().find(|shown| shown["id"] == card.id).unwrap().clone()
    };
    assert_eq!(of("Late news.")["retried"], true, "{left:?}");
}

/// 25 Dec 2026: the app dies during the owner's turn that took an update and is opened again. The owner
/// writes at once, before the engine's first look: that look then saw only the new turn, and the update
/// stayed with the cut one for good.
#[test]
fn a_turn_the_owner_starts_before_the_first_look_does_not_lose_the_update() {
    for phase in [Phase::Interrupted, Phase::Failed] {
        let (dir, m, fake, _) = took(EventKind::FileConflict);
        drop(m);
        fake.set("run_owner_1", phase, "", 9);
        let m = Missions::new(open(&dir), Arc::new(fake.clone()));
        owner_turn(&m, &fake, "run_owner_2");
        for _ in 0..5 { fake.advance_for_tests(30_000); m.tick(WS).unwrap(); }
        assert!(m.store.delivered_by("run_owner_2").unwrap().iter().any(|i| i.body == "Late news."), "{phase:?}");
        assert_eq!((tellings(&fake), waiting(&m)), (2, 0), "{phase:?}: the cut turn, then the next one");
        fake.set("run_owner_2", Phase::Finished, "All good.", 5);
        outage(&m, &fake, 10);
        assert_eq!((tellings(&fake), waiting(&m)), (2, 0), "{phase:?}: never told again");
        assert!(m.store.open_owner_cards(WS).unwrap().is_empty());
    }
}

/// The runtime may settle the cut turn only after the next one began, and that one may be cut too.
#[test]
fn every_turn_left_behind_is_looked_at_once_it_has_ended() {
    let (dir, m, fake, _) = took(EventKind::FileConflict);
    drop(m);
    let m = Missions::new(open(&dir), Arc::new(fake.clone()));
    owner_turn(&m, &fake, "run_owner_2");
    owner_turn(&m, &fake, "run_owner_3");
    m.tick(WS).unwrap();
    assert_eq!(tellings(&fake), 1, "the first turn still runs");
    fake.set("run_owner_1", Phase::Interrupted, "", 9);
    fake.set("run_owner_2", Phase::Interrupted, "", 9);
    for _ in 0..3 { fake.advance_for_tests(30_000); m.tick(WS).unwrap(); }
    assert!(m.store.delivered_by("run_owner_3").unwrap().iter().any(|i| i.body == "Late news."));
    assert_eq!((tellings(&fake), waiting(&m)), (2, 0));
}

#[test]
fn a_turn_left_behind_that_answered_or_was_stopped_gives_nothing_back() {
    for (phase, answer) in [(Phase::Finished, "Read it."), (Phase::Interrupted, "I read it and"), (Phase::Cancelled, "")] {
        let (_dir, m, fake, _) = took(EventKind::FileConflict);
        fake.set("run_owner_1", phase, answer, 9);
        owner_turn(&m, &fake, "run_owner_2");
        for _ in 0..5 { fake.advance_for_tests(30_000); m.tick(WS).unwrap(); }
        assert_eq!((tellings(&fake), waiting(&m)), (1, 0), "{phase:?}");
    }
}

/// An update handed to the turn left behind, whose receipt comes only after the turn was seen ended.
#[test]
fn a_turn_left_behind_is_looked_at_after_its_last_delivery_is_settled() {
    let (_dir, m, fake, agent) = took(EventKind::FileConflict);
    fake.w().steer_outcome = Some(crate::steering::SteerOutcome::Unknown);
    m.store.push_event(WS, &agent, "Second news.", EventKind::FileConflict).unwrap();
    m.tick(WS).unwrap();
    owner_turn(&m, &fake, "run_owner_2");
    fake.set("run_owner_1", Phase::Interrupted, "", 9);
    // The delivery was asked about a moment ago, with the turn still going.
    m.left_turns_failed(&m.store.project(WS).unwrap().unwrap()).unwrap();
    fake.w().steer_outcome = Some(crate::steering::SteerOutcome::Accepted);
    for _ in 0..4 { fake.advance_for_tests(120_000); m.tick(WS).unwrap(); }
    let second = m.store.delivered_by("run_owner_2").unwrap();
    assert!(second.iter().any(|i| i.body == "Second news."), "{second:?}");
}
