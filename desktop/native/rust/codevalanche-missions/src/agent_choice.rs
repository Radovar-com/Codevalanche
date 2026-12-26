//! 23 Dec 2026 (F02-05): which agent a name means. A name that fits several is
//! never guessed and never goes to all of them: the answer lists them, so the
//! Coordinator can show the owner which ones there are.
use crate::model::Agent;
use crate::{text, MissionsError};

pub(crate) const AMBIGUOUS: &str = "missions_agent_ambiguous";
/// Its reason when the agents have exactly the title that was given.
pub(crate) const SAME_TITLE: &str = "same_title";
/// The options one answer lists; the rest are counted.
const LISTED: usize = 10;

/// A title as it is compared: case and spaces aside.
pub(crate) fn normal_title(title: &str) -> String {
    title.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// The agent with this id, conversation id or title (case and spaces aside).
pub(crate) fn pick<'a>(project: impl Fn() -> Option<String>, agents: &'a [Agent], reference: &str) -> Result<&'a Agent, MissionsError> {
    if let Some(agent) = agents.iter().find(|a| a.agent_id == reference || a.conversation_id == reference) {
        return Ok(agent);
    }
    let wanted = normal_title(reference);
    let there = |a: &&Agent| a.waiting_reason.as_deref() != Some(crate::model::DELETED_BY_OWNER);
    let mut same: Vec<&Agent> = agents.iter().filter(|a| normal_title(&a.title) == wanted).collect();
    // One the owner deleted is meant only when no other has the title.
    if same.iter().any(there) {
        same.retain(there);
    }
    if let [one] = same.as_slice() {
        return Ok(one);
    }
    let name = text::row_title(reference);
    if !same.is_empty() {
        return Err(MissionsError::conflict(AMBIGUOUS, format!("\"{name}\" is the title of {} agents, so nothing was done: {}", same.len(), options(project().as_deref(), same))).because(SAME_TITLE));
    }
    let near: Vec<&Agent> = agents.iter().filter(there).filter(|a| comes_close(&wanted, &a.title)).collect();
    match near.len() {
        0 => Err(MissionsError::not_found(
            "missions_agent_not_found",
            "There is no agent with that id in this project. Call missions_list_agents for the ids.",
        )),
        1 => Err(MissionsError::not_found("missions_agent_not_found", format!(
            "There is no agent with that id or exact title in this project. The closest is {}", options(project().as_deref(), near)))),
        many => Err(MissionsError::conflict(AMBIGUOUS, format!("No agent is titled exactly \"{name}\" and {many} come close, so nothing was done: {}", options(project().as_deref(), near)))),
    }
}

/// Every word of the name starts a word of the title.
fn comes_close(wanted: &str, title: &str) -> bool {
    let words = |text: &str| text.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_owned).collect::<Vec<_>>();
    let (wanted, title) = (words(wanted), words(&normal_title(title)));
    !wanted.is_empty() && wanted.iter().all(|w| title.iter().any(|t| t.starts_with(w.as_str())))
}

fn options(project: Option<&str>, mut agents: Vec<&Agent>) -> String {
    let active = |a: &Agent| a.last_activity_at_ms.unwrap_or(a.updated_at_ms);
    agents.sort_by_key(|a| std::cmp::Reverse(active(a)));
    let of = project.map(|name| format!("project {name}, ")).unwrap_or_default();
    let mut listed: Vec<String> = agents.iter().take(LISTED).map(|a| format!(
        "\"{}\" (id {}, {of}{}, last active {})", text::row_title(&a.title), a.agent_id, a.state.as_str(), crate::views::iso(active(a)))).collect();
    if agents.len() > LISTED {
        listed.push(format!("and {} more in missions_list_agents", agents.len() - LISTED));
    }
    format!("{}. Name the one meant by its id. When the owner's words do not say which, show them these options and ask; never pick one or send to all.", listed.join("; "))
}
