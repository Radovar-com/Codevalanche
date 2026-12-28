//! Native delivery has four outcomes. A transport error is never permission
//! to send the words again through another path.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SteerOutcome {
    Accepted,
    Refused,
    /// The words may have reached the turn: only the same delivery is asked about.
    Unknown,
    /// Nothing was sent: the words are still waiting, exactly as before.
    NotSent,
}

use crate::{
    engine::{hex, Delivery, Missions},
    wake_batches::OwnerCardKind,
    Agent, AgentState, MissionsError, MissionsResult, MissionsStore, Project,
};
use rusqlite::{params, OptionalExtension};

const PREFIX: &str = "missions-steer:";
/// The phase of a message whose turn ended without a receipt: it waits on the owner's card.
const ASIDE: &str = "unconfirmed";
/// In place of the run, in the receipt of words left for the agent's next turn:
/// no turn refused them. The turn that takes them writes its own run there.
const NEXT_TURN: &str = "next";
/// How far back a start of the app looks for received words missing from the agent's chat.
const CHAT_CHECK_MS: i64 = 24 * 60 * 60_000;

/// What a reserved row is. Only a message waits for the next turn when this one
/// does not take it, and only a message is a new requirement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SteerKind {
    Message,
    /// The watchdog's.
    Nudge,
    /// F08: the project's instructions and rules, sent by the owner to an agent at work.
    Memory,
}

impl SteerKind {
    fn name(self) -> &'static str {
        match self {
            Self::Message => "correction",
            Self::Nudge => "watchdog_nudge",
            Self::Memory => "memory_update",
        }
    }
}

/// A reserved inbox row is kept outside the runnable queue even in old builds.
/// Its tag also survives queue delivery, so replaying a tool never dispatches it twice.
pub(crate) struct ReservedSteer {
    id: i64,
    agent: String,
    run: String,
    intent: String,
    phase: String,
    body: String,
    kind: SteerKind,
    handled: bool,
    fresh: bool,
}

/// Whether an inbox row's receipt says its message to an agent waits on the owner's card.
pub(crate) fn waits_on_card(receipt: &str) -> bool {
    receipt.strip_prefix(PREFIX).is_some_and(|rest| rest.split(':').next() == Some(ASIDE))
}

/// The receipt of a tool request's words that wait for the agent's next turn.
pub(crate) fn waiting_receipt(intent: &str) -> String {
    format!("{PREFIX}refused:{NEXT_TURN}:{intent}")
}

/// One tool request to one agent, whatever the mode it was sent in.
pub(crate) fn message_intent(workspace: &str, agent: &str, identity: &str) -> String {
    hex(&format!("missions-correction\0{workspace}\0{agent}\0{identity}"), 64)
}

/// What happens to the agent that gets words back in its queue.
type Requeue = Box<dyn FnOnce(&mut Agent) + Send>;

/// The owner's Stop holds: words that come back never start a stopped agent again.
fn queue_if_ended(agent: &mut Agent) {
    let stopped = agent.waiting_reason.as_deref() == Some(crate::model::STOPPED_IN_TURN);
    if !stopped && matches!(agent.state, AgentState::Idle | AgentState::Failed) {
        agent.state = AgentState::Queued;
        agent.waiting_reason = None;
    }
}

impl ReservedSteer {
    pub(crate) fn agent(&self) -> &str {
        &self.agent
    }
    pub(crate) fn words(&self) -> &str {
        &self.body
    }
    fn tag(&self, phase: &str) -> String {
        format!("{PREFIX}{phase}:{}:{}", self.run, self.intent)
    }
    fn delivery(&self) -> Delivery {
        match self.phase.as_str() {
            "accepted" => Delivery::Steered,
            "refused" if !self.handled => Delivery::Queued,
            "pending" | ASIDE => Delivery::Unconfirmed,
            "obsolete" => Delivery::Failed(crate::engine::NOT_DELIVERED_SUPERSEDED),
            _ => Delivery::Handled,
        }
    }
}

