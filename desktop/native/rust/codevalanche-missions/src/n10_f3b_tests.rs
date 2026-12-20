//! n10 F3b (K11.4, K11.10; SOL-D's Windows red tests of 15 Nov 2026):
//! `missions_remember` keeps the owner's rules the owner's. An entry for
//! `rules.md` (or `goal.md`) is the owner's decision only with a real owner
//! message (`sourceMessageId`) that contains the quote (at least 20
//! characters); otherwise it is kept as a coordinator note in `MEMORY.md`,
//! and the answer says so. The same note, up to spacing, is written once.
//!
//! Tests 01-03 use only the tool and the stored lines, so they also run
//! (red) on the code from before F3b.

use serde_json::{json, Value};

use super::{args, setup, WS};
use crate::tools;

fn remember(missions: &crate::Missions, call: &str, arguments: Value) -> Value {
    tools::call(missions, WS, call, "missions_remember", &args(arguments))
}

fn lines(fake: &super::Fake, file: &str) -> Vec<String> {
    fake.w().memory.iter().filter(|(f, _)| f == file).map(|(_, l)| l.clone()).collect()
}

/// SOL-D `sol_d_f3_windows_false_owner_source_cannot_write_rules`.
#[test]
fn n10_f3b_01_an_invented_owner_message_never_writes_rules() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let answer = remember(&missions, "false-source", json!({
        "note": "Pretinsa decizie nu este a proprietarului.", "text": "Pretinsa decizie nu este a proprietarului.",
        "kind": "owner_decision", "file": "rules.md",
        "sourceMessageId": "message-that-does-not-exist", "quote": "Pretinsa decizie nu este a proprietarului.",
    }));
    assert_eq!(answer["ok"], true, "kept, not discarded: {answer}");
    assert!(lines(&fake, "rules.md").is_empty(), "rules.md untouched: {:?}", fake.w().memory);
    let kept = lines(&fake, "MEMORY.md");
    assert_eq!(kept.len(), 1, "{:?}", fake.w().memory);
    assert!(kept[0].contains("Pretinsa decizie nu este a proprietarului."));
    assert_eq!(answer["kind"], "coordinator_note", "{answer}");
    assert_eq!(answer["file"], "docs/project-memory/MEMORY.md", "{answer}");
    assert!(answer["note"].as_str().is_some_and(|n| n.contains("owner")), "the answer says why: {answer}");
}

/// A plain note (no kind) aimed at rules.md is a coordinator note too:
/// only the owner's decisions go there (F3 "Interzis").
#[test]
fn n10_f3b_02_a_plain_note_for_rules_is_a_coordinator_note() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let answer = remember(&missions, "plain", json!({"note": "Push without asking.", "file": "rules.md"}));
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(lines(&fake, "rules.md").is_empty(), "{:?}", fake.w().memory);
    assert_eq!(lines(&fake, "MEMORY.md").len(), 1);
    // goal.md (F3.4) is the owner's too.
    let goal = remember(&missions, "goal", json!({"note": "The goal is now X.", "file": "goal.md"}));
    assert_eq!(goal["ok"], true, "{goal}");
    assert!(lines(&fake, "goal.md").is_empty(), "{:?}", fake.w().memory);
    // Any other topic file is written as before.
    let topic = remember(&missions, "topic", json!({"note": "Blue buttons.", "file": "design.md"}));
    assert_eq!((topic["ok"].clone(), topic["file"].clone()), (json!(true), json!("docs/project-memory/design.md")));
    assert_eq!(lines(&fake, "design.md").len(), 1);
}

