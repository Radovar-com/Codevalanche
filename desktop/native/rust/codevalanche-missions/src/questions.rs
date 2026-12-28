//! n10 E2: the coordinator's question to the owner on a card
//! (`missions_ask_owner`, E2.1–E2.6) and waiting for an agent without
//! polling turns (`missions_wait_agent`, E2.7).
//!
//! A question is a decision the owner takes on a card in DECISIONS. It never
//! blocks anything, never expires, and is never an approval: an agent's
//! actions follow its own permission mode (native rule, Maintainer 15 Nov 2026).

use rusqlite::{params, OptionalExtension, Row};
use serde_json::{json, Value};

use crate::engine::{hex, Missions};
use crate::error::{MissionsError, MissionsResult};
use crate::model::{Lifecycle, Project};
use crate::store::MissionsStore;

/// The inbox kind of an owner's answer: `question:<requestId>`.
pub const KIND_PREFIX: &str = "question:";
pub const OPTIONS_MIN: usize = 2;
pub const OPTIONS_MAX: usize = 4;
pub const LABEL_MAX_CHARS: usize = 40;
pub const CONSEQUENCE_MAX_CHARS: usize = 200;
pub const QUESTION_MAX_CHARS: usize = 1_000;
pub const NOTE_MAX_CHARS: usize = 2_000;
/// E2.7: the longest a coordinator may wait for an agent in one call.
pub const WAIT_MAX_SECONDS: u64 = 120;
/// How often a wait looks at the ledger again (no lock held in between).
const WAIT_POLL_MS: u64 = 200;
/// The questions the Overview lists, newest first.
const LISTED: i64 = 50;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuestionOption {
    pub label: String,
    pub consequence: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuestionState {
    Open,
    Answered,
    Dismissed,
    Deleted,
}

impl QuestionState {
    pub fn as_str(self) -> &'static str {
        match self {
            QuestionState::Open => "open",
            QuestionState::Answered => "answered",
            QuestionState::Dismissed => "dismissed",
            QuestionState::Deleted => "deleted",
        }
    }
    fn parse(value: &str) -> QuestionState {
        match value {
            "open" => QuestionState::Open,
            "answered" => QuestionState::Answered,
            "dismissed" => QuestionState::Dismissed,
            _ => QuestionState::Deleted,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnerQuestion {
    pub request_id: String,
    pub workspace_id: String,
    pub run_id: String,
    pub question: String,
    pub options: Vec<QuestionOption>,
    pub recommended: usize,
    pub state: QuestionState,
    pub chosen: Option<usize>,
    pub note: Option<String>,
    pub created_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    /// A message to another project that waits for the owner's yes.
    pub letter: Option<crate::project_messages::Letter>,
}

impl OwnerQuestion {
    /// The Overview's `ownerQuestions` entry (the shape agreed with U-2).
    pub fn as_json(&self) -> Value {
        let mut out = json!({
            "requestId": self.request_id,
            "question": self.question,
            "options": self.options.iter().map(|o| json!({"label": o.label, "consequence": o.consequence})).collect::<Vec<_>>(),
            "recommended": self.recommended,
            "state": self.state.as_str(),
            "atMs": self.created_at_ms,
        });
        if let Some(chosen) = self.chosen {
            out["chosen"] = json!(chosen);
        }
        if let Some(letter) = &self.letter {
            out["projectMessage"] = json!({"project": letter.to_name, "message": letter.message});
        }
        // B3: a free answer is the owner's words, shown as theirs.
        if self.state == QuestionState::Answered && self.chosen.is_none() {
            out["freeAnswer"] = json!(self.note);
        }
        out
    }
}

/// The owner's answer on the card.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Option(usize),
    /// "No longer needed".
    Dismissed,
    /// B3 (5 Dec 2026): the owner's own words instead of an option; the
    /// words are the answer's note (required).
    Free,
}

/// E2.2: one card per project, coordinator turn and question.
pub fn request_id(workspace_id: &str, run_id: &str, question: &str) -> String {
    hex(&format!("{workspace_id}\0{run_id}\0{question}"), 64)
}

/// B3: `chosen` of a free answer. The table requires a chosen value on an
/// answered question; no option has a negative number.
const FREE_CHOSEN: i64 = -1;

const COLUMNS: &str = "request_id, workspace_id, run_id, question, options, recommended, state, chosen, note, created_at_ms, ended_at_ms";

fn question_row(r: &Row<'_>) -> rusqlite::Result<OwnerQuestion> {
    let options: String = r.get(4)?;
    let stored = serde_json::from_str::<Vec<Value>>(&options).unwrap_or_default();
    let letter = stored.first().and_then(|o| o.get("projectMessage"))
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let options = stored
        .iter()
        .map(|o| QuestionOption {
            label: o["label"].as_str().unwrap_or_default().to_owned(),
            consequence: o["consequence"].as_str().unwrap_or_default().to_owned(),
        })
        .collect();
    let state: String = r.get(6)?;
    Ok(OwnerQuestion {
        request_id: r.get(0)?,
        workspace_id: r.get(1)?,
        run_id: r.get(2)?,
        question: r.get(3)?,
        options,
        recommended: r.get::<_, i64>(5)? as usize,
        state: QuestionState::parse(&state),
        chosen: r.get::<_, Option<i64>>(7)?.filter(|c| *c >= 0).map(|c| c as usize),
        note: r.get(8)?,
        created_at_ms: r.get(9)?,
        ended_at_ms: r.get(10)?,
        letter,
    })
}

impl MissionsStore {
    /// Writes the question once; the same request id returns the card that
    /// is there (`false`: it was already there).
    fn insert_question(&self, question: &OwnerQuestion) -> MissionsResult<(OwnerQuestion, bool)> {
        let q = question.clone();
        let mut options = Value::Array(q.options.iter().map(|o| json!({"label": o.label, "consequence": o.consequence})).collect());
        // Keep delivery metadata separate from ordinary questions and their free-form text.
        if let Some(letter) = &q.letter {
            options[0]["projectMessage"] = json!(letter);
        }
        let options = options.to_string();
        self.transaction(move |conn, now| {
            let created = conn.execute(
                &format!("INSERT OR IGNORE INTO missions_owner_questions ({COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'open', NULL, NULL, ?7, NULL)"),
                params![q.request_id, q.workspace_id, q.run_id, q.question, options, q.recommended as i64, now],
            )? == 1;
            let row = conn.query_row(&format!("SELECT {COLUMNS} FROM missions_owner_questions WHERE request_id = ?1"), [&q.request_id], question_row)?;
            Ok((row, created))
        })
    }

    pub fn owner_question(&self, request_id: &str) -> MissionsResult<Option<OwnerQuestion>> {
        let id = request_id.to_owned();
        self.read(move |c| c.query_row(&format!("SELECT {COLUMNS} FROM missions_owner_questions WHERE request_id = ?1"), [id], question_row).optional())
    }

    /// The project's questions the owner sees, newest first: every open one,
    /// and the latest ended ones (never the ones of a deleted project). Plan
    /// .28 §5: an open question asked before 50 answered ones stays on screen.
    pub fn owner_questions(&self, workspace_id: &str) -> MissionsResult<Vec<OwnerQuestion>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare(&format!(
                "SELECT {COLUMNS} FROM missions_owner_questions WHERE workspace_id = ?1 AND state = 'open' \
                 UNION ALL SELECT * FROM (SELECT {COLUMNS} FROM missions_owner_questions \
                 WHERE workspace_id = ?1 AND state NOT IN ('deleted', 'open') ORDER BY created_at_ms DESC, request_id LIMIT ?2) \
                 ORDER BY created_at_ms DESC, request_id"
            ))?;
            let rows = stmt.query_map(params![ws, LISTED], question_row)?;
            rows.collect()
        })
    }

    /// E2.3: ends an open question exactly once. A question already ended
    /// is refused (`missions_question_already_answered`, 409). Plan .28 §5:
    /// the coordinator's `decide` event is written in the same transaction,
    /// so an answer is never kept without reaching the coordinator.
    fn end_question(&self, workspace_id: &str, request_id: &str, answer: Answer, note: Option<String>, letter: Option<Result<crate::project_messages::Delivery, String>>) -> MissionsResult<OwnerQuestion> {
        let (ws, id) = (workspace_id.to_owned(), request_id.to_owned());
        self.transaction(move |conn, now| {
            let row = conn
                .query_row(&format!("SELECT {COLUMNS} FROM missions_owner_questions WHERE request_id = ?1 AND workspace_id = ?2"), params![id, ws], question_row)
                .optional()?
                .ok_or_else(|| MissionsError::not_found("missions_question_not_found", "There is no such question."))?;
            if row.state != QuestionState::Open {
                return Err(MissionsError::conflict("missions_question_already_answered", "This question was already answered.").with_current(row.as_json()));
            }
            let (state, chosen) = match answer {
                Answer::Option(index) if index < row.options.len() => ("answered", Some(index as i64)),
                Answer::Option(_) => return Err(MissionsError::invalid("missions_question_option_unknown", "That option is not on the card.")),
                Answer::Dismissed => ("dismissed", None),
                Answer::Free if note.as_deref().is_some_and(|n| !n.trim().is_empty()) => ("answered", Some(FREE_CHOSEN)),
                Answer::Free => return Err(MissionsError::invalid("missions_question_invalid", "Write the answer.")),
            };
            conn.execute(
                "UPDATE missions_owner_questions SET state = ?2, chosen = ?3, note = ?4, ended_at_ms = ?5 WHERE request_id = ?1 AND state = 'open'",
                params![id, state, chosen, note, now],
            )?;
            let ended = conn.query_row(&format!("SELECT {COLUMNS} FROM missions_owner_questions WHERE request_id = ?1"), [&id], question_row)?;
            let kind = format!("{KIND_PREFIX}{id}");
            let (told, event) = match (&ended.letter, letter) {
                (Some(card), Some(delivery)) => crate::project_messages::answered(conn, &ended, card, delivery, now)?,
                _ => (answer_section(&ended), crate::model::EventKind::OwnerAnswered),
            };
            crate::store::insert_event_row(conn, &ws, crate::model::COORDINATOR, &kind, &told, Some(event), now)?;
            #[cfg(test)]
            if FAIL_AFTER_ANSWER_EVENT.lock().unwrap_or_else(|p| p.into_inner()).as_deref() == Some(id.as_str()) {
                return Err(MissionsError::conflict("test_fault", "fault after the answer event"));
            }
            Ok(ended)
        })
    }

    /// E2.3: the project ended (archived): its open questions end with it.
    pub(crate) fn delete_open_questions(&self, workspace_id: &str) -> MissionsResult<usize> {
        let ws = workspace_id.to_owned();
        self.transaction(move |conn, now| {
            Ok(conn.execute("UPDATE missions_owner_questions SET state = 'deleted', ended_at_ms = ?2 WHERE workspace_id = ?1 AND state = 'open'", params![ws, now])?)
        })
    }
}

