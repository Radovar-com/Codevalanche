//! Agent → agent messages become rows in the coordinator's chat and a note at
//! its next wake (SPEC-SINCRONIZARE, risk 3); the recipient's woken turn is not
//! taken for the owner writing there.

use super::*;
use crate::watch::{TurnEnd, WatchedTurn};

fn coordinator_wakes(fake: &Fake) -> Vec<RunStart> {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).map(|(_, s)| s.clone()).collect()
}

#[test]
fn a_message_between_agents_is_a_row_for_the_coordinator_and_a_note_at_its_next_wake() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let (a, b) = (started["agents"][0]["id"].as_str().unwrap().to_owned(), started["agents"][1]["id"].as_str().unwrap().to_owned());
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.tick(WS).unwrap();
    let conv = |id: &str| missions.store.agent(id).unwrap().unwrap().conversation_id;
    let (conv_a, conv_b) = (conv(&a), conv(&b));
    let before = coordinator_wakes(&fake).len();
    let posts_before = fake.w().posts.len();

    assert!(missions.peer_line(WS, &conv_a, &conv_b, "  The API moved to /v2, use that.  ").unwrap());
    let rows: Vec<String> = fake.w().posts[posts_before..].iter().map(|(_, body)| body.clone()).collect();
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert!(rows[0].starts_with("From "), "the coordinator chat's own format: {}", rows[0]);
    assert!(rows[0].ends_with(&format!("{} {}\n\nThe API moved to /v2, use that.", crate::peer_lines::MARKER, missions.store.agent(&b).unwrap().unwrap().title)), "{}", rows[0]);
    missions.tick(WS).unwrap();
    assert_eq!(coordinator_wakes(&fake).len(), before, "a message between agents never wakes the coordinator by itself");

    // The message woke b: its turn is not "the owner wrote here".
    missions.observe_turn(WS, WatchedTurn { conversation_id: conv_b.clone(), title: "b".into(), end: TurnEnd::Finished, answer: String::new(), changed_files: vec![] }).unwrap();
    assert_eq!(fake.w().posts.len(), posts_before + 1, "no ownerWrote row for a turn the message started");
    // A later turn nobody else started is the owner's again.
    missions.observe_turn(WS, WatchedTurn { conversation_id: conv_b, title: "b".into(), end: TurnEnd::Finished, answer: String::new(), changed_files: vec![] }).unwrap();
    assert!(fake.w().posts.last().unwrap().1.ends_with("[codevalanche:missions.ownerWrote]"));

    // The coordinator learns it when something else wakes it.
    let run_a = missions.store.agent(&a).unwrap().unwrap().run_id.unwrap();
    fake.set(&run_a, Phase::Finished, "done a", 3);
    missions.tick(WS).unwrap();
    assert_eq!(coordinator_wakes(&fake).len(), before + 1);
    let wake = coordinator_wakes(&fake).last().unwrap().prompt.clone();
    assert!(wake.contains("wrote to the agent") && wake.contains("The API moved to /v2"), "{wake}");
}

#[test]
fn only_messages_between_two_agents_of_an_active_project_are_told() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let a = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let conv_a = missions.store.agent(&a).unwrap().unwrap().conversation_id;
    let posts = fake.w().posts.len();
    assert!(!missions.peer_line(WS, "cwc_plain", &conv_a, "hello").unwrap(), "from an ordinary conversation: the recipient has it");
    assert!(!missions.peer_line(WS, &conv_a, "cwc_plain", "hello").unwrap(), "to an ordinary conversation");
    assert!(!missions.peer_line(WS, &conv_a, &conv_a, "   ").unwrap(), "nothing to say");
    assert!(!missions.peer_line("other_ws", &conv_a, &conv_a, "hello").unwrap(), "another workspace");
    assert_eq!(fake.w().posts.len(), posts);
}
