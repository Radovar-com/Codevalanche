//! The durable reads FN-3's handoff history (`readAcceptedHistory`) and the
//! Claude fork lineage (`createDurableLineageReader`) share, as one seam the
//! shell answers from its live owners: FN-4's exact conversation and message
//! reads and the run journal. Rows and events are the incumbent's JSON.
use super::handoff_facts::{HandoffFacts, RunVersion};
use crate::AgentResult;
use serde_json::Value;
use std::path::PathBuf;

/// One conversation's durable sources, already scoped to the run's workspace
/// and conversation (`{ workspaceId, conversationId }`).
pub trait HandoffSources {
    /// `getExactWorkspaceConversation(scope)`: authorization-aware, never a
    /// deleted or default row; `None` when the conversation is not readable.
    fn conversation(&self) -> AgentResult<Option<Value>>;
    /// `listWorkspaceConversationMessages(scope)`: the rows, in their order.
    fn messages(&self) -> AgentResult<Vec<Value>>;
    /// `readCodevalancheAgentDurableEventLogSnapshot(root, runId)` filtered to
    /// `verified && state === "clean"`: the run's events, or `None` when the
    /// run has no clean verified log. `Err` only when no run log exists at all
    /// (`resolveCodevalancheDesktopAgentEventLogRoot` answered nothing).
    fn run_events(&self, run_id: &str) -> AgentResult<Option<Vec<Value>>> {
        Ok(match self.run_log(run_id)? {
            RunLog::Clean(events) => Some(events),
            RunLog::Unverified { .. } | RunLog::Missing => None,
        })
    }
    /// The same snapshot with its verification outcome kept: the accepted
    /// material reader reports an unverified journal that has events.
    fn run_log(&self, run_id: &str) -> AgentResult<RunLog>;
    /// The run journal's root (`resolveCodevalancheDesktopAgentEventLogRoot`),
    /// `None` when the runtime has no journal.
    fn journal_root(&self) -> Option<PathBuf>;
    /// What earlier reads found in ended runs, kept by the journal's owner;
    /// `None` reads every run each time.
    fn handoff_facts(&self) -> Option<&HandoffFacts> {
        None
    }
    /// The name of the run's events, or `None` when `run_log` would not
    /// answer `Clean` or cannot tell.
    fn run_version(&self, _run_id: &str) -> Option<RunVersion> {
        None
    }
}

/// One run journal's snapshot (`readCodevalancheAgentDurableEventLogSnapshot`).
#[derive(Clone, Debug)]
pub enum RunLog {
    /// `verification.verified && verification.state === "clean"`.
    Clean(Vec<Value>),
    /// Not clean; `has_events` is `snapshot.events.length > 0`.
    Unverified { has_events: bool },
    /// No journal for this run.
    Missing,
}
