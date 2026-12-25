//! The owner's own actions on an agent outside the coordinator's chat
//! (SPEC-SINCRONIZARE "your actions elsewhere become lines"; risk "sidebar
//! actions reported to the coordinator"): closed, reopened, renamed, deleted,
//! or the owner wrote in the agent's conversation directly.
//!
//! Each one is a row in the coordinator's chat (a message code the Studio
//! translates) and a quiet note for the coordinator: it never wakes it by
//! itself, it rides along with the next wake, so the owner's clicks cost no
//! extra turn and the coordinator still never works from a stale picture.

use crate::engine::{hex, Missions};
use crate::error::{MissionsError, MissionsResult};
use crate::model::{Agent, InboxItem, Lifecycle};
use crate::text;

/// Inbox kind of a quiet note: `owner:<agent id>`.
pub const KIND_PREFIX: &str = "owner:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerAction {
    Closed,
    Reopened,
    Renamed,
    Deleted,
    Wrote,
}

impl OwnerAction {
    pub fn parse(word: &str) -> Option<Self> {
        Some(match word {
            "closed" => OwnerAction::Closed,
            "reopened" => OwnerAction::Reopened,
            "renamed" => OwnerAction::Renamed,
            "deleted" => OwnerAction::Deleted,
            "wrote" => OwnerAction::Wrote,
            _ => return None,
        })
    }
    /// `studio.coordinator.missions.<key>`.
    pub fn key(self) -> &'static str {
        match self {
            OwnerAction::Closed => "ownerClosed",
            OwnerAction::Reopened => "ownerReopened",
            OwnerAction::Renamed => "ownerRenamed",
            OwnerAction::Deleted => "ownerDeleted",
            OwnerAction::Wrote => "ownerWrote",
        }
    }
    pub(crate) fn for_model_pub(self, title: &str, detail: Option<&str>) -> String {
        self.for_model(title, detail)
    }
    fn for_model(self, title: &str, detail: Option<&str>) -> String {
        let what = match self {
            OwnerAction::Closed => "closed it from the sidebar (its work is over for them; a new message reopens it)".to_owned(),
            OwnerAction::Reopened => "reopened it from the sidebar".to_owned(),
            OwnerAction::Renamed => format!("renamed it to \"{}\"", detail.unwrap_or_default()),
            OwnerAction::Deleted => "deleted its conversation".to_owned(),
            OwnerAction::Wrote => match detail {
                Some(words) => format!("wrote in its conversation directly. {words}\nRead the whole message and the agent's answer with missions_read_agent before you decide about it"),
                None => "wrote in its conversation directly; read it with missions_read_agent before you decide about it".to_owned(),
            },
        };
        format!("The owner acted on the agent \"{title}\": they {what}.")
    }
}

/// A quiet note: it waits for a wake that has something else to say.
pub(crate) fn is_quiet(item: &InboxItem) -> bool {
    item.kind.starts_with(KIND_PREFIX) || item.kind.starts_with(crate::peer_lines::KIND_PREFIX) || item.kind.starts_with(crate::merge::KIND_PREFIX)
        // Two agents wrote the same file: it rides on the ending agent's own report.
        || item.kind.starts_with(crate::shared_files::KIND_PREFIX)
}

/// n10 E1 (K8.1): the agent a note is about (its kind is `<prefix><agent>`).
/// A note can now head a wake (a `decide` goes first), so the wake's heading
/// names that agent instead of dropping the note as an orphan.
pub(crate) fn note_agent(item: &InboxItem) -> Option<&str> {
    [
        KIND_PREFIX,
        crate::peer_lines::KIND_PREFIX,
        crate::merge::KIND_PREFIX,
        crate::shared_files::KIND_PREFIX,
        crate::injection::KIND_PREFIX,
        // n10-G2b: out of zone, write conflict, changed by someone else.
        crate::zone_turns::KIND_PREFIX,
        // n10 D1: a check the app cannot run again, an agent left unverified.
        crate::verify::CHECK_KIND_PREFIX,
        // n10 G4: the base against its remote; red pull request checks.
        crate::remote::REMOTE_KIND_PREFIX,
        crate::remote::PR_DECIDE_KIND_PREFIX,
    ]
        .iter()
        .find_map(|prefix| item.kind.strip_prefix(prefix))
}

