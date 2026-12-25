//! n10 D2: the verifier (`missions_start_verifier`). For work without
//! tests ("count how many X there are"), the coordinator starts a second
//! agent on another model that does the same task from the start, without
//! seeing the first one's answer (D2.1–D2.4). It is an agent like any other:
//! it waits in the project's limit (D2-2), works where the candidate started,
//! and delivers nothing. What it was started for lives in the project's
//! settings (`verifiers`), so the database keeps its shape and older builds
//! ignore it.

use serde_json::{json, Value};

use serde_json::Map;

use crate::engine::{Missions, INSTRUCTIONS_MAX, TITLE_MAX};
use crate::error::{MissionsError, MissionsResult};
use crate::model::{Agent, AgentState, Project};
use crate::verify::{compare_results, CheckArg, CompareRefusal};
use crate::repo_roots::RepoChoice;
use crate::report::{self, Extracted};
use crate::text;

/// How many rows of the candidate's chat are read for its task.
const CHAT_ROWS: usize = 2_000;
/// What stands in for the candidate's result if the coordinator quoted it.
const HIDDEN: &str = "[…]";
/// A result shorter than this is not looked for in the task's words: "3"
/// would be taken out of "the 3 folders".
const HIDE_MIN_CHARS: usize = 3;

pub const IS_VERIFIER: &str = "is_verifier";
pub const SAME_MODEL: &str = "same_model";
/// F10: `mode` of a verifier that reviews the finished version (`verify/review.rs`).
pub(crate) const REVIEW: &str = "review";

/// How a check's kind is kept in its column. The column takes only the kinds
/// of D1, and changing that means rebuilding the table, which an older build
/// would then no longer share. So a review (F10) is kept as `cross`, the other
/// kind another agent answers, and its evidence says `review`. An older build
/// that opens the file finds no two results in it, so it proves nothing there.
pub(crate) fn stored_kind(kind: &str) -> &str {
    if kind == REVIEW { "cross" } else { kind }
}

/// The kind of a check read back: a review by its evidence, any other by its column.
pub(crate) fn kind_of(column: Option<String>, evidence: Option<&serde_json::Value>) -> Option<String> {
    if evidence.is_some_and(|e| e["kind"] == REVIEW) { Some(REVIEW.to_owned()) } else { column }
}
/// Any other: it did the task again, blind.
const BLIND: &str = "blind";
/// `missions_watch_state`: the turn for which no separate verifier could be started.
pub(crate) const NO_VERIFIER: &str = "no-verifier:";

/// A candidate's last turn and its verifier's, both ended and still of one request.
pub(crate) struct Pair {
    pub record: Value,
    pub verifier: Agent,
    pub candidate_turn: crate::turns::TurnRecord,
    pub verifier_turn: crate::turns::TurnRecord,
}

fn refuse(code: &'static str, message: impl Into<String>) -> MissionsError {
    MissionsError::conflict(code, message)
}

/// The model's own name, whatever runs it: `claude:claude-sonnet-5-5`,
/// `anthropic:claude-sonnet-5-5` and `anthropic/claude-sonnet-5-5` are one
/// model on two connections, and one model checking itself is no check.
pub fn model_name(id: &str) -> String {
    id.trim().rsplit([':', '/']).next().unwrap_or_default().trim().to_ascii_lowercase()
}

/// The id of the model an agent runs on: its own, else the one the owner
/// chose for all agents, else the coordinator's.
pub fn agent_model(project: &Project, agent_id: &str) -> Option<String> {
    let selected = |target: Option<&Value>| target.and_then(|t| t["selectedModelId"].as_str()).map(str::to_owned);
    selected(project.settings.agent_targets.get(agent_id))
        .or_else(|| selected(project.settings.agent_default_target.as_ref()))
        .or_else(|| selected(project.settings.coordinator_target.as_ref()))
        .or_else(|| project.model_id.clone())
}

/// What the verifier of `agent_id` was started for, if it is one.
pub fn verifier_of<'a>(project: &'a Project, agent_id: &str) -> Option<&'a Value> {
    project.settings.verifiers.get(agent_id)
}

