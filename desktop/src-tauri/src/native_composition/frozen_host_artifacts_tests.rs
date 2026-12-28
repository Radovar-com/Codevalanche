//! Replays tests/fixtures/fn3-agent-runtime/host-artifacts-node.json: the patch git gave for each
//! edit, and the write report of a run nobody observed. Its `policy` text is held by
//! agents_owners_host_tests::the_initial_policy_is_the_desktop_start_journal_defaults.
use super::*;
use codevalanche_fs_journal::turn::{contents::{TurnEntryKind, TurnEntrySide}, TurnChange};
#[path = "../../../../tests/support/frozen.rs"]
mod frozen;
use frozen::Frozen;

#[test]
fn every_frozen_edit_gives_the_same_patch() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/fn3-agent-runtime/host-artifacts-node.json")).unwrap();
    let mut out = Frozen::default();
    out.row("writeSafety", &fixture["writeSafety"], &json!(unobserved_write_safety().to_string()));
    let side = |text: &Value| {
        text.as_str().map(|text| TurnEntrySide { kind: TurnEntryKind::File, bytes: Some(text.as_bytes().to_vec()), executable: false, target: None })
    };
    for case in fixture["cases"].as_array().unwrap() {
        let field = |key: &str| case[key].as_str().unwrap().to_owned();
        let change = TurnChange { path: field("path").into(), kind: field("kind"), from_path: None };
        let patch = diff::render(&[TurnChangeContents { change, before: side(&case["before"]), after: side(&case["after"]) }]).content;
        out.text(&field("name"), &field("diff"), &patch);
    }
    out.same();
}