fn reservation(row: &rusqlite::Row<'_>) -> rusqlite::Result<ReservedSteer> {
    let tag: String = row.get(4)?;
    let parts: Vec<_> = tag.splitn(4, ':').collect();
    if parts.len() != 4 || parts[0] != "missions-steer" {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(ReservedSteer {
        id: row.get(0)?,
        agent: row.get(1)?,
        body: row.get(2)?,
        kind: match row.get::<_, String>(3)?.as_str() {
            "watchdog_nudge" => SteerKind::Nudge,
            "memory_update" => SteerKind::Memory,
            _ => SteerKind::Message,
        },
        phase: parts[1].into(),
        run: parts[2].into(),
        intent: parts[3].into(),
        handled: row.get::<_, Option<i64>>(5)?.is_some(),
        fresh: false,
    })
}

const COLUMNS: &str = "id, recipient, body, kind, delivered_run_id, delivered_at_ms";

impl MissionsStore {
    fn find_steer(&self, workspace: &str, agent: &str, intent: &str) -> MissionsResult<Option<ReservedSteer>> {
        self.read(|conn| {
            conn.query_row(
                &format!(
                    "SELECT {COLUMNS} FROM missions_inbox WHERE workspace_id=?1 AND recipient=?2 \
            AND delivered_run_id LIKE 'missions-steer:%' AND substr(delivered_run_id,-64)=?3 LIMIT 1"
                ),
                params![workspace, agent, intent],
                reservation,
            )
            .optional()
        })
    }

    fn reserve_steer(
        &self,
        workspace: &str,
        agent: &str,
        run: &str,
        body: &str,
        intent: Option<&str>,
        kind: SteerKind,
    ) -> MissionsResult<ReservedSteer> {
        let (workspace, agent, run, body, intent) = (
            workspace.to_owned(),
            agent.to_owned(),
            run.to_owned(),
            body.to_owned(),
            intent.map(str::to_owned),
        );
        self.transaction(move |conn, now| {
            if let Some(intent) = intent.as_deref() {
                let existing = conn.query_row(&format!("SELECT {COLUMNS} FROM missions_inbox WHERE workspace_id=?1 AND recipient=?2 \
                    AND delivered_run_id LIKE 'missions-steer:%' AND substr(delivered_run_id,-64)=?3 LIMIT 1"),
                    params![workspace, agent, intent], reservation).optional()?;
                if let Some(existing) = existing {
                    if existing.body != body {
                        return Err(MissionsError::conflict("missions_message_identity_conflict", "This tool request already names different words."));
                    }
                    return Ok(existing);
                }
            }
            conn.execute("INSERT INTO missions_inbox(workspace_id,recipient,kind,body,created_at_ms,delivered_at_ms) VALUES(?1,?2,?3,?4,?5,?5)",
                params![workspace, agent, kind.name(), body, now])?;
            let id = conn.last_insert_rowid();
            let intent = intent.unwrap_or_else(|| hex(&format!("missions-steer\0{workspace}\0{agent}\0{id}"), 64));
            if kind == SteerKind::Message {
                crate::requests::bind_inbox(conn, now, &workspace, id, &intent)?;
            }
            let reserved = ReservedSteer { id, agent, run, intent, phase: "pending".into(), body, kind, handled: true, fresh: true };
            conn.execute("UPDATE missions_inbox SET delivered_run_id=?2 WHERE id=?1", params![id, reserved.tag("pending")])?;
            Ok(reserved)
        })
    }

    fn pending_steers(&self, workspace: &str, after: i64) -> MissionsResult<Vec<ReservedSteer>> {
        self.read(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {COLUMNS} FROM missions_inbox WHERE workspace_id=?1 \
                AND delivered_run_id LIKE 'missions-steer:pending:%' AND id>?2 ORDER BY id LIMIT 64"
            ))?;
            let rows = stmt.query_map(params![workspace, after], reservation)?;
            rows.collect()
        })
    }

    /// The messages whose turn ended without a receipt, by the owner's cards still open.
    fn steers_aside(&self, workspace: &str) -> MissionsResult<Vec<ReservedSteer>> {
        self.read(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {COLUMNS} FROM missions_inbox WHERE workspace_id=?1 AND delivered_run_id LIKE 'missions-steer:{ASIDE}:%' \
                AND substr(delivered_run_id,-64) IN (SELECT ref FROM missions_owner_cards WHERE workspace_id=?1 AND resolved=0) ORDER BY id"
            ))?;
            let rows = stmt.query_map(params![workspace], reservation)?;
            rows.collect()
        })
    }

    /// Settles a delivery in one transaction: its row, the owner's card it may
    /// wait on and, for `queued` words, the agent that takes them next.
    /// `current`: the agent still works on (or ended with) the turn asked about.
    fn finish_steer(&self, row: &ReservedSteer, phase: &str, current: bool, queue: Option<Requeue>) -> MissionsResult<()> {
        let (agent, run, intent) = (row.agent.clone(), row.run.clone(), row.intent.clone());
        let answered = phase == "accepted" && row.kind == SteerKind::Message && current;
        // A pass beside this one may have put it on the owner's card meanwhile.
        let (id, pending, aside, after, queued) =
            (row.id, row.tag("pending"), row.tag(ASIDE), row.tag(phase), phase == "refused" && row.kind == SteerKind::Message);
        self.transaction(move |conn, now| {
            let changed = conn.execute(
                "UPDATE missions_inbox SET delivered_run_id=?4,delivered_at_ms=?5 WHERE id=?1 AND delivered_run_id IN (?2,?3)",
                params![id, pending, aside, after, if queued { None } else { Some(now) }],
            )?;
            if changed == 0 {
                return Ok(());
            }
            conn.execute(
                "UPDATE missions_owner_cards SET resolved=1 WHERE kind=?1 AND ref=?2 AND resolved=0",
                params![OwnerCardKind::DeliveryUnconfirmed.name(), intent],
            )?;
            if let Some(queue) = queue {
                // n10-NATIV T6c (RV1 N2): the turn may have ended while the CLI
                // was still answering; the agent as stored now decides.
                crate::store::change_agent_in(conn, &agent, now, |a| {
                    queue(a);
                    Ok(())
                })?;
            }
            if answered {
                let workspace: Option<String> = conn.query_row("SELECT workspace_id FROM missions_agents WHERE agent_id=?1", params![agent], |r| r.get(0)).optional()?;
                if let Some(workspace) = workspace {
                    // n10-NATIV B1-A1-revert: the message voids no pass; the
                    // turn's end looks at the files. n10 A1 (K4.3): a message confirmed inside the turn
                    // is a new requirement, and that turn now answers it (also
                    // when its receipt is read after the turn ended). The
                    // app's own nudge is no message from the owner or the coordinator, and
                    // changed rules ask for no new work. Words an earlier turn
                    // took ask nothing of the turn after it.
                    let rev = crate::turns::bump_requirement(conn, &workspace, &agent, now)?;
                    conn.execute("UPDATE missions_turns SET requirement_rev = ?2 WHERE run_id = ?1", params![run, rev as i64])?;
                }
            }
            Ok(())
        })
    }

    /// The turn ended and nothing says whether it got the words: they are kept
    /// as they are, on one card for the owner.
    fn set_steer_aside(&self, workspace: &str, row: &ReservedSteer) -> MissionsResult<()> {
        let (ws, id, intent, before, after) = (workspace.to_owned(), row.id, row.intent.clone(), row.tag("pending"), row.tag(ASIDE));
        self.transaction(move |conn, now| {
            if conn.execute("UPDATE missions_inbox SET delivered_run_id=?3 WHERE id=?1 AND delivered_run_id=?2", params![id, before, after])? != 0 {
                conn.execute(
                    "INSERT OR IGNORE INTO missions_owner_cards (workspace_id, kind, ref, event_ids, resolved, created_at_ms) VALUES (?1, ?2, ?3, ?4, 0, ?5)",
                    params![ws, OwnerCardKind::DeliveryUnconfirmed.name(), intent, format!("[{id}]"), now],
                )?;
            }
            Ok(())
        })
    }

    /// Words given back to an agent that nobody started for them: the app
    /// closed between the two writes older versions made. Words no turn refused
    /// were left together with their agent's state: they start nothing here.
    fn agents_left_with_refused_words(&self, workspace: &str) -> MissionsResult<Vec<String>> {
        self.read(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT DISTINCT recipient FROM missions_inbox WHERE workspace_id=?1 AND delivered_at_ms IS NULL AND delivered_run_id LIKE 'missions-steer:refused:%' \
                AND delivered_run_id NOT LIKE 'missions-steer:refused:{NEXT_TURN}:%'"
            ))?;
            let rows = stmt.query_map(params![workspace], |r| r.get(0))?;
            rows.collect()
        })
    }

    /// The words sent into an agent's turns that nothing says it received, oldest first.
    pub(crate) fn words_never_confirmed(&self, workspace: &str, agent: &str) -> MissionsResult<Vec<String>> {
        self.read(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT body FROM missions_inbox WHERE workspace_id=?1 AND recipient=?2 AND kind='correction' AND (delivered_run_id LIKE 'missions-steer:pending:%' \
                OR delivered_run_id LIKE 'missions-steer:{ASIDE}:%' OR delivered_run_id LIKE 'missions-steer:obsolete:%') ORDER BY id"
            ))?;
            let rows = stmt.query_map(params![workspace, agent], |r| r.get(0))?;
            rows.collect()
        })
    }

    fn steers_received_since(&self, workspace: &str, since_ms: i64) -> MissionsResult<Vec<ReservedSteer>> {
        self.read(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {COLUMNS} FROM missions_inbox WHERE workspace_id=?1 AND delivered_run_id LIKE 'missions-steer:accepted:%' \
                AND delivered_at_ms>=?2 ORDER BY id"
            ))?;
            let rows = stmt.query_map(params![workspace, since_ms], reservation)?;
            rows.collect()
        })
    }

    pub(crate) fn steer_unconfirmed(&self, workspace: &str, agent: &str, run: &str) -> MissionsResult<bool> {
        let (pending, aside) = (format!("{PREFIX}pending:{run}:"), format!("{PREFIX}{ASIDE}:{run}:"));
        self.read(|conn| conn.query_row("SELECT EXISTS(SELECT 1 FROM missions_inbox WHERE workspace_id=?1 AND recipient=?2 \
            AND (substr(delivered_run_id,1,length(?3))=?3 OR substr(delivered_run_id,1,length(?4))=?4))",
            params![workspace, agent, pending, aside], |r| r.get(0)))
    }

    /// The agent, its message and the turn asked about, of an unconfirmed delivery to an agent.
    pub(crate) fn unconfirmed_words(&self, workspace: &str, intent: &str) -> MissionsResult<Option<ReservedSteer>> {
        Ok(self.steers_aside(workspace)?.into_iter().find(|row| row.intent == intent))
    }
}

