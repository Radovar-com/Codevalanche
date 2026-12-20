//! 1.1.82, point 1: the board line of a wake.

use crate::board::*;
use crate::text::turn_line;

fn agent(title: &str, group: &'static str, quiet_ms: Option<i64>) -> BoardAgent {
    BoardAgent { title: title.into(), group, quiet_ms }
}

#[test]
fn the_board_is_one_line_of_numbers_with_the_quietest_agent_first() {
    let agents = [
        agent("Docs", "working", Some(2 * 60_000)),
        agent("Fix login", "working", Some(14 * 60_000)),
        agent("Queued one", "working", None),
        agent("Asks", "needs_owner", None),
        agent("Old", "closed", None),
    ];
    let board = board(Some(1_204_000), &agents).unwrap();
    assert_eq!(
        board,
        "Board, from the app: project 1,204,000 new tokens so far; agents: 3 working, 1 waiting for the owner, 1 closed. \
Working: \"Fix login\" last moved 14 min ago; \"Docs\" last moved 2 min ago."
    );
    assert!(!board.contains('\n'));
}

#[test]
fn a_project_with_nothing_to_show_has_no_board() {
    assert_eq!(board(None, &[]), None);
    assert_eq!(board(Some(0), &[]), None);
    assert_eq!(board(Some(950), &[]).as_deref(), Some("Board, from the app: project 950 new tokens so far."));
}

#[test]
fn many_working_agents_are_named_up_to_the_limit_and_the_rest_counted() {
    let agents: Vec<BoardAgent> = (0..9).map(|i| agent(&format!("Agent {i}"), "working", Some(i * 60_000))).collect();
    let board = board(None, &agents).unwrap();
    assert!(board.len() <= BOARD_MAX_BYTES, "{}", board.len());
    assert!(board.contains("\"Agent 8\" last moved 8 min ago") && board.ends_with("; and 3 more."), "{board}");
}

#[test]
fn a_turn_line_says_how_long_the_turn_worked_when_the_app_knows() {
    assert_eq!(turn_line(Some(3), "run_1", "2026-12-08T07:00:00Z", Some(42_000)), "(turn 3, runId run_1, ended 2026-12-08T07:00:00Z, worked 42 s)");
    assert_eq!(turn_line(None, "run_1", "2026-12-08T07:00:00Z", Some(14 * 60_000)), "(runId run_1, ended 2026-12-08T07:00:00Z, worked 14 min)");
    assert_eq!(turn_line(Some(3), "run_1", "2026-12-08T07:00:00Z", None), "(turn 3, runId run_1, ended 2026-12-08T07:00:00Z)");
}
