//! N11, 23 Dec 2026: what was decided on an agent's question or approval just
//! before its turn was cut off. The run's journal keeps the answer; the agent
//! may never have had it, and used to ask the same again after the decision
//! was closed for the owner. Its next turn is told the answer until one of its
//! turns shows that it had it.

use serde_json::Value;

use crate::context_use::lines_of;
use crate::model::Agent;
use crate::turns::TurnEnd;
use crate::{Missions, MissionsResult};

pub(crate) const OWED: &str = "This is the app's own record of what was decided on your earlier questions; your turn ended before you showed that you had it. \
Do not ask the same again. Your own words are in quotes:";

/// Who answered a question, kept because the journal does not say it.
pub(crate) fn coordinator_answer_key(run: &str, request: &str) -> String {
    format!("coordinator-answer:{run}:{request}")
}

/// The model said or did something in this event, so it had read what came before.
fn at_work(event: &Value) -> bool {
    event["kind"] == "run.finished"
        || lines_of(event).into_iter().filter_map(|line| serde_json::from_str::<Value>(line).ok()).any(|frame| {
            let raw = if frame["schema"] == "codevalanche.harness_semantic_event.v1" { &frame["raw"] } else { &frame };
            let kind = raw["type"].as_str().unwrap_or_default();
            if frame["format"] == "codevalanche.assistant_delta.v1" {
                return frame["text"].as_str().is_some_and(|text| !text.is_empty());
            }
            // A CLI gives a made-up name to a line it wrote itself ("<synthetic>").
            (kind == "assistant" && raw["parent_tool_use_id"].is_null() && !raw["message"]["model"].as_str().is_some_and(|m| m.starts_with('<')))
                || (kind.starts_with("item") && raw["item"]["type"].as_str().is_some_and(|item| !matches!(item, "userMessage" | "user_message" | "error")))
        })
}

/// The tool that asked gave its result back to the model.
fn result_of(event: &Value, request: &str) -> bool {
    lines_of(event).into_iter().filter(|line| line.contains(request)).filter_map(|line| serde_json::from_str::<Value>(line).ok()).any(|raw| {
        raw["type"] == "user" && raw["message"]["content"].as_array().into_iter().flatten().any(|part| part["type"] == "tool_result" && part["tool_use_id"] == request)
    })
}

fn quoted(text: &str) -> String {
    Value::from(crate::text::bound(text, 2_000)).to_string()
}

/// The answer to one question in the words of its card.
fn chosen(question: &Value, answer: &Value) -> Option<String> {
    let label = |id: &Value| {
        let option = question["options"].as_array().into_iter().flatten().find(|o| o["id"] == *id);
        option.and_then(|o| o["label"].as_str()).or(id.as_str()).map(str::to_owned)
    };
    let mut said: Vec<String> = answer["selectedOptionIds"].as_array().into_iter().flatten().filter_map(label).collect();
    said.extend(answer["freeText"].as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned));
    (!said.is_empty()).then(|| said.join("; "))
}

impl Missions {
    /// The answers of the agent's last turns that nothing shows it had, oldest
    /// first. A turn that never got to work leaves its own prompt unread too,
    /// so what the turns before it owed is still owed.
    pub(crate) fn owed_answers(&self, agent: &Agent) -> MissionsResult<Option<String>> {
        let Some(last) = agent.run_id.as_deref().filter(|run| !run.is_empty()) else { return Ok(None) };
        if self.store.turn_of_run(last)?.is_some_and(|turn| turn.end == Some(TurnEnd::Finished)) {
            return Ok(None);
        }
        let (mut owed, worked) = self.owed_by(agent, last)?;
        if !worked {
            let turns = self.store.agent_turns(&agent.workspace_id, &agent.agent_id)?;
            let at = turns.iter().position(|turn| turn.run_id == last).unwrap_or(0);
            for turn in turns[..at].iter().rev().take_while(|turn| turn.end != Some(TurnEnd::Finished)) {
                let (earlier, worked) = self.owed_by(agent, &turn.run_id)?;
                owed.splice(0..0, earlier);
                if worked {
                    break;
                }
            }
        }
        Ok((!owed.is_empty()).then(|| format!("{OWED}\n{}", owed.join("\n"))))
    }

    /// What one run still owes the agent, and whether the agent worked in it.
    fn owed_by(&self, agent: &Agent, run: &str) -> MissionsResult<(Vec<String>, bool)> {
        let events = self.ports.run_events(run).unwrap_or_default();
        let worked = events.iter().rposition(at_work);
        let mut owed = vec![];
        for (at, event) in events.iter().enumerate().skip(worked.map_or(0, |at| at + 1)) {
            let (kind, payload) = (event["kind"].as_str().unwrap_or_default(), &event["payload"]);
            let asked = |kind: &str, id: &str| events[..at].iter().rev().find(|e| e["kind"] == kind && e["payload"][id] == payload[id]).map(|e| &e["payload"]);
            if kind == "user_question.answered" {
                let request = payload["requestId"].as_str().unwrap_or_default();
                // A form was its server's question, and that server asks again.
                let Some(asked) = asked("user_question.requested", "requestId").filter(|asked| !asked["elicitation"].is_object()) else { continue };
                if events[at..].iter().any(|e| result_of(e, request)) {
                    continue;
                }
                let by = self.store.watch_value(&agent.workspace_id, &coordinator_answer_key(run, request))?.filter(|v| !v.is_empty());
                let who = if by.is_some() { "The coordinator" } else { "The owner" };
                for question in asked["questions"].as_array().into_iter().flatten() {
                    let Some(answer) = question["id"].as_str().and_then(|id| chosen(question, &payload["answers"][id])) else { continue };
                    let prompt = quoted(question["prompt"].as_str().unwrap_or_default());
                    owed.push(format!("- You asked: {prompt} {who} answered: {}", Value::from(answer)));
                }
            } else if matches!(kind, "approval.granted" | "approval.batched" | "approval.rejected") {
                let Some(asked) = asked("approval.requested", "approvalId").filter(|asked| asked["nativeRequest"].is_object()) else { continue };
                let id = payload["approvalId"].as_str().unwrap_or_default();
                if matches!(crate::views::request_end(&events, id), Some("withdrawn" | "expired")) {
                    continue;
                }
                let native = &asked["nativeRequest"];
                let what = ["commandPreview", "title", "method"].iter().find_map(|key| native[*key].as_str().filter(|text| !text.is_empty())).unwrap_or_default();
                let what = quoted(&self.ports.redact(what));
                owed.push(if kind == "approval.rejected" {
                    let why = payload["reason"].as_str().map(str::trim).filter(|why| !why.is_empty());
                    let why = why.map(|why| format!(" and said: {}", Value::from(why))).unwrap_or_default();
                    format!("- You asked to do this: {what} The owner refused it{why}. Do not do it.")
                } else {
                    format!("- You asked to do this: {what} The owner allowed it that time. This is a record, not a permission: check first whether it was already done; if it still has to be done, your tool asks as usual.")
                });
            }
        }
        Ok((owed, worked.is_some()))
    }
}