impl Missions {
    /// The answer to a tool request that was already made: from its record, in
    /// whatever state the agent is now. `None`: a new request.
    pub(crate) fn known_delivery(&self, project: &Project, agent: &Agent, body: &str, identity: Option<&str>) -> MissionsResult<Option<Delivery>> {
        let Some(identity) = identity else { return Ok(None) };
        let intent = message_intent(&project.workspace_id, &agent.agent_id, identity);
        let Some(row) = self.store.find_steer(&project.workspace_id, &agent.agent_id, &intent)? else { return Ok(None) };
        if row.body != body {
            return Err(MissionsError::conflict("missions_message_identity_conflict", "This tool request already names different words."));
        }
        if row.phase == "pending" {
            self.deliver_reserved(project, agent, &row, true).map(Some)
        } else {
            Ok(Some(row.delivery()))
        }
    }

    pub(crate) fn correction_delivery(
        &self,
        project: &Project,
        agent: &Agent,
        body: &str,
        identity: Option<&str>,
    ) -> MissionsResult<Option<Delivery>> {
        if agent.state != AgentState::Working {
            return Ok(None);
        }
        let Some(run) = agent.run_id.as_deref() else {
            return Ok(None);
        };
        let row = self.store.reserve_steer(
            &project.workspace_id,
            &agent.agent_id,
            run,
            body,
            identity.map(|id| message_intent(&project.workspace_id, &agent.agent_id, id)).as_deref(),
            SteerKind::Message,
        )?;
        if row.phase == "pending" {
            self.deliver_reserved(project, agent, &row, !row.fresh).map(Some)
        } else {
            Ok(Some(row.delivery()))
        }
    }