/// A prompt the app wrote, not the owner or the coordinator: the status
/// check, and the opening line of a restart or of a resume after the usage
/// limit (what follows it is kept).
fn without_app_words(text: &str) -> Option<String> {
    let text = text.trim();
    if text == text::NUDGE {
        return None;
    }
    let text = [text::RESTART_PROMPT, text::LIMIT_RESUME_PROMPT, text::PAUSE_RESUME_PROMPT]
        .iter()
        .find_map(|line| text.strip_prefix(line))
        .unwrap_or(text)
        .trim();
    (!text.is_empty()).then(|| text.to_owned())
}

/// The candidate's words that must not reach the verifier: its last answer,
/// its report's summary and its result.
fn answer_words(agent: &Agent) -> (Vec<String>, Option<String>) {
    let Some(answer) = agent.last_answer.as_deref().map(str::trim).filter(|a| !a.is_empty()) else { return (vec![], None) };
    let mut words = vec![answer.to_owned()];
    let mut result = None;
    if let Extracted::Present(report) = report::extract(answer) {
        words.extend(report.summary.filter(|s| !s.trim().is_empty()));
        result = report.result.map(|r| r.trim().to_owned()).filter(|r| !r.is_empty());
    }
    (words, result)
}

/// `text` with the candidate's result taken out wherever it stands as a
/// whole word.
fn hide_result(text: &str, result: &str) -> String {
    if result.chars().count() < HIDE_MIN_CHARS {
        return text.to_owned();
    }
    let glued = |c: Option<char>| c.is_some_and(char::is_alphanumeric);
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find(result) {
        let before = rest[..at].chars().last();
        let after = rest[at + result.len()..].chars().next();
        let whole = !glued(before) && !glued(after);
        out.push_str(&rest[..at]);
        out.push_str(if whole { HIDDEN } else { result });
        rest = &rest[at + result.len()..];
    }
    out.push_str(rest);
    out
}

fn read_only_unavailable() -> MissionsError {
    refuse("verifier_read_only_unavailable", "Read-only verification requires a different available Codex model. Stop and ask the owner.")
}

/// A normal agent inherits project access. Refuse the whole request before
/// replay or partial admission if any member requested a restricted launch.
pub(crate) fn check_verifier_route(tool: &str, args: &Map<String, Value>) -> MissionsResult<()> {
    if tool != "missions_start_agents" {
        return Ok(());
    }
    let restricted = |value: &Value| !matches!(value, Value::Bool(false));
    let agents = args.get("agents").and_then(Value::as_array);
    if args.get("readOnly").is_some_and(restricted)
        || agents.into_iter().flatten().any(|a| a.get("readOnly").is_some_and(restricted))
    {
        return Err(refuse("verifier_read_only_unavailable",
            "A regular agent cannot enforce read-only access. Use missions_start_verifier with readOnly=true and a distinct Codex model or ask the owner."));
    }
    Ok(())
}

impl Missions {
    pub(crate) fn request_verifier(
        &self, workspace_id: &str, call_id: &str, run_id: Option<&str>, args: &Map<String, Value>,
    ) -> MissionsResult<Value> {
        let agent = args.get("agent").and_then(Value::as_str).ok_or_else(|| MissionsError::invalid(
            "missions_tool_invalid", "Give agent (the id of the agent whose result is checked) and model (another model than its own).",
        ))?;
        let read_only = match args.get("readOnly") {
            None => false,
            Some(Value::Bool(value)) => *value,
            _ => return Err(MissionsError::invalid("missions_tool_invalid", "readOnly must be a boolean.")),
        };
        let review = match args.get("review") {
            None => false,
            Some(Value::Bool(value)) => *value,
            _ => return Err(MissionsError::invalid("missions_tool_invalid", "review must be a boolean.")),
        };
        let model = args.get("model").and_then(Value::as_str).unwrap_or_default();
        let effort = args.get("effort").and_then(Value::as_str);
        let started = self.start_verifier(workspace_id, call_id, run_id, agent, model, effort, read_only, review);
        self.note_verifier_available(workspace_id, agent, started.as_ref().err())?;
        let verifier = started?;
        Ok(self.verifier_receipt(&verifier))
    }

