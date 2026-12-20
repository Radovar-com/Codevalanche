//! The board of a wake: what the app measured, said as numbers on one line.
//! It never says what to do about them; the coordinator decides.

use crate::text::row_title;

/// One agent on a wake's board.
#[derive(Debug, Clone, PartialEq)]
pub struct BoardAgent {
    pub title: String,
    /// `views::owner_status`'s group.
    pub group: &'static str,
    /// For an agent whose turn runs: how long ago the app last saw it move.
    pub quiet_ms: Option<i64>,
}

/// The most bytes of the board line.
pub const BOARD_MAX_BYTES: usize = 700;
/// The most working agents the board names; the rest are counted.
pub const BOARD_AGENTS_NAMED: usize = 6;

/// A count with thin separators, as people read it: 1,204,000.
fn grouped(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// The board of a wake: what the app measured, on one line after the owner's
/// clock, so the coordinator sees it without a call (the project's new tokens,
/// how many agents are in each group, and for each one working how long ago it
/// last moved). It states numbers and never says what to do about them.
/// `None` for a project with no agent and no usage yet.
pub fn board(new_tokens: Option<u64>, agents: &[BoardAgent]) -> Option<String> {
    let count = |group: &str| agents.iter().filter(|a| a.group == group).count();
    let mut parts: Vec<String> = Vec::new();
    if let Some(tokens) = new_tokens.filter(|t| *t > 0) {
        parts.push(format!("project {} new tokens so far", grouped(tokens)));
    }
    let groups: Vec<String> = [
        ("working", "working"),
        ("needs_owner", "waiting for the owner"),
        ("to_check", "to check"),
        ("can_close", "ended and not closed"),
        ("closed", "closed"),
    ]
    .iter()
    .filter_map(|(group, words)| match count(group) {
        0 => None,
        n => Some(format!("{n} {words}")),
    })
    .collect();
    if !groups.is_empty() {
        parts.push(format!("agents: {}", groups.join(", ")));
    }
    if parts.is_empty() {
        return None;
    }
    let mut out = format!("Board, from the app: {}.", parts.join("; "));
    // The quietest first: the one that may be standing still.
    let mut moving: Vec<&BoardAgent> = agents.iter().filter(|a| a.group == "working" && a.quiet_ms.is_some()).collect();
    moving.sort_by_key(|a| std::cmp::Reverse(a.quiet_ms));
    let mut named = 0;
    for agent in moving.iter().take(BOARD_AGENTS_NAMED) {
        let title: String = row_title(&agent.title).chars().take(60).collect();
        let next = format!("{} \"{title}\" last moved {} ago", if named == 0 { " Working:" } else { ";" }, span(agent.quiet_ms.unwrap_or(0)));
        if out.len() + next.len() + 24 > BOARD_MAX_BYTES {
            break;
        }
        out.push_str(&next);
        named += 1;
    }
    if named > 0 {
        let more = moving.len() - named;
        out.push_str(&if more > 0 { format!("; and {more} more.") } else { ".".to_owned() });
    }
    Some(out)
}

/// A length of time as the board says it: seconds under a minute, then whole minutes.
pub fn span(ms: i64) -> String {
    let seconds = (ms.max(0) + 500) / 1_000;
    if seconds < 60 {
        format!("{seconds} s")
    } else {
        format!("{} min", (seconds + 30) / 60)
    }
}

/// ", worked 42 s" for a turn-end line; nothing when the app lacks its start or its end.
pub fn worked(ms: Option<i64>) -> String {
    ms.filter(|ms| *ms >= 0).map_or(String::new(), |ms| format!(", worked {}", span(ms)))
}