    fn deliver_reserved(
        &self,
        project: &Project,
        agent: &Agent,
        row: &ReservedSteer,
        reconcile: bool,
    ) -> MissionsResult<Delivery> {
        let current = agent.run_id.as_deref() == Some(&row.run);
        let closed = matches!(agent.state, AgentState::Done | AgentState::Cancelled) || self.gave_its_work_away(&project.workspace_id, agent)?;
        // Until the engine has seen the turn's end, its receipt may still be written.
        let at_work = current && matches!(agent.state, AgentState::Starting | AgentState::Working | AgentState::Waiting);
        let superseded = |missions: &Self| {
            missions.store.finish_steer(row, "obsolete", current, None)?;
            Ok(Delivery::Failed(crate::engine::NOT_DELIVERED_SUPERSEDED))
        };
        if row.kind == SteerKind::Nudge && (!current || closed) {
            return superseded(self);
        }
        // A later turn proves nothing about these words: the turn they were
        // for is asked, and never handed them again.
        let outcome = self.ports.steer_outcome(&row.run, &row.body, &row.intent, reconcile || !current || closed);
        match outcome {
            SteerOutcome::Accepted => self.words_received(project, agent, row, current),
            _ if closed => superseded(self),
            SteerOutcome::Unknown if at_work || !self.turn_ended(&row.run) => Ok(Delivery::Unconfirmed),
            SteerOutcome::Unknown if row.kind != SteerKind::Message => superseded(self),
            SteerOutcome::Unknown => {
                if row.phase != ASIDE {
                    self.store.set_steer_aside(&project.workspace_id, row)?;
                    self.ports.owner_cards_changed(&project.workspace_id);
                    self.ports.changed(project);
                }
                Ok(Delivery::Unconfirmed)
            }
            // Words that were never sent wait for the next turn, as refused ones do.
            SteerOutcome::Refused | SteerOutcome::NotSent => {
                if row.kind != SteerKind::Message {
                    self.store.finish_steer(row, "refused", current, None)?;
                }
                if row.kind == SteerKind::Nudge {
                    // n10 A2 (K9.6): a nudge the turn did not take restarts
                    // nothing; it counts as given, so "possibly stuck" follows.
                    let now = self.ports.now_ms();
                    self.store.update_agent(&agent.agent_id, None, move |a| {
                        a.nudged_at_ms = Some(now);
                        Ok(())
                    })?;
                } else if row.kind == SteerKind::Message {
                    let stopped = self.owner_stopped_at(project, agent)?.is_some();
                    self.words_back_in_queue(project, agent, row, if stopped { Box::new(|_| {}) } else { Box::new(queue_if_ended) })?;
                }
                self.ports.changed(project);
                Ok(Delivery::Queued)
            }
        }
    }

