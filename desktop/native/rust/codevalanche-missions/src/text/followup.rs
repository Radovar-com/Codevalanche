//! What an agent is told when it goes on, and what the coordinator is told when it does not.
//! The sentences read by an agent, never shown on a screen, live in `data/agent_text`: one per
//! file, without an end of line, built into the app.

/// A follow-up turn: the coordinator's messages, oldest first, corrections
/// first; the owner's own words say they are the owner's.
pub fn agent_followup_prompt(messages: &[(String, String)]) -> String {
    let owners = messages.iter().filter(|(kind, _)| kind == crate::model::OWNER_WORDS).count();
    let mut out = String::from(match owners {
        0 => include_str!("../data/agent_text/followup_from_coordinator.txt"),
        n if n == messages.len() => include_str!("../data/agent_text/followup_from_owner.txt"),
        _ => include_str!("../data/agent_text/followup_from_both.txt"),
    });
    for (kind, body) in messages {
        let label = match kind.as_str() {
            "correction" => "Correction",
            crate::model::OWNER_WORDS if owners < messages.len() => "From the owner",
            _ => "Message",
        };
        out.push_str(&format!("\n\n{label}:\n{body}"));
    }
    out
}

/// F10: what the coordinator reads when failed work does not go back again.
pub const CORRECTIONS_ENDED: &str = "Recorded, but not sent back: the app sends failed work back twice for one request, and this failed again. \
The owner sees it and decides (accept as it is, or send it back). Do not send it back yourself and do not start another agent for it; tell the owner what was tried and why it still fails.";

/// F08: a repeated first message carries the memory of the first start.
pub const MEMORY_REPLACED: &str = "Since you started, the owner changed the project's instructions or rules. What follows replaces the earlier ones above; \
what is only in the earlier ones no longer holds:";
pub const MEMORY_WITHDRAWN: &str = include_str!("../data/agent_text/memory_withdrawn.txt");

/// The Coordinator sends such work back anyway (F10).
pub const ONLY_THE_OWNER_SENDS_BACK: &str = "Not sent: this work failed its check after its two corrections, so the owner decides. \
Tell the owner what was tried and why it still fails. Ask them to accept the work or send it back from its task card.";

/// F04: the owner resumed the project; a turn the pause stopped begins again as a new one.
pub const PAUSE_RESUME_PROMPT: &str = "The owner had put the project on pause, which stopped your turn, and has now resumed it. This is a new turn. \
Before you continue, check what you already did (files, commands, anything sent out) so nothing is done twice. \
Then continue the task; your earlier messages are above.";
/// F04: the error of a turn the pause stopped, as the coordinator reads it.
pub const PROJECT_PAUSED: &str = include_str!("../data/agent_text/project_paused.txt");
/// F04: why words or a new agent wait (for the coordinator).
pub const HELD_BY_PAUSE: &str = "it waits: the owner put this project on pause, so no turn starts until the owner resumes it; do not ask for it again";

/// What a cut turn may have sent out: `named` are the commands without a recorded success (true:
/// it ended in an error), `more` how many older ones are left out, `unread` that a journal could
/// not be read. They are data: each is one JSON string on its own line. `None`: nothing to say.
pub fn unknown_effects(named: &[(String, bool)], more: usize, unread: bool, taken_over: bool) -> Option<String> {
    if named.is_empty() && !unread {
        return None;
    }
    let turn = if taken_over { include_str!("../data/agent_text/cut_agent_before.txt") } else { include_str!("../data/agent_text/cut_own_turn.txt") };
    let mut out = format!("CHECK THIS FIRST. {turn} cut, ");
    if named.is_empty() {
        out.push_str(include_str!("../data/agent_text/effects_unread.txt"));
    } else {
        out.push_str(include_str!("../data/agent_text/effects_named.txt"));
        for (command, failed) in named {
            let how = if *failed { "ended in an error" } else { "no result recorded" };
            out.push_str(&format!("\n- {} ({how})", serde_json::Value::from(command.as_str())));
        }
        if more > 0 {
            out.push_str(&format!("\n- and {more} earlier one(s), not listed here; look for them too"));
        }
        if unread {
            out.push_str("\nPart of the record could not be read, so there may be others.");
        }
    }
    out.push('\n');
    out.push_str(include_str!("../data/agent_text/effects_check.txt"));
    Some(out)
}
