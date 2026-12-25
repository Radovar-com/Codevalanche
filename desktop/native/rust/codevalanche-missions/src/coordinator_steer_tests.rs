//! 22 Dec 2026: updates handed to the Coordinator's running turn are
//! received, waiting, or not known; a lost receipt is never "received", and
//! never a second telling.

use std::sync::Arc;

use serde_json::json;

use crate::engine_tests::{args, setup, Fake, WS};
use crate::store_tests::open;
use crate::steering::SteerOutcome;
use crate::{tools, Missions, Phase, COORDINATOR};

const RESULT: &str = "The API is built.";

/// The Coordinator is in a turn and its agent has just finished.
fn result_during_a_turn(dir: &tempfile::TempDir) -> (Missions, Fake) {
    let (missions, fake) = setup(dir);
    fake.set("run_coord_1", Phase::Running, "", 2);
    let answer = tools::call(&missions, WS, "call_a", "missions_start_agents",
        &args(json!({"agents": [{"title": "A", "instructions": "Build the API."}]})));
    assert_eq!(answer["ok"], true, "{answer}");
    let run = missions.store.agents(WS).unwrap()[0].run_id.clone().unwrap();
    fake.set(&run, Phase::Finished, RESULT, 9);
    (missions, fake)
}

fn waiting(missions: &Missions) -> usize {
    missions.store.pending_inbox(WS, COORDINATOR).unwrap().len()
}

fn received(missions: &Missions, run: &str) -> usize {
    missions.store.delivered_by(run).unwrap().len()
}

/// How many times the words reached a turn: handed to the running one, or in a wake.
fn told(fake: &Fake) -> usize {
    let w = fake.w();
    w.steers.iter().filter(|(_, m)| m.contains(RESULT)).count()
        + w.started.iter().filter(|(_, s)| s.role == crate::Role::Coordinator && s.prompt.contains(RESULT)).count()
}

#[test]
fn an_unknown_receipt_is_not_a_received_update() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = result_during_a_turn(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions.tick(WS).unwrap();
    assert_eq!(told(&fake), 1);
    assert_eq!(received(&missions, "run_coord_1"), 0, "nothing says the turn got it");
}

#[test]
fn a_late_receipt_settles_the_same_delivery_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = result_during_a_turn(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions.tick(WS).unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    missions.tick(WS).unwrap();
    assert_eq!((told(&fake), waiting(&missions), received(&missions, "run_coord_1")), (1, 0, 0));
    assert!(!fake.w().steer_lookups.is_empty(), "the same delivery is asked about");
    fake.w().steer_outcome = Some(SteerOutcome::Accepted);
    fake.advance_for_tests(120_000);
    missions.tick(WS).unwrap();
    assert_eq!((told(&fake), waiting(&missions)), (1, 0));
    assert!(received(&missions, "run_coord_1") > 0);
    let looks = fake.w().steer_lookups.clone();
    assert!(looks.iter().all(|i| i == &looks[0]), "one identity: {looks:?}");
    fake.advance_for_tests(120_000);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().steer_lookups.len(), looks.len(), "a settled delivery is not asked about");
}

#[test]
fn a_turn_that_ended_without_a_receipt_leaves_one_card_and_no_second_telling() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = result_during_a_turn(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions.tick(WS).unwrap();
    fake.set("run_coord_1", Phase::Finished, "Done for now.", 20);
    for _ in 0..3 {
        missions.tick(WS).unwrap();
    }
    assert_eq!(told(&fake), 1, "not known is never told again by itself");
    let cards = missions.store.open_owner_cards(WS).unwrap();
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].as_json()["kind"], "delivery_unconfirmed");
    // The owner asks: now they are told, once.
    missions.retry_owner_card(WS, cards[0].id).unwrap();
    assert_eq!(told(&fake), 2);
    assert!(missions.store.open_owner_cards(WS).unwrap().is_empty());
    assert_eq!(missions.retry_owner_card(WS, cards[0].id).unwrap_err().code, "owner_card_resolved");
    missions.tick(WS).unwrap();
    assert_eq!(told(&fake), 2);
}

#[test]
fn a_receipt_found_when_the_owner_tries_again_is_not_told_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = result_during_a_turn(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions.tick(WS).unwrap();
    fake.set("run_coord_1", Phase::Finished, "Done for now.", 20);
    missions.tick(WS).unwrap();
    let card = missions.store.open_owner_cards(WS).unwrap()[0].id;
    fake.w().steer_outcome = Some(SteerOutcome::Accepted);
    missions.retry_owner_card(WS, card).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!((told(&fake), waiting(&missions)), (1, 0));
    assert!(received(&missions, "run_coord_1") > 0);
}

#[test]
fn words_that_were_never_sent_wait_and_are_told_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = result_during_a_turn(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::NotSent);
    missions.tick(WS).unwrap();
    assert!(waiting(&missions) > 0, "they are still waiting");
    assert_eq!(received(&missions, "run_coord_1"), 0);
    fake.w().steers.clear();
    fake.w().steer_outcome = Some(SteerOutcome::Accepted);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!((told(&fake), waiting(&missions)), (1, 0));
}

#[test]
fn an_app_closed_between_saving_and_sending_sends_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = result_during_a_turn(&dir);
    // What a close right after the save leaves: a saved group and no receipt.
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions.tick(WS).unwrap();
    fake.w().steers.clear();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    fake.w().steer_outcome = Some(SteerOutcome::NotSent);
    let project = missions.store.project(WS).unwrap().unwrap();
    missions.reconcile_groups(&project).unwrap();
    assert!(waiting(&missions) > 0, "no receipt was ever saved: nothing was sent");
    fake.w().steer_outcome = Some(SteerOutcome::Accepted);
    missions.tick(WS).unwrap();
    assert_eq!((told(&fake), waiting(&missions)), (1, 0));
}

#[test]
fn a_refused_delivery_waits_for_the_next_turn_without_being_asked_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = result_during_a_turn(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::Refused);
    for _ in 0..3 {
        missions.tick(WS).unwrap();
    }
    assert_eq!(told(&fake), 1, "one refusal, not one per poll");
    assert!(waiting(&missions) > 0);
    fake.set("run_coord_1", Phase::Finished, "Done for now.", 20);
    missions.tick(WS).unwrap();
    assert_eq!((told(&fake), waiting(&missions)), (2, 0), "the wake carries it");
}

#[test]
fn an_unconfirmed_delivery_does_not_hold_back_later_updates() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = result_during_a_turn(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions.tick(WS).unwrap();
    fake.w().steer_outcome = Some(SteerOutcome::Accepted);
    let answer = tools::call(&missions, WS, "call_b", "missions_start_agents",
        &args(json!({"agents": [{"title": "B", "instructions": "Build the page."}]})));
    let id = answer["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    let run = missions.store.agent(&id).unwrap().unwrap().run_id.unwrap();
    fake.set(&run, Phase::Finished, "The page is built.", 9);
    missions.tick(WS).unwrap();
    assert!(fake.w().steers.iter().any(|(_, m)| m.contains("The page is built.")));
    assert_eq!(told(&fake), 1);
}