    /// Whether the turn is surely over; a runtime that cannot be read says nothing.
    fn turn_ended(&self, run: &str) -> bool {
        use crate::engine::Phase;
        self.ports
            .observe_known(run)
            .is_ok_and(|seen| !seen.is_some_and(|o| matches!(o.phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused)))
    }

    fn words_received(&self, project: &Project, agent: &Agent, row: &ReservedSteer, current: bool) -> MissionsResult<Delivery> {
        if row.kind == SteerKind::Memory {
            self.memory_received(&project.workspace_id, &agent.agent_id, &row.intent)?;
        }
        // The words reached the turn: the agent's chat keeps them, before the
        // delivery is closed, so an app that stops in between writes them later.
        self.show_received(project, &agent.conversation_id, row);
        self.store.finish_steer(row, "accepted", current, None)?;
        if row.phase == ASIDE {
            self.ports.owner_cards_changed(&project.workspace_id);
        }
        if current {
            let (now, nudge) = (self.ports.now_ms(), row.kind == SteerKind::Nudge);
            self.store.update_agent(&agent.agent_id, None, move |a| {
                // A confirmed live input gets time to be picked up before
                // the watchdog acts on silence from before that input.
                a.last_activity_at_ms = Some(now);
                a.nudged_at_ms = if nudge { Some(now) } else { None };
                Ok(())
            })?;
        }
        self.ports.changed(project);
        Ok(Delivery::Steered)
    }

