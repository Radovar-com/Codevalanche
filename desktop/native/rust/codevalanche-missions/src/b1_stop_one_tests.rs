//! B1 / T10 (mandate "ordinea mesajelor", 5 Dec 2026): Stop on worker A
//! stops only A, B keeps working, and the Coordinator cannot start A again
//! until the owner writes after the stop. Proof test: already correct on the
//! base (b2f4241c1b); kept as the guard of the engine side of B1.
use crate::engine::{Delivery, NOT_DELIVERED_STOPPED_BY_OWNER};
use crate::engine_tests::{setup, start, WS};
use crate::sol_24n_0035_tests::COORD;
use crate::*;

#[test]
fn b1_stop_on_worker_a_leaves_b_working_and_a_is_not_restarted_by_the_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let (a, b) = (started["agents"][0]["id"].as_str().unwrap().to_owned(), started["agents"][1]["id"].as_str().unwrap().to_owned());
    fake.set("run_1", Phase::Running, "", 1);
    fake.set("run_2", Phase::Running, "", 1);
    missions.tick(WS).unwrap();
    missions.stop_agent(WS, &a, true).unwrap();
    missions.tick(WS).unwrap();
    let cancels = fake.w().cancels.clone();
    assert_eq!(cancels, vec!["run_1".to_owned()], "only A's run is cancelled");
    assert!(missions.store.agent(&b).unwrap().unwrap().shown_state().is_running(), "B keeps working");
    let starts = fake.w().started.len();
    let (_, delivery) = missions.message_agent_identified(WS, &a, "Proceeding with the next task.", false, Some(COORD)).unwrap();
    assert_eq!(delivery, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER));
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().started.len(), starts, "A is not started again");
}