/// What the coordinator reads when the owner answered (E2.4).
pub fn answer_section(question: &OwnerQuestion) -> String {
    let what = match (question.state, question.chosen) {
        (QuestionState::Answered, Some(index)) => {
            let option = &question.options[index];
            format!("chose option {} \"{}\" ({})", index + 1, option.label, option.consequence)
        }
        (QuestionState::Answered, None) => "answered in their own words instead of choosing an option".to_owned(),
        _ => "closed it with \"No longer needed\" (dismissed)".to_owned(),
    };
    let mut out = format!(
        "The owner answered your question on the card (requestId {}) \"{}\": they {what}.",
        question.request_id, question.question
    );
    if let Some(note) = question.note.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
        out.push_str(&format!(" Their note: {note}"));
    }
    out.push_str(" This answers only this question; it is not an approval for anything else.");
    out
}

fn bounded(text: &str, max: usize, what: &str) -> MissionsResult<String> {
    let text = text.trim();
    if text.is_empty() {
        return Err(MissionsError::invalid("missions_question_invalid", format!("Give {what}.")));
    }
    if text.chars().count() > max {
        return Err(MissionsError::invalid("missions_question_invalid", format!("{what} is longer than {max} characters.")));
    }
    Ok(text.to_owned())
}

impl Missions {
    /// E2.1, E2.2: the coordinator's question to the owner on a card. The
    /// same question in the same coordinator turn returns the same card.
    pub fn ask_owner(
        &self,
        workspace_id: &str,
        run_id: Option<&str>,
        question: &str,
        options: &[QuestionOption],
        recommended: usize,
    ) -> MissionsResult<(OwnerQuestion, bool)> {
        let project = self.project_of(workspace_id)?;
        if project.lifecycle != Lifecycle::Active {
            return Err(MissionsError::conflict("missions_project_not_active", "The project is not active."));
        }
        let question = bounded(question, QUESTION_MAX_CHARS, "the question")?;
        if !(OPTIONS_MIN..=OPTIONS_MAX).contains(&options.len()) {
            return Err(MissionsError::invalid("missions_question_invalid", format!("Give {OPTIONS_MIN} to {OPTIONS_MAX} options.")));
        }
        let options = options
            .iter()
            .map(|o| Ok(QuestionOption { label: bounded(&o.label, LABEL_MAX_CHARS, "each option's label")?, consequence: bounded(&o.consequence, CONSEQUENCE_MAX_CHARS, "each option's consequence")? }))
            .collect::<MissionsResult<Vec<_>>>()?;
        if recommended >= options.len() {
            return Err(MissionsError::invalid("missions_question_invalid", "recommended must be the number of one of the options, from 0."));
        }
        let run = run_id.map(str::to_owned).or(project.coordinator_run_id.clone()).unwrap_or_default();
        let row = OwnerQuestion {
            request_id: request_id(workspace_id, &run, &question),
            workspace_id: workspace_id.to_owned(),
            run_id: run,
            question,
            options,
            recommended,
            state: QuestionState::Open,
            chosen: None,
            note: None,
            created_at_ms: 0,
            ended_at_ms: None,
            letter: None,
        };
        self.put_question(&project, &row)
    }