    /// A nudge from the watchdog is no message. A chat that cannot be written
    /// never undoes the delivery.
    fn show_received(&self, project: &Project, conversation: &str, row: &ReservedSteer) {
        if row.kind != SteerKind::Nudge {
            let _ = self.ports.post_in(project, conversation, &format!("missions-delivered:{}:{}", row.run, row.intent), &row.body);
        }
    }

    /// The words wait for the agent's next turn, which starts by itself when
    /// the agent is free. SOL-24n: its chat shows at once that they wait.
    fn words_back_in_queue(&self, project: &Project, agent: &Agent, row: &ReservedSteer, queue: Requeue) -> MissionsResult<()> {
        self.store.finish_steer(row, "refused", true, Some(queue))?;
        self.post_waiting_message(project, agent, row.id, &row.body);
        Ok(())
    }

    /// The owner's "Try again" on words for an agent whose receipt never came:
    /// sent again only if the turn did not get them after all.
    pub(crate) fn retry_unconfirmed_words(&self, project: &Project, row: &ReservedSteer) -> MissionsResult<()> {
        let agent = self.store.agent(&row.agent)?
            .ok_or_else(crate::store::no_agent)?;
        if self.ports.steer_outcome(&row.run, &row.body, &row.intent, true) == SteerOutcome::Accepted {
            self.words_received(project, &agent, row, agent.run_id.as_deref() == Some(&row.run))?;
            return Ok(());
        }
        // The one that has its work now was given these words with the task.
        if self.gave_its_work_away(&project.workspace_id, &agent)? {
            self.store.finish_steer(row, "obsolete", false, None)?;
            self.ports.owner_cards_changed(&project.workspace_id);
            return Ok(());
        }
        self.reopen_if_finished(project)?;
        self.words_back_in_queue(project, &agent, row, Box::new(|a| {
            let watched = a.state == AgentState::Waiting && a.waiting_reason.as_deref() == Some("watchdog");
            if watched || matches!(a.state, AgentState::Idle | AgentState::Failed | AgentState::Done | AgentState::Cancelled) {
                a.state = AgentState::Queued;
                a.waiting_reason = None;
            }
        }))?;
        self.schedule_soon(project)?;
        self.ports.owner_cards_changed(&project.workspace_id);
        self.ports.changed(project);
        Ok(())
    }

    /// Once per start of the app: what a close in the middle of a delivery left behind.
    fn resume_steers(&self, project: &Project) -> MissionsResult<()> {
        let ws = project.workspace_id.as_str();
        if self.steers_resumed.lock().unwrap_or_else(|p| p.into_inner()).contains(ws) {
            return Ok(());
        }
        // A receipt may have been written while the app was closing.
        for row in self.store.steers_aside(ws)? {
            if let Some(agent) = self.store.agent(&row.agent)? {
                self.deliver_reserved(project, &agent, &row, true)?;
            }
        }
        for row in self.store.steers_received_since(ws, self.ports.now_ms() - CHAT_CHECK_MS)? {
            if let Some(agent) = self.store.agent(&row.agent)? {
                self.show_received(project, &agent.conversation_id, &row);
            }
        }
        for id in self.store.agents_left_with_refused_words(ws)? {
            let Some(agent) = self.store.agent(&id)?.filter(|a| a.state == AgentState::Idle) else { continue };
            // The owner's Stop holds, also after they wrote to the coordinator about
            // something else: words in the queue never start the agent again.
            if self.owner_stopped_at(project, &agent)?.is_none() {
                self.store.update_agent(&id, None, |a| {
                    if a.state == AgentState::Idle {
                        queue_if_ended(a);
                    }
                    Ok(())
                })?;
            }
        }
        self.steers_resumed.lock().unwrap_or_else(|p| p.into_inner()).insert(ws.to_owned());
        Ok(())
    }