impl Missions {
    /// A fresh native turn in a completed helper conversation. The
    /// actual admitted run identity distinguishes a new message from the old
    /// run's late approval/resume. The native runtime keeps ownership of its
    /// progress, failure and retries; Missions only clears the closed card.
    /// n10 A1: the turn is recorded with `origin = unknown` (K1.3: no mark,
    /// no owner); a host that knows the origin calls `on_agent_turn_started`.
    pub fn on_direct_agent_turn(&self, workspace_id: &str, conversation_id: &str, run_id: &str) -> MissionsResult<()> {
        self.direct_turn(workspace_id, conversation_id, run_id, crate::turns::TurnOrigin::Unknown)
    }

    pub(crate) fn direct_turn(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        run_id: &str,
        origin: crate::turns::TurnOrigin,
    ) -> MissionsResult<()> {
        let _guard = self.serial(workspace_id);
        let Some(agent) = self.store.agent_by_conversation(workspace_id, conversation_id)? else { return Ok(()) };
        if origin != crate::turns::TurnOrigin::Owner && agent.run_id.as_deref() != Some(run_id) && self.holds_automatic_turn(workspace_id, conversation_id) {
            return self.refuse_automatic_turn(workspace_id, conversation_id, run_id, origin);
        }
        // F04: one held by the owner's pause works for them now, and a resume leaves it to them.
        let held = agent.paused_with_project() && agent.run_id.as_deref() != Some(run_id);
        let agent = if held {
            self.close_held_turn(&self.project_of(workspace_id)?, &agent)?;
            self.store.agent(&agent.agent_id)?.unwrap_or(agent)
        } else {
            agent
        };
        // F04: the owner writes to an agent that was stopped: it works for them now, so Stop, the
        // pause and a takeover reach this turn. The stopped one is closed first.
        let taken_up = origin == crate::turns::TurnOrigin::Owner && agent.state == crate::model::AgentState::Cancelled
            && agent.waiting_reason.as_deref() != Some(crate::model::DELETED_BY_OWNER);
        if taken_up && agent.stopping() && !self.settle_stopping(&self.project_of(workspace_id)?, &agent)? {
            return self.record_turn_start(workspace_id, conversation_id, run_id, origin, None).map(|_| ());
        }
        let agent = if taken_up { self.store.agent(&agent.agent_id)?.unwrap_or(agent) } else { agent };
        self.record_turn_start(workspace_id, conversation_id, run_id, origin, None)?;
        // Sol 24 Nov 2026: an agent whose run failed (an app update cut it)
        // and that the owner continued in its own window works again; its
        // card leaves Error for the new run, whose end it then shows. One
        // the owner deleted stays as it ended (n10 F1.7).
        let failed_and_continued = agent.state == crate::model::AgentState::Failed
            && agent.waiting_reason.as_deref() != Some(crate::model::DELETED_BY_OWNER);
        if agent.run_id.as_deref() == Some(run_id)
            || !(matches!(agent.state, crate::model::AgentState::Idle | crate::model::AgentState::Done) || failed_and_continued || taken_up || agent.paused_with_project())
        {
            return Ok(());
        }
        let run_id = run_id.to_owned();
        let now = self.ports.now_ms();
        self.store.update_agent(&agent.agent_id, Some(agent.revision), move |a| {
            a.state = crate::model::AgentState::Idle;
            a.run_id = Some(run_id);
            a.waiting_reason = None;
            a.last_activity_at_ms = Some(now);
            a.unread = false;
            Ok(())
        })?;
        self.ports.changed(&self.project_of(workspace_id)?);
        Ok(())
    }

    /// F04: a turn nobody asked for now that began while the owner's pause or Stop stands
    /// (the queue already keeps it back): it is written down and stopped, and the agent stays as it was.
    fn refuse_automatic_turn(&self, workspace_id: &str, conversation_id: &str, run_id: &str, origin: crate::turns::TurnOrigin) -> MissionsResult<()> {
        self.record_turn_start(workspace_id, conversation_id, run_id, origin, None)?;
        self.ports.cancel(run_id);
        if !self.run_may_be_active(run_id) {
            self.record_stopped_run(run_id)?;
        }
        Ok(())
    }