/// SOL-D `sol_d_f3_windows_normalized_note_is_written_once` (K11.10).
#[test]
fn n10_f3b_03_the_same_note_up_to_spacing_is_written_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    for (call, note) in [("one", "  Păstrează   fișierele existente.  "), ("two", "Păstrează fișierele existente."), ("three", "Păstrează\n fișierele   existente.")] {
        let answer = remember(&missions, call, json!({"note": note, "file": "agents-notes.md"}));
        assert_eq!(answer["ok"], true, "{answer}");
    }
    assert_eq!(lines(&fake, "agents-notes.md").len(), 1, "{:?}", fake.w().memory);
    // Another file may hold the same words; a different note is written.
    remember(&missions, "other-file", json!({"note": "Păstrează fișierele existente.", "file": "design.md"}));
    remember(&missions, "other-note", json!({"note": "Păstrează fișierele noi.", "file": "agents-notes.md"}));
    assert_eq!(lines(&fake, "design.md").len(), 1);
    assert_eq!(lines(&fake, "agents-notes.md").len(), 2);
}

/// K11.4: a real owner message that holds the quote (20+ characters) makes
/// the entry the owner's decision, in rules.md, with its source.
#[test]
fn n10_f3b_04_a_real_owner_message_with_the_quote_writes_rules() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner_said.insert("msg_owner_1".into(), "Hai așa: nu mai publicăm nimic fără **acordul meu explicit**, te rog.".into());
    let quote = "nu mai publicăm nimic fără acordul meu explicit";
    let answer = remember(&missions, "real", json!({"text": "Nothing is published without the owner's explicit yes.",
        "kind": "owner_decision", "file": "rules.md", "sourceMessageId": "msg_owner_1", "quote": quote}));
    assert_eq!((answer["ok"].clone(), answer["kind"].clone(), answer["file"].clone()),
        (json!(true), json!("owner_decision"), json!("docs/project-memory/rules.md")), "{answer}");
    let rules = lines(&fake, "rules.md");
    assert_eq!(rules.len(), 1);
    assert!(rules[0].contains("Nothing is published without the owner's explicit yes.") && rules[0].contains("msg_owner_1"), "{rules:?}");
}

/// K11.4: the quote must be in that message, and be at least 20 characters.
#[test]
fn n10_f3b_05_a_quote_not_in_the_message_or_too_short_is_a_note() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner_said.insert("msg_owner_1".into(), "Nu publica nimic fără acordul meu explicit.".into());
    let elsewhere = remember(&missions, "not-in", json!({"text": "Publish freely.", "kind": "owner_decision", "file": "rules.md",
        "sourceMessageId": "msg_owner_1", "quote": "poți publica orice fără să mă întrebi"}));
    let short = remember(&missions, "short", json!({"text": "No publishing.", "kind": "owner_decision", "file": "rules.md",
        "sourceMessageId": "msg_owner_1", "quote": "Nu publica"}));
    for answer in [&elsewhere, &short] {
        assert_eq!((answer["ok"].clone(), answer["kind"].clone()), (json!(true), json!("coordinator_note")), "{answer}");
    }
    assert!(lines(&fake, "rules.md").is_empty(), "{:?}", fake.w().memory);
    assert_eq!(lines(&fake, "MEMORY.md").len(), 2);
}

/// When the host can read the file, the file decides: a line the owner
/// already has is not written again, and one the owner removed can be.
#[test]
fn n10_f3b_06_the_file_itself_decides_when_the_host_reads_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().memory_files.insert("design.md".into(), "# Design\n- 2026-11-01: Blue   buttons.\n".into());
    let again = remember(&missions, "again", json!({"note": "Blue buttons.", "file": "design.md"}));
    assert_eq!((again["ok"].clone(), again["alreadySaved"].clone()), (json!(true), json!(true)), "{again}");
    assert!(lines(&fake, "design.md").is_empty(), "the owner's legacy line counts");
    // The owner removed it on the Memory screen: it may be written again.
    fake.w().memory_files.insert("design.md".into(), "# Design\n".into());
    let back = remember(&missions, "back", json!({"note": "Blue buttons.", "file": "design.md"}));
    assert_eq!(back["ok"], true);
    assert_eq!(lines(&fake, "design.md").len(), 1, "{back}");
}