    pub(crate) fn reconcile_steers(&self, project: &Project) -> MissionsResult<()> {
        self.resume_steers(project)?;
        // An agent that is finished or stopped needs those words no more, and its card goes.
        for row in self.store.steers_aside(&project.workspace_id)? {
            let agent = self.store.agent(&row.agent)?;
            let over = match &agent {
                Some(a) => matches!(a.state, AgentState::Done | AgentState::Cancelled) || self.gave_its_work_away(&project.workspace_id, a)?,
                None => true,
            };
            if over {
                self.store.finish_steer(&row, "obsolete", false, None)?;
                self.ports.owner_cards_changed(&project.workspace_id);
            }
        }
        let after = self
            .steer_cursor
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&project.workspace_id)
            .copied()
            .unwrap_or(0);
        let mut rows = self.store.pending_steers(&project.workspace_id, after)?;
        if rows.is_empty() && after != 0 {
            rows = self.store.pending_steers(&project.workspace_id, 0)?;
        }
        for row in rows {
            self.steer_cursor
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert(project.workspace_id.clone(), row.id);
            match self.store.agent(&row.agent)? {
                Some(agent) => {
                    self.deliver_reserved(project, &agent, &row, true)?;
                }
                None => self.store.finish_steer(&row, "obsolete", false, None)?,
            }
        }
        Ok(())
    }

    /// F08: the current instructions and rules into the turn that runs now, once
    /// per `intent`. A turn that does not take them starts nothing later: the
    /// owner sees that and may send them again.
    pub(crate) fn memory_delivery(&self, project: &Project, agent: &Agent, run: &str, body: &str, intent: &str) -> MissionsResult<Delivery> {
        let row = self.store.reserve_steer(&project.workspace_id, &agent.agent_id, run, body, Some(intent), SteerKind::Memory)?;
        if row.phase == "pending" {
            self.deliver_reserved(project, agent, &row, !row.fresh)
        } else {
            Ok(row.delivery())
        }
    }

    /// The turn definitely did not take what was sent under `intent`.
    pub(crate) fn steer_refused(&self, workspace: &str, agent: &str, intent: &str) -> MissionsResult<bool> {
        Ok(self.store.find_steer(workspace, agent, intent)?.is_some_and(|row| row.phase == "refused"))
    }

    pub(crate) fn nudge_delivery(&self, project: &Project, agent: &Agent, run: &str) -> MissionsResult<()> {
        let intent = hex(
            &format!(
                "missions-nudge\0{}\0{}\0{run}\0{:?}\0{}\0{}",
                project.workspace_id, agent.agent_id, agent.last_activity_at_ms, agent.observed_seq, agent.restarts
            ),
            64,
        );
        let row = self.store.reserve_steer(
            &project.workspace_id,
            &agent.agent_id,
            run,
            crate::text::NUDGE,
            Some(&intent),
            SteerKind::Nudge,
        )?;
        if row.phase == "pending" {
            self.deliver_reserved(project, agent, &row, !row.fresh)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod reservation_tests {
    use std::sync::{Arc, Barrier};

    #[test]
    fn concurrent_stable_intent_reservations_are_one_atomic_inbox_row() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store_tests::open(&dir);
        store.ensure_project(crate::store_tests::project("ws")).unwrap();
        store
            .insert_agents(vec![crate::store_tests::agent("ws", "agent")])
            .unwrap();
        let barrier = Arc::new(Barrier::new(2));
        let mut threads = vec![];
        for _ in 0..2 {
            let (store, barrier) = (store.clone(), barrier.clone());
            threads.push(std::thread::spawn(move || {
                barrier.wait();
                store
                    .reserve_steer("ws", "agent", "run_1", "Use blue.", Some(&"a".repeat(64)), super::SteerKind::Message)
                    .unwrap();
            }));
        }
        for thread in threads {
            thread.join().unwrap();
        }
        assert_eq!(store.pending_steers("ws", 0).unwrap().len(), 1);
    }
}