    /// A turn the agent's own CLI started by itself (Claude Code wakes a
    /// parked child when its background wait ends; Maintainer, 14 Nov 2026). It is
    /// the agent's work: the agent counts as working on that run, so the poll
    /// follows it to its end (answer, card, the coordinator's notice), and the
    /// watch never reads it as the owner writing there. Nothing is stopped or
    /// interrupted. Returns whether the agent took the run.
    pub fn on_agent_self_turn(&self, workspace_id: &str, conversation_id: &str, run_id: &str) -> MissionsResult<bool> {
        let _guard = self.serial(workspace_id);
        let Some(agent) = self.store.agent_by_conversation(workspace_id, conversation_id)? else { return Ok(false) };
        if agent.run_id.as_deref() != Some(run_id) && self.holds_automatic_turn(workspace_id, conversation_id) {
            self.refuse_automatic_turn(workspace_id, conversation_id, run_id, crate::turns::TurnOrigin::Harness)?;
            return Ok(false);
        }
        // n10 A1 (K1): every turn of the agent's conversation is in the ledger.
        self.record_turn_start(workspace_id, conversation_id, run_id, crate::turns::TurnOrigin::Harness, None)?;
        if agent.run_id.as_deref() == Some(run_id) || !matches!(agent.state, crate::model::AgentState::Idle | crate::model::AgentState::Done) {
            return Ok(false);
        }
        // n10 A3 (K8.6): kept in the store, so a restart before the turn
        // settles still reads it as the agent's own, never the owner's.
        self.store.set_watch_flag(workspace_id, &format!("self-woken:{conversation_id}"))?;
        let (run_id, now) = (run_id.to_owned(), self.ports.now_ms());
        self.store.update_agent(&agent.agent_id, Some(agent.revision), move |a| {
            a.state = crate::model::AgentState::Working;
            a.run_id = Some(run_id);
            a.waiting_reason = None;
            a.last_activity_at_ms = Some(now);
            Ok(())
        })?;
        self.ports.changed(&self.project_of(workspace_id)?);
        Ok(true)
    }

    /// "Reia singură" (Maintainer, 16 Nov 2026): whether the app may start, by
    /// itself, one turn in this conversation after a restart stopped the
    /// background commands its agent had left running. The turn is then the
    /// agent's own (`TurnOrigin::Harness`, [`Missions::on_agent_self_turn`]).
    /// Never for an agent the owner or the Coordinator stopped, the owner
    /// closed (and did not reopen) or deleted, one that failed, one the
    /// engine is already driving (queued, starting, working, waiting: its own
    /// restart rules apply), or one the owner accepted. The Coordinator's own
    /// conversation: while its project is active. A conversation that is no
    /// project's: yes (the runtime's own rules decide).
    pub fn may_resume_after_restart(&self, workspace_id: &str, conversation_id: &str) -> MissionsResult<bool> {
        let _guard = self.serial(workspace_id);
        // A restored copy can predate the whole team. The runtime can reach
        // this check before the independent journal is ready to identify it.
        if conversation_id.starts_with("cwc_idem_") && self.store.restore_pending()? {
            return Ok(false);
        }
        // F04: the owner's pause outlives a restart of the app.
        if self.store.pause_of(workspace_id)?.is_some() {
            return Ok(false);
        }
        let Some(agent) = self.store.agent_by_conversation(workspace_id, conversation_id)? else {
            return Ok(match self.store.project(workspace_id)? {
                Some(project) if project.coordinator_conversation_id == conversation_id => {
                    project.lifecycle == crate::model::Lifecycle::Active
                }
                _ => true,
            });
        };
        if agent.state != crate::model::AgentState::Idle || self.taken_over(workspace_id, &agent)? {
            return Ok(false);
        }
        if agent.waiting_reason.as_deref().is_some_and(|r| {
            [crate::model::DELETED_BY_OWNER, crate::model::CLOSED_BY_COORDINATOR, crate::model::ACCEPTED_BY_OWNER, crate::model::STOPPED_IN_TURN, crate::restore::HELD].contains(&r)
        }) {
            return Ok(false);
        }
        // Closed from the sidebar (and not reopened since): over for the owner.
        let closed = self
            .store
            .posts(workspace_id)?
            .into_iter()
            .filter(|(_, id, _, kind, _, _)| *id == agent.agent_id && matches!(kind.as_str(), "ownerClosed" | "ownerReopened"))
            .max_by(|a, b| a.5.cmp(&b.5).then_with(|| a.0.cmp(&b.0)))
            .is_some_and(|(_, _, _, kind, _, _)| kind == "ownerClosed");
        Ok(!closed)
    }

