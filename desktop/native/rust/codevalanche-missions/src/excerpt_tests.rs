//! 1.1.82, point 3: a long answer reaches the coordinator thin.

use crate::excerpt::*;
use crate::model::Agent;
use crate::text::{wake_section, ANSWER_MAX_CHARS};

fn long_answer(report: &str) -> String {
    let mut out = String::from("I fixed the login redirect.\nThe cause was a stale cookie check.\nI changed two files.\n");
    for i in 0..60 {
        out.push_str(&format!("Step {i}: detail that only matters when someone reads the whole answer, number {i}.\n"));
    }
    out.push_str("All twelve tests pass.\nNothing is left on my side.\nThe branch is ready.\n");
    out.push_str(report);
    out
}

#[test]
fn a_short_answer_is_copied_whole() {
    let part = excerpt("  Done: the login page works.\n\nTwo files changed.  ");
    assert_eq!(part.text, "Done: the login page works.\n\nTwo files changed.");
    assert!(part.whole && part.lines == 2);
}

#[test]
fn a_long_answer_keeps_its_first_and_last_lines_and_loses_the_middle() {
    let part = excerpt(&long_answer(""));
    assert_eq!(
        part.text,
        "I fixed the login redirect.\nThe cause was a stale cookie check.\nI changed two files.\n[...]\n\
All twelve tests pass.\nNothing is left on my side.\nThe branch is ready."
    );
    assert_eq!((part.whole, part.lines, part.head, part.tail, part.report), (false, 66, 3, 3, false));
}

#[test]
fn a_long_answer_with_a_report_ends_with_how_the_work_ended() {
    let report = "```codevalanche-report\n{\n  \"status\": \"partial\",\n  \"summary\": \"Login fixed, logout not yet\",\n  \"changed_files\": [\"a.ts\", \"b.ts\"],\n  \"tests\": [{\"cmd\": \"npm test\", \"passed\": 12}],\n  \"result\": \"12\",\n  \"remaining\": [\"logout\"],\n  \"questions\": [\"Keep the old cookie name?\"]\n}\n```\n";
    let part = excerpt(&long_answer(report));
    assert!(part.text.starts_with("I fixed the login redirect.\nThe cause was a stale cookie check.\nI changed two files.\n[...]\nIts report: {"), "{}", part.text);
    assert!(
        part.text.ends_with(r#"Its report: {"status":"partial","summary":"Login fixed, logout not yet","result":"12","remaining":["logout"],"questions":["Keep the old cookie name?"]}"#),
        "{}",
        part.text
    );
    assert!(part.report && part.tail == 0 && !part.text.contains("Step 30") && !part.text.contains("changed_files"));
    assert!(part.text.chars().count() < ANSWER_MAX_CHARS / 3, "{}", part.text.chars().count());
}

#[test]
fn one_endless_line_is_cut_at_a_character_and_stays_small() {
    let part = excerpt(&"ș".repeat(5_000));
    assert_eq!(part.text.chars().count(), EXCERPT_LINE_CHARS + 1, "{}", part.text.len());
    assert!(part.text.ends_with('…') && !part.whole);
}

#[test]
fn the_wake_says_what_was_copied_and_where_the_rest_is() {
    let agent = Agent {
        agent_id: "agent_1".into(),
        workspace_id: "ws".into(),
        conversation_id: "cwc_1".into(),
        title: "Fix login".into(),
        instructions: String::new(),
        state: crate::model::AgentState::Idle,
        run_id: None,
        worktree_path: None,
        waiting_reason: None,
        last_answer: None,
        unread: false,
        restarts: 0,
        nudged_at_ms: None,
        observed_seq: 0,
        last_activity_at_ms: None,
        revision: 1,
        created_at_ms: 0,
        updated_at_ms: 0,
        requirement_rev: 1,
        expected: None,
    };
    let wrap = |_: &str, content: &str| format!("<<{content}>>");
    let long = wake_section(&agent, None, Some(&long_answer("")), false, &wrap);
    assert!(long.contains(" Its answer has 66 lines. Copied here: its first 3 and its last 3. missions_read_agent returns all of it.\n<<I fixed the login redirect."), "{long}");
    let line = wake_section(&agent, None, Some(&"x".repeat(2_000)), false, &wrap);
    assert!(line.contains(" Its answer has 1 line. Copied here: its first 1. missions_read_agent returns all of it.\n<<x"), "{line}");
    assert!(long.ends_with("The branch is ready.>>") && !long.contains("Step 30"), "{long}");
    let short = wake_section(&agent, None, Some("Done."), false, &wrap);
    assert!(short.ends_with(" finished its turn. Its answer:\n<<Done.>>"), "{short}");
}