    fn put_question(&self, project: &Project, row: &OwnerQuestion) -> MissionsResult<(OwnerQuestion, bool)> {
        let (row, created) = self.store.insert_question(row)?;
        if created {
            self.ports.changed(project);
            // The "approvals" signal: a tab not open reads its cards again.
            self.ports.owner_cards_changed(&project.workspace_id);
        }
        Ok((row, created))
    }

    pub(crate) fn ask_about_letter(&self, project: &Project, run: &str, letter: crate::project_messages::Letter, options: Vec<QuestionOption>) -> MissionsResult<OwnerQuestion> {
        let row = OwnerQuestion {
            request_id: request_id(&project.workspace_id, run, &format!("project-message\0{}", json!(letter))),
            workspace_id: project.workspace_id.clone(),
            run_id: run.to_owned(),
            question: letter.question(),
            options,
            recommended: 0,
            state: QuestionState::Open,
            chosen: None,
            note: None,
            created_at_ms: 0,
            ended_at_ms: None,
            letter: Some(letter),
        };
        Ok(self.put_question(project, &row)?.0)
    }

    /// E2.3, E2.4: the owner's answer on the card: final, and a `decide`
    /// event for the coordinator with the request id and the option.
    pub fn answer_owner_question(&self, workspace_id: &str, request_id: &str, answer: Answer, note: Option<&str>) -> MissionsResult<OwnerQuestion> {
        let note = note.map(|n| n.trim()).filter(|n| !n.is_empty()).map(|n| crate::text::bound(n, NOTE_MAX_CHARS));
        let letter = self.store.owner_question(request_id)?.filter(|q| q.workspace_id == workspace_id).and_then(|q| self.delivery_of_card(&q));
        let question = self.store.end_question(workspace_id, request_id, answer, note, letter)?;
        let project = self.project_of(workspace_id)?;
        self.ports.changed(&project);
        self.ports.owner_cards_changed(workspace_id);
        Ok(question)
    }

