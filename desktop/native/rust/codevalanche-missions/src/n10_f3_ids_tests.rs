//! n10 F3 (K11.4, integrator 15 Nov 2026): the Coordinator can cite the id of
//! the owner message that decided something. Until now it never saw an id:
//! its CLI gets the owner's words as a plain turn, so every decision it kept
//! landed in MEMORY.md as its own note. `missions_read_owner` reads the
//! owner's own last messages in the coordinator chat (not the app's wakes,
//! not the Coordinator's replies), each with its id, and that id is what
//! `missions_remember` takes as `sourceMessageId`.
//!
//! These tests use only the tools and the stored lines, so they run (red) on
//! the code from before.

use serde_json::{json, Value};

use super::{args, setup, WS};
use crate::tools;

fn call(missions: &crate::Missions, id: &str, tool: &str, arguments: Value) -> Value {
    tools::call(missions, WS, id, tool, &args(arguments))
}

fn owner_wrote(fake: &super::Fake, id: &str, at: &str, text: &str) {
    let mut w = fake.w();
    w.owner_said.insert(id.into(), text.into());
    w.owner_rows.push((id.into(), at.into(), text.into()));
}

#[test]
fn n10_f3_ids_01_the_coordinator_cites_the_owner_message_that_decided() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    owner_wrote(&fake, "msg_a", "2026-11-15T09:00:00Z", "Pornește două agenturi pentru pagina de login.");
    owner_wrote(&fake, "msg_b", "2026-11-15T09:05:00Z", "De acum: nu publica nimic fără acordul meu explicit.");
    let read = call(&missions, "read", "missions_read_owner", json!({}));
    assert_eq!(read["ok"], true, "{read}");
    let messages = read["messages"].as_array().cloned().unwrap_or_default();
    assert_eq!(messages.iter().map(|m| m["id"].clone()).collect::<Vec<_>>(), vec![json!("msg_a"), json!("msg_b")], "oldest first: {read}");
    assert_eq!(messages[1]["at"], "2026-11-15T09:05:00Z");
    // The Coordinator finds the decision by its words and cites that id.
    let decided = messages.iter().find(|m| m["text"].as_str().is_some_and(|t| t.contains("acordul meu explicit"))).expect("the decision is read");
    let id = decided["id"].as_str().unwrap();
    let kept = call(&missions, "keep", "missions_remember", json!({
        "text": "Nothing is published without the owner's explicit yes.", "kind": "owner_decision", "file": "rules.md",
        "sourceMessageId": id, "quote": "nu publica nimic fără acordul meu explicit",
    }));
    assert_eq!((kept["ok"].clone(), kept["kind"].clone(), kept["file"].clone()),
        (json!(true), json!("owner_decision"), json!("docs/project-memory/rules.md")), "{kept}");
    let rules: Vec<String> = fake.w().memory.iter().filter(|(f, _)| f == "rules.md").map(|(_, l)| l.clone()).collect();
    assert_eq!(rules.len(), 1, "{:?}", fake.w().memory);
    assert!(rules[0].contains("message msg_b"), "the line names its source: {rules:?}");
}

#[test]
fn n10_f3_ids_02_count_takes_the_last_messages_and_is_bounded() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    for n in 1..=3 {
        owner_wrote(&fake, &format!("msg_{n}"), &format!("2026-11-15T09:0{n}:00Z"), &format!("Mesajul {n}."));
    }
    let last = call(&missions, "one", "missions_read_owner", json!({"count": 1}));
    assert_eq!(last["ok"], true, "{last}");
    assert_eq!(last["messages"].as_array().map(Vec::len), Some(1), "{last}");
    assert_eq!(last["messages"][0]["id"], "msg_3");
    for bad in [json!(0), json!(101), json!("five")] {
        let refused = call(&missions, "bad", "missions_read_owner", json!({"count": bad}));
        assert_eq!(refused["ok"], false, "{refused}");
        assert!(refused["error"].as_str().is_some_and(|e| e.contains("count")), "{refused}");
    }
}

#[test]
fn n10_f3_ids_03_the_coordinator_is_told_how_to_keep_a_decision_with_its_source() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    let playbook = crate::text::playbook(&project, true);
    assert!(playbook.contains("missions_read_owner") && playbook.contains("sourceMessageId"), "{playbook}");
    assert!(tools::READ_ONLY_TOOLS.contains(&"missions_read_owner"), "it only reads: no once-only key");
}
