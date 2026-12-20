//! Agent → agent messages inside a project (SPEC-SINCRONIZARE: "agent ↔ agent
//! messages are lines in the coordinator's chat"; risk 3). Before this, only
//! the recipient saw them.
//!
//! The app calls `peer_line` after it delivered a message between two
//! conversations. When both are agents of the project, the coordinator's chat
//! gets a row (a message code plus the words, which stay the agent's own) and
//! the coordinator a quiet note for its next wake: it never wakes for this.
//! The recipient's next turn was started by the message, not by the owner, so
//! it is not reported as "the owner wrote here".

use crate::engine::{hex, Missions};
use crate::error::MissionsResult;
use crate::model::Lifecycle;
use crate::text;

/// Inbox kind of the quiet note: `peer:<sender agent id>`.
pub const KIND_PREFIX: &str = "peer:";
/// The row's first line: `[codevalanche:missions.toAgent] <recipient title>`.
pub const MARKER: &str = "[codevalanche:missions.toAgent]";
/// The words in the coordinator's chat, at most (the recipient has them all).
const ROW_MAX: usize = 2000;
/// The words in the coordinator's note, at most.
const NOTE_MAX: usize = 600;

impl Missions {
    /// Returns whether the coordinator's chat got a row.
    pub fn peer_line(&self, workspace_id: &str, from_conversation_id: &str, to_conversation_id: &str, body: &str) -> MissionsResult<bool> {
        let Some(project) = self.store.project(workspace_id)? else { return Ok(false) };
        let Some(to) = self.store.agent_by_conversation(workspace_id, to_conversation_id)? else { return Ok(false) };
        self.watch
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .entry(workspace_id.to_owned())
            .or_default()
            .peer_woken
            .insert(to.conversation_id.clone());
        let Some(from) = self.store.agent_by_conversation(workspace_id, from_conversation_id)? else { return Ok(false) };
        let body = body.trim();
        if project.lifecycle != Lifecycle::Active || project.coordinator_run_id.is_none() || body.is_empty() {
            return Ok(false);
        }
        let now = self.ports.now_ms();
        let post_id = format!("toAgent:{}:{}:{now}:{}", from.agent_id, to.agent_id, hex(body, 8));
        let message_id = format!("agent-coordination:missions:{}", hex(&format!("{workspace_id}\0{post_id}"), 32));
        let row = format!("{MARKER} {}\n\n{}", text::row_title(&to.title), text::bound(body, ROW_MAX));
        self.ports.post(&project, &message_id, &text::row_body(&from, "", &row))?;
        self.store.record_post_with_wake(&post_id, workspace_id, &from.agent_id, None, "toAgent", &message_id, None)?;
        self.store.push_event(
            workspace_id,
            &format!("{KIND_PREFIX}{}", from.agent_id),
            &format!("The agent \"{}\" wrote to the agent \"{}\": {}", from.title, to.title, text::bound(body, NOTE_MAX)),
            crate::model::EventKind::PeerNote,
        )?;
        Ok(true)
    }

    /// The recipient's turn after a message from another agent: true once.
    pub(crate) fn peer_woke(&self, workspace_id: &str, conversation_id: &str) -> bool {
        self.watch
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get_mut(workspace_id)
            .is_some_and(|state| state.peer_woken.remove(conversation_id))
    }
}