    /// The Overview's `ownerQuestions`.
    pub fn owner_questions_json(&self, workspace_id: &str) -> Value {
        Value::Array(self.store.owner_questions(workspace_id).unwrap_or_default().iter().map(OwnerQuestion::as_json).collect())
    }

    /// n10 E2 add-on (integrator, 15 nov): what `/projects/approvals` adds
    /// for every tab: the owner's open questions, the check commands an
    /// agent asked for (D1) and the coordinator's routine proposals (I3).
    /// Each list has the overview's own shape; only what still waits for
    /// the owner is listed.
    pub fn approvals_extras(&self, workspace_id: &str) -> Value {
        let open: Vec<Value> = self.store.owner_questions(workspace_id).unwrap_or_default().iter().filter(|q| q.state == QuestionState::Open).map(OwnerQuestion::as_json).collect();
        serde_json::json!({
            "ownerQuestions": open,
            "checkRequests": self.check_requests_json(workspace_id),
            "routineProposals": self.routine_proposals_json(workspace_id),
            "startPlan": self.plan_view(workspace_id).unwrap_or(Value::Null),
        })
    }

    /// D1's `checkRequests` (`[{id, command, cwd, proposedProtectedPaths,
    /// agentId, atMs}]`), as the Overview lists them.
    fn check_requests_json(&self, workspace_id: &str) -> Value {
        Value::Array(self.store.project(workspace_id).ok().flatten().map(|p| p.settings.check_requests).unwrap_or_default())
    }