    fn verifier_receipt(&self, verifier: &Agent) -> Value {
        let mut row = crate::tools::agent_json(verifier);
        let project = self.store.project(&verifier.workspace_id).ok().flatten();
        if let Some(record) = project.as_ref().and_then(|p| verifier_of(p, &verifier.agent_id)) {
            row["verifierOf"] = record["of"].clone();
            row["model"] = record["model"].clone();
            row["readOnly"] = json!(record["readOnly"] == true);
            if record["mode"] == REVIEW {
                row["review"] = json!(true);
            }
        }
        json!({"ok": true, "agent": row})
    }

    /// F10: the owner sees that no agent could check this work apart from its
    /// author, for the turn it was asked for. A start clears it.
    fn note_verifier_available(&self, workspace_id: &str, reference: &str, error: Option<&MissionsError>) -> MissionsResult<()> {
        let Ok(agent) = self.resolve(workspace_id, reference) else { return Ok(()) };
        let key = format!("{NO_VERIFIER}{}", agent.agent_id);
        let value = match error {
            Some(error) if matches!(error.code, "verifier_read_only_unavailable" | "missions_model_unavailable" | SAME_MODEL) => agent.run_id.unwrap_or_default(),
            Some(_) => return Ok(()),
            None => String::new(),
        };
        if value.is_empty() && self.store.watch_value(workspace_id, &key)?.is_none() {
            return Ok(());
        }
        let ws = workspace_id.to_owned();
        self.store.transaction(move |conn, now| {
            conn.execute("INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)", rusqlite::params![ws, key, value, now])?;
            Ok(())
        })
    }