    /// "Reia singură" for a turn the app's closing cut in the middle (the
    /// runtime's interrupted run `run_id`, newest of its conversation):
    /// whether the app may start the one resume turn. Never for a run the
    /// engine itself started or restarted (its own restart rules, K9.3, decide
    /// it), a run that took the engine's events (a Coordinator wake, or a
    /// turn the waiting updates were steered into: the engine sends those
    /// again), or a routine's run. Otherwise the rules of
    /// [`Missions::may_resume_after_restart`] apply.
    pub fn may_resume_interrupted_after_restart(&self, workspace_id: &str, conversation_id: &str, run_id: &str) -> MissionsResult<bool> {
        {
            let _guard = self.serial(workspace_id);
            if self.store.turn_of_run(run_id)?.is_some_and(|turn| turn.origin.engine_owned())
                || self.store.delivered_by(run_id)?.iter().any(|i| !crate::unverified::is_recall(i))
                || self.store.is_routine_run(workspace_id, run_id)?
            {
                return Ok(false);
            }
        }
        self.may_resume_after_restart(workspace_id, conversation_id)
    }

    /// The settled turn in this conversation was the CLI's own: true once.
    pub(crate) fn self_woke(&self, workspace_id: &str, conversation_id: &str) -> bool {
        self.store.take_watch_flag(workspace_id, &format!("self-woken:{conversation_id}")).unwrap_or(false)
    }

    /// `{action:"task", taskAction:"owner_<closed|reopened|renamed|deleted>"}`
    /// from the project's left bar. Renamed carries the new title in `note`
    /// and renames the agent too, so the coordinator names it as the owner does.
    pub(crate) fn owner_task_action(&self, workspace_id: &str, agent: &Agent, action: &str, note: Option<&str>) -> MissionsResult<Agent> {
        // A merge conflict: the owner resolves it ("Alege tu") or lets the coordinator ("Lasă-l pe coordonator").
        if let Some(choice) = action.strip_prefix("merge_").filter(|c| matches!(*c, "mine" | "coordinator")) {
            return self.merge_choice(workspace_id, agent, choice);
        }
        // The merge cards (n10-S1, U1a.2): Merge, Don't merge, with or without the held files, try again, give up, merge again.
        if let "merge_this" | "merge_other" = action {
            return self.keep_one_variant(workspace_id, agent, action == "merge_this", note);
        }
        if crate::merge::OWNER_ACTIONS.contains(&action) {
            if self.project_of(workspace_id)?.settings.agent_merges.get(&agent.agent_id).is_some_and(|m| m["team"].is_array())
                && !matches!(action, "merge_with" | "merge_without") {
                return self.team_choice(workspace_id, agent, action, note);
            }
            return self.merge_owner(workspace_id, agent, action, note);
        }
        // "Undo merge" on the merged line (1.1.69.2).
        if action == "merge_undo" {
            return self.merge_undo(workspace_id, agent);
        }
        let what = action.strip_prefix("owner_").and_then(OwnerAction::parse).filter(|w| *w != OwnerAction::Wrote);
        let Some(what) = what else {
            return Err(MissionsError::invalid("projects_task_action_invalid", "Unknown task action."));
        };
        let agent = match what {
            OwnerAction::Closed => {
                let project = self.project_of(workspace_id)?;
                let agent = if self.ports.conversation_admitted(&project, &agent.conversation_id) == Some(false) {
                    self.release_unchanged_checkout(&project, agent.clone())?
                } else { agent.clone() };
                // Closing it answers "accept it or send it back": its card must not stay.
                if crate::views::owner_status(&project, &agent).1 == Some("accept_or_send_back") {
                    let closed = self.accepted(workspace_id, &agent, Some(agent.revision), |a| {
                        a.state = crate::model::AgentState::Done;
                        (a.unread, a.waiting_reason) = (false, Some(crate::model::ACCEPTED_BY_OWNER.into()));
                        Ok(())
                    })?;
                    self.ports.changed(&project);
                    closed
                } else { agent }
            }
            OwnerAction::Renamed => self.rename_agent(workspace_id, &agent.agent_id, note.unwrap_or_default())?,
            OwnerAction::Reopened => {
                let reopened = self.store.update_agent(&agent.agent_id, Some(agent.revision), |a| {
                    if a.state == crate::model::AgentState::Done && matches!(a.waiting_reason.as_deref(),
                        Some(crate::model::CLOSED_BY_COORDINATOR | crate::model::ACCEPTED_BY_OWNER)) {
                        a.state = crate::model::AgentState::Idle;
                        a.waiting_reason = None;
                    }
                    Ok(())
                })?;
                if reopened != *agent {
                    self.ports.changed(&self.project_of(workspace_id)?);
                }
                reopened
            }
            _ => agent.clone(),
        };
        self.owner_did(workspace_id, &agent.agent_id, what, note)?;
        Ok(self.store.agent(&agent.agent_id)?.unwrap_or(agent))
    }

