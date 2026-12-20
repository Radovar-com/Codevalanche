//! Replays scripts/fn3/harness-choice-oracle.mts on real files: for every
//! prior document, whether the incumbent wrote, the exact bytes it left and
//! what it set aside as unreadable.
use codevalanche_agent_runtime::runtime::harness_choice;
use serde_json::{json, Value};

#[test]
fn a_relative_or_unwritable_profile_saves_nothing_and_never_fails() {
    assert!(!harness_choice::record(std::path::Path::new("relative"), "openai", "codex", "2026-10-30T10:00:00.000Z"));
    let temp = tempfile::tempdir().unwrap();
    let blocked = temp.path().join(harness_choice::FILE_NAME);
    std::fs::create_dir(&blocked).unwrap();
    assert!(!harness_choice::record(temp.path(), "openai", "codex", "2026-10-30T10:00:00.000Z"));
}

#[test]
fn s6_a_valid_memory_too_large_to_read_is_kept_aside_not_written_over() {
    let temp = tempfile::tempdir().unwrap();
    let file = temp.path().join(harness_choice::FILE_NAME);
    let pad = "x".repeat(70 * 1024);
    let prior = serde_json::to_string(&json!({
        "format": harness_choice::FORMAT,
        "choices": [{"driverId":"anthropic","harnessId":"claude-code","chosenAt":"2026-10-29T10:00:00.000Z"}],
        "note": pad,
    }))
    .unwrap();
    std::fs::write(&file, &prior).unwrap();
    assert!(harness_choice::record(temp.path(), "openai", "codex", "2026-10-30T10:00:00.000Z"));
    let aside: Vec<_> = std::fs::read_dir(temp.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with("harness-choices.json.corrupt-"))
        .collect();
    assert_eq!(aside.len(), 1, "a memory this build could not read was written over with nothing kept");
    assert_eq!(std::fs::read_to_string(aside[0].path()).unwrap(), prior);
    let now: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(now["choices"][0]["driverId"], "openai");
}