    /// Called at dispatch for every delegated turn, including a retry or message.
    /// The persisted verifier record is authoritative, never a prompt or role name.
    pub fn limit_verifier(&self, project: &Project, conversation: &str, input: &mut Value) -> MissionsResult<()> {
        if project.settings.verifiers.is_empty() {
            return Ok(());
        }
        let agent = self.store.agent_by_conversation(&project.workspace_id, conversation)?
            .ok_or_else(|| refuse("verifier_identity_missing", "Cannot confirm this agent's access."))?;
        let Some(record) = verifier_of(project, &agent.agent_id) else { return Ok(()) };
        if matches!(record.get("readOnly"), None | Some(Value::Bool(false))) {
            return Ok(());
        }
        if record["readOnly"] != true || input["modelChoice"]["harnessId"] != "codex"
            || input["selectedModelId"] != record["model"] {
            return Err(read_only_unavailable());
        }
        // Reuse the native Codex restriction. Do not copy the Coordinator's
        // tools or any of the project's additional folder grants.
        input["nativePermission"] = json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}});
        input["coordinatorAccess"] = json!("verify");
        if let Some(fields) = input.as_object_mut() {
            fields.remove("executionContext");
        }
        Ok(())
    }

    pub(crate) fn is_verifier(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<bool> {
        Ok(verifier_of(&self.project_of(workspace_id)?, agent_id).is_some())
    }

    /// D2.4: a verifier is not verified and gets no verifier of its own.
    pub(crate) fn refuse_verifier(&self, workspace_id: &str, reference: &str) -> MissionsResult<()> {
        let project = self.project_of(workspace_id)?;
        let Ok(agent) = self.resolve(workspace_id, reference) else { return Ok(()) };
        match verifier_of(&project, &agent.agent_id) {
            Some(_) => Err(refuse(IS_VERIFIER, format!(
                "\"{}\" is a verifier: it is not checked itself and gets no verifier. Compare its result with its agent's (check kind cross).",
                agent.title
            ))),
            None => Ok(()),
        }
    }

    /// D2.3: what the candidate was asked, in the order it got it: its task,
    /// then every message of the owner and the coordinator it received. Its
    /// own answers, summary and result are never part of it.
    pub fn verifier_task(&self, project: &Project, agent: &Agent) -> MissionsResult<Vec<String>> {
        let (answer, result) = answer_words(agent);
        let task = self.task_words(project, agent)?.into_iter().enumerate()
            .filter(|(at, message)| *at == 0 || !answer.iter().any(|a| message.contains(a.as_str())))
            .map(|(_, message)| message);
        Ok(match result {
            Some(result) => task.map(|t| hide_result(&t, &result)).collect(),
            None => task.collect(),
        })
    }

    /// The task and every message that followed it, whole: for a reviewer and
    /// for the agent that takes the work over, who may know the answer.
    pub(crate) fn task_words(&self, project: &Project, agent: &Agent) -> MissionsResult<Vec<String>> {
        let rows = self.ports.read_conversation(project, &agent.conversation_id, CHAT_ROWS).unwrap_or_default();
        let users: Vec<String> = rows.iter().filter(|r| r.role == "user").map(|r| r.text.clone()).collect();
        let later: Vec<String> = if users.is_empty() {
            // The chat cannot be read: the messages the app delivered say it.
            let mut delivered: Vec<_> = self.store.delivered_to(&project.workspace_id, &agent.agent_id)?;
            delivered.sort_by_key(|i| (i.delivered_at_ms, i.id));
            delivered.into_iter().map(|i| i.body).collect()
        } else {
            // The first is the task as the chat shows it; the full one is the agent's.
            users.iter().skip(1).filter_map(|t| without_app_words(t)).collect()
        };
        Ok(std::iter::once(agent.instructions.trim().to_owned()).chain(later).collect())
    }

    /// `missions_start_verifier` (D2.1): another model does the candidate's
    /// task again. A replayed call returns the verifier it started.
    pub fn start_verifier(
        &self,
        workspace_id: &str,
        call_id: &str,
        run_id: Option<&str>,
        reference: &str,
        model: &str,
        effort: Option<&str>,
        read_only: bool,
        review: bool,
    ) -> MissionsResult<Agent> {
        let project = self.project_of(workspace_id)?;
        let candidate = self.resolve(workspace_id, reference)?;
        self.refuse_verifier(workspace_id, &candidate.agent_id)?;
        let id = crate::models::agent_id_of(workspace_id, call_id, 0);
        let existing = self.store.agent(&id)?;
        if let Some(record) = verifier_of(&project, &id) {
            if (record["readOnly"] == true) != read_only || (record["mode"] == REVIEW) != review || record["of"] != candidate.agent_id.as_str() {
                return Err(read_only_unavailable());
            }
            if let Some(existing) = existing {
                return Ok(existing);
            }
        } else if existing.is_some() {
            // A replay must never relabel a running, writable agent as a verifier.
            return Err(refuse("verifier_call_conflict", "This call already started another agent."));
        }
        if model.trim().is_empty() {
            return Err(MissionsError::invalid("missions_tool_invalid", "Name the verifier's model (missions_list_models): another model than its agent's."));
        }
        let target = self.resolve_model(workspace_id, model, effort)?;
        let chosen = target["selectedModelId"].as_str().unwrap_or(model).to_owned();
        let candidate_model = agent_model(&project, &candidate.agent_id);
        if read_only && (target["modelChoice"]["harnessId"] != "codex" || candidate_model.as_deref().is_none_or(|id| id.trim().is_empty())) {
            return Err(read_only_unavailable());
        }
        if candidate_model.as_deref().is_some_and(|c| model_name(c) == model_name(&chosen)) {
            return Err(refuse(SAME_MODEL, format!(
                "\"{}\" already runs on {chosen}: the verifier needs another model (missions_list_models), or the check proves nothing.",
                candidate.title
            )));
        }
        let task = if review { self.task_words(&project, &candidate)? } else { self.verifier_task(&project, &candidate)? };
        let expected = candidate.expected.clone().unwrap_or_else(|| candidate.title.clone());
        let attempt = self.store.agent_turns(workspace_id, &candidate.agent_id)?.pop();
        let material = match (review, &attempt) {
            (false, _) => None,
            (true, Some(turn)) => Some(self.review_material(&project, &candidate, turn)?),
            (true, None) => return Err(refuse("review_not_ready", format!("\"{}\" has not worked yet: there is no version to review.", candidate.title))),
        };
        let instructions = match &material {
            Some(material) => crate::verify::reviewer_prompt(&task, &expected, material, |answer| self.ports.wrap_untrusted("the agent whose work this is", answer)),
            None => text::verifier_prompt(&task, &expected),
        };
        if instructions.chars().count() > INSTRUCTIONS_MAX {
            return Err(MissionsError::invalid("verifier_task_too_long", format!(
                "\"{}\"'s task and messages are longer than an agent's instructions can be ({INSTRUCTIONS_MAX} characters), so a verifier cannot get all of it.",
                candidate.title
            )));
        }
        // D2.2: in a repository its own checkout, from where the candidate
        // started; without one the project folder, said on the evidence.
        // The repository is the candidate's own: a project folder can hold several.
        let repo = project.settings.agent_repos.get(&candidate.agent_id).cloned();
        let isolated = project.settings.local_access && matches!(self.ports.repo_choice(&self.for_agent(&project, &candidate.agent_id)), RepoChoice::Repo { .. });
        if !isolated && material.as_ref().is_some_and(|m| m["commit"].is_string()) {
            return Err(refuse("review_no_copy", format!("\"{}\"'s version cannot be put in a reviewer's own copy: the app cannot tell which repository it is in.", candidate.title)));
        }
        // A reviewer starts on the very version it reviews; one that is only
        // in the project folder is read there.
        let isolated = isolated && material.as_ref().is_none_or(|m| m["commit"].is_string());
        let start_point = material.as_ref().and_then(|m| m["commit"].as_str())
            .or_else(|| project.settings.agent_merges.get(&candidate.agent_id).and_then(|m| m["base"]["sha"].as_str()))
            .unwrap_or("HEAD")
            .to_owned();
        let record = json!({
            "of": candidate.agent_id,
            "readOnly": read_only,
            "mode": if review { REVIEW } else { BLIND },
            // The answer itself is in the prompt and in its turn.
            "material": material.map(|mut m| { m.as_object_mut().map(|m| m.remove("answer")); m }),
            "candidateRunId": attempt.as_ref().map(|t| t.run_id.as_str()),
            "candidateTurnNo": attempt.as_ref().map(|t| t.turn_no),
            "requirementRev": candidate.requirement_rev,
            // F10: which verdicts it came after (`refuse_weaker_proof`).
            "afterCheck": self.store.agent_checks(workspace_id, &candidate.agent_id)?.last().map(|c| c.id),
            "model": chosen,
            "candidateModel": candidate_model,
            "startPoint": if isolated { json!(start_point) } else { Value::Null },
            "sharedFolder": !isolated,
            "callId": call_id,
        });
        let key = id.clone();
        self.store.update_project(workspace_id, move |p| {
            p.settings.verifiers.entry(key).or_insert(record);
            Ok(())
        })?;
        let title: String = candidate.title.chars().take(TITLE_MAX).collect();
        let started = self.start_agents_with_models(workspace_id, call_id, run_id, vec![crate::models::AgentSpec { index: 0, title, instructions, target: Some(target), isolated, repo: repo.filter(|_| isolated), ..Default::default() }]);
        match started {
            Ok(mut agents) if !agents.is_empty() => Ok(agents.remove(0)),
            other => {
                if !matches!(self.store.agent(&id), Ok(Some(_))) {
                    let unborn = id.clone();
                    let _ = self.store.update_project(workspace_id, move |p| {
                        p.settings.verifiers.remove(&unborn);
                        Ok(())
                    });
                }
                other.and_then(|_| Err(MissionsError::conflict("missions_start_failed", "The verifier could not be started.")))
            }
        }
    }

    /// D2.5–D2.8 (`missions_verify_agent`, check kind `cross`): the
    /// candidate's result and its verifier's, compared. Equal (or within the
    /// tolerance for numbers): the evidence says "agreement between two
    /// models", never "correct", with both values, models and runs. Anything
    /// else is refused and nothing is recorded.
    pub(crate) fn cross_compare(&self, project: &Project, agent: &Agent, check: &CheckArg) -> MissionsResult<Map<String, Value>> {
        let Pair { record, verifier, candidate_turn, verifier_turn } = self.verifier_pair(project, agent, check, BLIND)?;
        let missing = |who: &Agent| MissionsError::invalid("result_missing", format!(
            "\"{}\" gave no result in its report (the codevalanche-report block with result): there is nothing to compare.", who.title
        ));
        // Compare the values read with these identities, even if a newer
        // turn arrives while the engine lock is released for verification.
        let result = |turn: &crate::turns::TurnRecord| turn.report.as_ref()
            .and_then(|r| r["result"].as_str()).map(str::to_owned);
        let candidate_result = result(&candidate_turn).ok_or_else(|| missing(agent))?;
        let verifier_result = result(&verifier_turn).ok_or_else(|| missing(&verifier))?;
        compare_results(&candidate_result, &verifier_result, check.compare, check.tolerance).map_err(|refusal| match refusal {
            CompareRefusal::ResultsDiffer { reported, observed } => MissionsError::invalid("results_differ", format!(
                "The two models disagree: \"{}\" says {reported:?}, its verifier on another model says {observed:?}. Nothing was marked passed.", agent.title
            )),
            other => other.into_error(),
        })?;
        let mut out = Map::new();
        out.insert("verifier".into(), json!(verifier.agent_id));
        out.insert("candidateModel".into(), record["candidateModel"].clone());
        out.insert("verifierModel".into(), record["model"].clone());
        out.insert("candidateRunId".into(), json!(candidate_turn.run_id));
        out.insert("verifierRunId".into(), json!(verifier_turn.run_id));
        out.insert("candidateResult".into(), json!(candidate_result.trim()));
        out.insert("verifierResult".into(), json!(verifier_result.trim()));
        out.insert("sharedFolder".into(), record["sharedFolder"].clone());
        Ok(out)
    }

    /// The verifier named by `check`, started for `agent` in `mode`, with both
    /// answers; refused when either is not there or belongs to an older request or attempt.
    pub(crate) fn verifier_pair(&self, project: &Project, agent: &Agent, check: &CheckArg, mode: &str) -> MissionsResult<Pair> {
        let ws = &project.workspace_id;
        let Some(reference) = check.verifier.as_deref() else {
            return Err(MissionsError::invalid("verifier_missing", "Give check.verifier: the id of the verifier you started with missions_start_verifier for this agent."));
        };
        let verifier = self.resolve(ws, reference)?;
        let record = verifier_of(project, &verifier.agent_id)
            .filter(|r| r["of"] == agent.agent_id.as_str() && (r["mode"] == REVIEW) == (mode == REVIEW))
            .ok_or_else(|| MissionsError::invalid("not_its_verifier", format!(
                "\"{}\" is not a verifier of \"{}\". Start one with missions_start_verifier (review=true for the check kind review) and use it.", verifier.title, agent.title
            )))?;
        // D2.7: the agent got a new message after its verifier started.
        if record["requirementRev"].as_u64() != Some(agent.requirement_rev) {
            return Err(MissionsError::invalid("verifier_outdated", format!(
                "\"{}\" got a new message after its verifier started, so the verifier answered an older request. Start a new verifier.", agent.title
            )));
        }
        let ended = |a: &Agent| -> MissionsResult<Option<crate::turns::TurnRecord>> {
            Ok(self.store.agent_turns(ws, &a.agent_id)?.into_iter().rev().find(|t| t.ended_at_ms.is_some()))
        };
        let candidate_turn = ended(agent)?;
        // A retry can keep the same requirement. Its answer cannot inherit
        // a comparison requested for the previous run. A verifier started
        // before any candidate turn can only cover the very first turn.
        if candidate_turn.as_ref().is_some_and(|turn| {
            match record["candidateRunId"].as_str() {
                Some(run) => run != turn.run_id || record["candidateTurnNo"] != turn.turn_no,
                None => turn.turn_no != 1,
            }
        }) {
            return Err(MissionsError::invalid("verifier_outdated",
                "The agent has a newer attempt. Start a verifier for that attempt."));
        }
        let verifier_turn = ended(&verifier)?;
        let finished = matches!(verifier.state, AgentState::Idle | AgentState::Done)
            && verifier_turn.as_ref().is_some_and(|t| t.end == Some(crate::turns::TurnEnd::Finished)
                && !matches!(t.report.as_ref().and_then(|r| r["status"].as_str()), Some("partial" | "blocked")));
        if !finished {
            return Err(MissionsError::invalid("verifier_not_done", format!(
                "The verifier \"{}\" has not finished its answer (it is {}). Compare when it has.", verifier.title, verifier.state.as_str()
            )));
        }
        let none = |who: &Agent| MissionsError::invalid("result_missing", format!("\"{}\" has no finished answer.", who.title));
        Ok(Pair {
            record: record.clone(),
            candidate_turn: candidate_turn.ok_or_else(|| none(agent))?,
            verifier_turn: verifier_turn.ok_or_else(|| none(&verifier))?,
            verifier,
        })
    }

    /// SOL-G P14 (integrator, 15 Nov 2026): a `passed` whose test count
    /// (`tests`) differs from the number the agent reported as its result
    /// is refused, naming both: the Coordinator's word never overrides the
    /// agent's report. A result that is not a number is not compared.
    pub(crate) fn refuse_claimed_count(&self, workspace_id: &str, agent: &Agent, tests: Option<u64>) -> MissionsResult<()> {
        let Some(claimed) = tests else { return Ok(()) };
        // Only a count of tests the agent itself gave is compared: the `passed`
        // number of an entry in its report's `tests` list (RV3 D2 F1). Its
        // `result` is the task's answer (42 invoices), never a test count.
        let counts = self.reported_test_counts(workspace_id, &agent.agent_id)?;
        if counts.is_empty() {
            return Ok(());
        }
        // A report is model input. A sum beyond u64 must not panic the
        // engine in debug mode or wrap into an accepted count in release.
        let total: u128 = counts.iter().copied().map(u128::from).sum();
        if counts.contains(&claimed) || u128::from(claimed) == total {
            return Ok(());
        }
        Err(MissionsError::invalid("results_differ", format!(
            "\"{}\" reported {total} passed tests in its report, but this check says {claimed}. Nothing was marked passed: say the count the agent reported, or check it again.",
            agent.title
        )))
    }

    /// The `passed` numbers in the `tests` list of the agent's last ended
    /// turn's report; a plain command line carries none.
    fn reported_test_counts(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Vec<u64>> {
        let turns = self.store.agent_turns(workspace_id, agent_id)?;
        let last = turns.iter().rev().find(|t| t.ended_at_ms.is_some());
        let Some(list) = last.and_then(|t| t.report.as_ref()).and_then(|r| r["tests"].as_array()) else { return Ok(vec![]) };
        Ok(list.iter().filter_map(|entry| entry.get("passed").and_then(Value::as_u64)).collect())
    }

    /// The commit a verifier's own checkout starts from (D2.2); `None` for
    /// any other agent, whose checkout starts at the branch's head.
    pub(crate) fn checkout_start_point(&self, project: &Project, agent_id: &str) -> Option<String> {
        verifier_of(project, agent_id)?["startPoint"].as_str().map(str::to_owned)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn n10_d2_one_model_on_two_connections_is_one_model() {
        assert_eq!(model_name("claude:claude-sonnet-5-5"), model_name("anthropic/Claude-Sonnet-5-5"));
        assert_ne!(model_name("claude:claude-sonnet-5-5"), model_name("codex:gpt-6-luna"));
    }

    #[test]
    fn n10_d2_the_result_is_taken_out_only_as_a_whole_word() {
        assert_eq!(hide_result("You said 639, recount.", "639"), "You said […], recount.");
        assert_eq!(hide_result("File 16390 and 6391 stay.", "639"), "File 16390 and 6391 stay.");
        assert_eq!(hide_result("Count the 3 folders.", "3"), "Count the 3 folders.", "too short to look for");
    }
}