    /// The owner deleted an agent's conversation, from anywhere (Maintainer, 13 Nov
    /// 2026): its record ends `cancelled` ("deleted by the owner") so the
    /// coordinator never waits on it as working, and the coordinator gets the
    /// owner-action note. An agent already ended keeps its state (n10 F1.7:
    /// marked deleted, so no message restarts it). The runs were
    /// stopped by the delete itself. Not a project agent: nothing to do.
    pub fn on_conversation_deleted(&self, workspace_id: &str, conversation_id: &str) -> MissionsResult<()> {
        let _guard = self.serial(workspace_id);
        let Some(agent) = self.store.agent_by_conversation(workspace_id, conversation_id)? else { return Ok(()) };
        use crate::model::AgentState;
        let ended = matches!(agent.state, AgentState::Done | AgentState::Failed | AgentState::Cancelled);
        // n10 F1.7: an agent that had ended keeps how it ended, and is marked
        // deleted too, so a message never restarts it into a conversation
        // that no longer exists.
        let agent = if ended {
            self.store.update_agent(&agent.agent_id, None, |a| {
                a.waiting_reason = Some(crate::model::DELETED_BY_OWNER.into());
                Ok(())
            })?
        } else {
            self.stop_locked(&agent, |_| {}, Some(crate::model::DELETED_BY_OWNER))?
        };
        if !ended {
            self.ports.changed(&self.project_of(workspace_id)?);
        }
        self.owner_did(workspace_id, &agent.agent_id, OwnerAction::Deleted, None)
    }

    /// Tells the coordinator what the owner did. Nothing to tell while there
    /// is no active coordinator; an unknown agent is an error. n10 E1 (K8.1):
    /// the owner writing to an agent is `decide` and carries their words
    /// ([`Missions::owner_wrote`]); the other actions are `quiet`.
    pub fn owner_did(&self, workspace_id: &str, reference: &str, action: OwnerAction, detail: Option<&str>) -> MissionsResult<()> {
        if action == OwnerAction::Wrote {
            return self.owner_wrote(workspace_id, reference, detail, None);
        }
        self.owner_note(workspace_id, reference, action, detail.map(|d| text::bound(d, 200)), crate::model::EventKind::OwnerAction, None)
    }

    /// n10 E1 (K8.3): the owner wrote to an agent. The event carries the
    /// first `OWNER_PREVIEW_CHARS` characters of their words, the message's
    /// id (the run of the owner's turn) and whether it was cut; the whole
    /// message stays in the agent's conversation, read with
    /// `missions_read_agent`. `words` is `None` when the host cannot give
    /// them (the coordinator is told to read the conversation). With an id it
    /// is told once, whoever says it first and however often it is tried.
    pub fn owner_wrote(&self, workspace_id: &str, reference: &str, words: Option<&str>, message_id: Option<&str>) -> MissionsResult<()> {
        let detail = words.map(|w| wrote_detail(w, message_id));
        self.owner_note(workspace_id, reference, OwnerAction::Wrote, detail, crate::model::EventKind::OwnerWrote, message_id)
    }

    /// n10 E1 (K8.1, K8.3): the owner's message to an agent was admitted on
    /// their authenticated route (a turn of `origin = owner`, run `run_id`):
    /// the coordinator is told now, with their words, not when the turn
    /// ends. Once per run; the turn's end then says nothing more (K1.5).
    /// A conversation that is no agent's: nothing to tell.
    pub fn on_owner_message(&self, workspace_id: &str, conversation_id: &str, run_id: &str, words: &str) -> MissionsResult<()> {
        let Some(agent) = self.store.agent_by_conversation(workspace_id, conversation_id)? else { return Ok(()) };
        self.owner_wrote(workspace_id, &agent.agent_id, Some(words), Some(run_id))
    }

    /// The owner's action as a row in the coordinator's chat (a message code
    /// the Studio translates), once per `occurrence`.
    pub(crate) fn post_owner_row(&self, project: &crate::model::Project, agent: &Agent, action: OwnerAction, occurrence: &str) -> MissionsResult<()> {
        let (post_id, message_id) = self.show_owner_row(project, agent, action, occurrence)?;
        self.store.record_post_with_wake(&post_id, &project.workspace_id, &agent.agent_id, None, action.key(), &message_id, None)?;
        Ok(())
    }