    /// I3's `routineProposals` (`[{requestId, title, prompt, schedule, state,
    /// atMs}]`, transfer/SOL-I3/FORMA-DE-LA-U2.md): the ones still open, read
    /// as the Overview reads them.
    fn routine_proposals_json(&self, workspace_id: &str) -> Value {
        serde_json::json!(self.routine_proposals_view(workspace_id).into_iter().filter(|p| p.state == "open").collect::<Vec<_>>())
    }

    /// E2.7: returns at once when the agent has an ended turn after
    /// `after_turn`; otherwise looks again every `WAIT_POLL_MS` until
    /// `timeout_seconds` pass, never holding the engine's lock, and answers
    /// `timeout: true` with the agent's four values (K2).
    pub fn wait_agent(&self, workspace_id: &str, reference: &str, after_turn: u64, timeout_seconds: u64) -> MissionsResult<Value> {
        if !(1..=WAIT_MAX_SECONDS).contains(&timeout_seconds) {
            return Err(MissionsError::invalid("missions_wait_invalid", format!("timeoutSeconds must be a whole number from 1 to {WAIT_MAX_SECONDS}.")));
        }
        let agent = self.resolve(workspace_id, reference)?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(timeout_seconds);
        loop {
            let ended = self
                .store
                .agent_turns(workspace_id, &agent.agent_id)?
                .into_iter()
                .filter(|t| t.turn_no > after_turn && t.ended_at_ms.is_some())
                .min_by_key(|t| t.turn_no);
            if let Some(turn) = ended {
                let agent = self.store.agent(&agent.agent_id)?.unwrap_or(agent.clone());
                let mut out = self.dimensions_json(&agent)?;
                out["ok"] = json!(true);
                out["timeout"] = json!(false);
                out["agent"] = crate::tools::agent_json(&agent);
                out["turn"] = json!({
                    "turn": turn.turn_no,
                    "runId": turn.run_id,
                    "endedAt": turn.ended_at_ms.map(crate::views::iso),
                    "end": turn.end.map(|e| e.as_str()),
                });
                return Ok(out);
            }
            if std::time::Instant::now() >= deadline {
                let agent = self.store.agent(&agent.agent_id)?.unwrap_or(agent.clone());
                let mut out = self.dimensions_json(&agent)?;
                out["ok"] = json!(true);
                out["timeout"] = json!(true);
                out["agent"] = crate::tools::agent_json(&agent);
                return Ok(out);
            }
            std::thread::sleep(std::time::Duration::from_millis(WAIT_POLL_MS));
        }
    }

    /// The four values of K2 (execution, verification, delivery and the phase
    /// they make), with the last turn.
    fn dimensions_json(&self, agent: &crate::model::Agent) -> MissionsResult<Value> {
        let dims = self.dimensions_of(agent)?;
        let turn = self.store.agent_turns(&agent.workspace_id, &agent.agent_id)?.last().map(|t| t.turn_no);
        Ok(json!({"execution": dims.execution, "phase": dims.phase, "turn": turn, "verification": dims.verification, "delivery": dims.delivery}))
    }
}

/// A wake's heading when an owner's answer goes first: the coordinator's
/// own conversation (there is no agent to name).
pub(crate) fn heading(item: &crate::model::InboxItem, coordinator_conversation_id: &str) -> Option<(String, String)> {
    (item.kind.starts_with(KIND_PREFIX) || item.kind.starts_with(crate::plan::KIND_PREFIX) || item.kind.starts_with(crate::takeover::KIND_PREFIX)).then(|| ("the owner's decision".to_owned(), coordinator_conversation_id.to_owned()))
}

/// A fault after this question's answer and its event were written, before commit.
#[cfg(test)]
pub(crate) static FAIL_AFTER_ANSWER_EVENT: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