    /// The row itself, not recorded yet: its record's id and its message's.
    fn show_owner_row(&self, project: &crate::model::Project, agent: &Agent, action: OwnerAction, occurrence: &str) -> MissionsResult<(String, String)> {
        let workspace_id = &project.workspace_id;
        let post_id = format!("{}:{}:{occurrence}", action.key(), agent.agent_id);
        let message_id = format!("agent-coordination:missions:{}", hex(&format!("{workspace_id}\0{post_id}"), 32));
        let marker = format!("[codevalanche:missions.{}]", action.key());
        self.ports.post(project, &message_id, &text::row_body(agent, "", &marker))?;
        Ok((post_id, message_id))
    }

    /// `run`: the turn of the owner's message, which is told once (K1.5): its
    /// mark, the row's record and the note are one transaction.
    fn owner_note(&self, workspace_id: &str, reference: &str, action: OwnerAction, detail: Option<String>, event: crate::model::EventKind, run: Option<&str>) -> MissionsResult<()> {
        let mark = run.map(|run| (format!("{OWNER_MESSAGE_POST}:{run}"), run.to_owned()));
        if let Some((mark, _)) = &mark {
            if self.store.has_post(mark)? {
                return Ok(());
            }
        }
        let project = self.project_of(workspace_id)?;
        let agent = self.resolve(workspace_id, reference)?;
        if project.lifecycle != Lifecycle::Active || project.coordinator_run_id.is_none() {
            if let Some((mark, run)) = mark {
                self.store.record_post(&mark, workspace_id, &agent.agent_id, Some(&run), OWNER_MESSAGE_POST, &run)?;
            }
            return Ok(());
        }
        let occurrence = run.map_or_else(|| self.ports.now_ms().to_string(), str::to_owned);
        let (post_id, message_id) = self.show_owner_row(&project, &agent, action, &occurrence)?;
        let (ws, id, note) = (workspace_id.to_owned(), agent.agent_id, action.for_model(&agent.title, detail.as_deref()));
        self.store.transaction(move |c, now| {
            if let Some((mark, run)) = &mark {
                if !crate::store::insert_post(c, mark, &ws, &id, Some(run), OWNER_MESSAGE_POST, run, now)? {
                    return Ok(());
                }
            }
            crate::store::insert_post(c, &post_id, &ws, &id, None, action.key(), &message_id, now)?;
            crate::store::insert_event_row(c, &ws, crate::model::COORDINATOR, &format!("{KIND_PREFIX}{id}"), &note, Some(event), now)?;
            Ok(())
        })
    }
}

/// n10 E1: the post that records that the owner's message of a run was told.
pub const OWNER_MESSAGE_POST: &str = "ownerMessage";

/// n10 E1 (K8.3, K14): how much of the owner's message to an agent the
/// coordinator's event carries.
pub const OWNER_PREVIEW_CHARS: usize = 1_000;

/// The owner's words for the coordinator: the preview, its id and whether it was cut.
fn wrote_detail(words: &str, message_id: Option<&str>) -> String {
    let words = words.trim();
    let truncated = words.chars().count() > OWNER_PREVIEW_CHARS;
    let preview: String = words.chars().take(OWNER_PREVIEW_CHARS).collect();
    format!(
        "messageId: {}; truncated: {truncated}. Their words{}:\n{preview}",
        message_id.unwrap_or("unknown"),
        if truncated { " (the first 1000 characters)" } else { "" }
    )
}

#[cfg(test)]
mod n10_note_agent_tests {
    use super::note_agent;
    use crate::model::InboxItem;

    fn item(kind: &str) -> InboxItem {
        InboxItem { id: 1, workspace_id: "ws".into(), recipient: "coordinator".into(), kind: kind.into(), body: String::new(), created_at_ms: 0, delivered_at_ms: None, delivered_run_id: None, event: None }
    }

    /// Every note about one agent that the engine leaves for the Coordinator
    /// names that agent, so a note heading a wake is never dropped as an
    /// orphan (found with proba 11: `zone:`; the same pattern: D1's `check:`).
    #[test]
    fn n10_note_agent_knows_every_agent_note_prefix() {
        for prefix in ["owner:", "peer:", "merge:", "files:", "injection:", "zone:", "check:", "remote:", "decide:pr:"] {
            assert_eq!(note_agent(&item(&format!("{prefix}agent_1"))), Some("agent_1"), "{prefix}");
        }
        assert_eq!(note_agent(&item("watch:cwc_1")), None, "a watch notice has its own heading");
    }
}
