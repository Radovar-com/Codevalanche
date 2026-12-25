//! An Allow / Deny nobody waits for continues the conversation
//! (`lib/desktop/codevalancheDesktopUnwaitedApprovalResume.ts`, 1.1.17 b6e81ca35).
//!
//! An answer to a native request whose agent is gone (the app restarted, the
//! harness process ended, the turn ended before the answer was delivered) used
//! to stop at `native_approval_expired` / `native_approval_not_delivered` and the
//! run sat interrupted until the person typed again. Now the answer is CARRIED
//! the way the interrupted run's own Continue is (`recover.rs`): a new turn in
//! the same conversation, same model, harness and permission, whose prompt is
//! the person's answer. Nothing is executed on the answer's behalf: the agent
//! asks again with a live waiter, or takes another way.
//!
//! Only a run that can carry Continue gets one (interrupted, a native harness
//! turn); a run the person stopped, or one that ended otherwise, keeps its end
//! and the caller answers with the plain refusal. A second click joins the same
//! hand-off, so one answer starts one turn.
use super::service::RunsService;
use crate::{
    projection::{js_trim, text},
    runtime::controls::current_approval_request,
    AgentContext, AgentResult,
};
use serde_json::Value;

/// `CODEVALANCHE_AGENT_EXPIRED_NATIVE_REQUEST_REASON`: why the run owner declined a
/// request whose process was gone. Journals written before the native
/// reconciliation used Node's words carry the restart code instead; both are an
/// expiry, never a person's answer.
const EXPIRED_REASONS: [&str; 2] = [
    "Native request expired because its runtime restarted.",
    "external_agent_interrupted_by_runtime_restart",
];
pub(super) const PROMPT_MAX_UNITS: usize = 200;
pub(super) const ACTION_MAX_UNITS: usize = 100;
/// `studio.recovery.allowedPrompt` / `declinedPrompt` in the English bundle: what
/// a caller that sent no sentence of its own gets.
const ALLOWED_PROMPT: &str = "I allowed this request ({action}). Continue where you left off.";
const DECLINED_PROMPT: &str =
    "I declined this request ({action}). Do not do it; continue another way.";

/// What became of an answer nobody waits for any more.
pub(super) enum LateAnswer {
    /// The run of the new turn that carries it.
    Carried(String),
    /// Kept on its run: the same turn asked something else, still not answered, and one
    /// new turn carries every answer.
    Kept,
    /// Refused: the question is closed, its turn went on with other words.
    AlreadyAnswered,
}

impl RunsService {
    /// Gives an answer that waited its turn (`runtime/answer_turn.rs`): to the agent that
    /// still stands, or, when it is gone, into the one new turn a late answer gets. An
    /// error means nothing was tried; the answer is asked for again later.
    pub fn hand_over_answer(&self, ctx: &AgentContext, id: &str, answer: &Value, live: bool) -> AgentResult<()> {
        self.runtime.store.read_run(id)?;
        if live && self.runtime.deliver_answer(ctx, id, answer).is_ok() {
            return Ok(());
        }
        let body = &answer["body"];
        let carried = match text(&answer["kind"]) {
            "approval" => self.resume_after_unwaited_approval(ctx, id, body, body["grant"] == "deny", true).is_some(),
            "question" => self.resume_after_unwaited_question(ctx, id, body).is_some(),
            _ => true,
        };
        if !carried {
            crate::runtime::run_trace::trace(id, "kept_answer_not_carried", serde_json::json!({"live": live}));
        }
        Ok(())
    }
    /// Whether this approval was asked of a native agent (a request a harness or
    /// tool put to the person), which only that agent can receive the answer to.
    pub(super) fn asked_natively(&self, id: &str, approval: &str) -> bool {
        self.runtime.store.read_run(id).is_ok_and(|events| {
            events
                .iter()
                .any(|e| e["kind"] == "approval.requested" && e["payload"]["approvalId"] == approval && e["payload"]["nativeRequest"].is_object())
        })
    }
    /// The new turn that carries a late answer, or `None` where the answer must
    /// be refused as before (no way to carry it, the run was stopped or ended
    /// otherwise, the conversation is gone, the answer was already given).
    pub(super) fn resume_after_unwaited_approval(
        &self,
        ctx: &AgentContext,
        id: &str,
        body: &Value,
        deny: bool,
        answered_here: bool,
    ) -> Option<String> {
        let ports = self.recovery.as_deref()?;
        let _ = self.runtime.reconcile(ctx, id);
        let events = self.runtime.store.read_run(id).ok()?;
        let approval = text(&body["approvalId"]);
        let (request_index, requested) = current_approval_request(&events, body).ok()?;
        let native = &requested["payload"]["nativeRequest"];
        if !native.is_object() {
            return None;
        }
        let handed_off = events.iter().any(|e| {
            e["kind"] == "run.recovery.decision" && e["payload"]["handoffRunId"].is_string()
        });
        let answered_before = !answered_here
            && events[request_index + 1..].iter().any(|e| {
                if e["payload"]["approvalId"] != approval {
                    return false;
                }
                match text(&e["kind"]) {
                    "approval.granted" | "approval.batched" => true,
                    "approval.rejected" => {
                        !EXPIRED_REASONS.contains(&text(&e["payload"]["reason"]))
                    }
                    _ => false,
                }
            });
        if answered_before && !handed_off {
            return None;
        }
        let prompt =
            resume_prompt(&body["resumePrompt"]).unwrap_or_else(|| unwaited_prompt(deny, native));
        self.carry_continue(ports, ctx, id, &prompt, false)
    }

    /// f67 (pas 2, lot 3, 20 Nov 2026): the person's answer to the agent's own
    /// question, given after nothing waits for it any more (the app restarted,
    /// the turn ended), continues the conversation the way a late Allow / Deny
    /// does: one new turn whose words are the opening line the Studio sent (in
    /// the person's language) and the answers as the card took them. `None`
    /// where it must be refused as before: no such question, a form (its
    /// server, not the agent, waited for it), answers the card does not allow,
    /// one answered already, or a run that cannot carry Continue.
    pub(super) fn resume_after_unwaited_question(&self, ctx: &AgentContext, id: &str, body: &Value) -> Option<LateAnswer> {
        let ports = self.recovery.as_deref()?;
        let _ = self.runtime.reconcile(ctx, id);
        let events = self.runtime.store.read_run(id).ok()?;
        let request = text(&body["requestId"]);
        let asked = events.iter().rev().find(|e| e["kind"] == "user_question.requested" && e["payload"]["requestId"] == request)?;
        let questions = &asked["payload"]["questions"];
        if asked["payload"]["elicitation"].is_object() || !codevalanche_agent_control::questions::valid_answers(questions, &body["answers"]) {
            return None;
        }
        let handed_to = events.iter().rev().filter(|e| e["kind"] == "run.recovery.decision").find_map(|e| e["payload"]["handoffRunId"].as_str());
        let handed_off = handed_to.is_some();
        // The second click of one answer joins the turn that carries it. Another
        // answer reaches nobody: it is refused, never taken in silence.
        if let Some(carried) = handed_to.and_then(|next| self.words_of(next)) {
            let answer = serde_json::json!({"requestId": request, "questions": questions, "answers": body["answers"]});
            let words = codevalanche_agent_control::questions::answer_text(&answer, "ask_user_question").ok()?;
            // Whole lines: a shorter answer is not the longer one it begins.
            if !format!("\n{carried}\n").contains(&format!("\n{words}\n")) {
                return Some(LateAnswer::AlreadyAnswered);
            }
        }
        // SOL-24n 0008: an answer recorded and then cut by a restart before its
        // turn went on (no resume started) never reached the agent; it is carried.
        let cut_at = events.iter().rposition(|e| {
            e["kind"] == "tool.failed" && e["payload"]["error"]["code"] == "external_agent_interrupted_by_runtime_restart"
        });
        let answered_before = events.iter().enumerate().any(|(at, e)| {
            e["payload"]["requestId"] == request
                && match text(&e["kind"]) {
                    "user_question.resume_started" => true,
                    "user_question.answered" => cut_at.is_none_or(|cut| at > cut),
                    _ => false,
                }
        });
        if answered_before && !handed_off {
            return None;
        }
        let state = self.runtime.state(ctx, id).ok()?;
        let mut open = crate::kernel::open_questions(state.logic_view());
        if open.iter().any(|q| q["requestId"] != request && q["status"] == "waiting" && !q["elicitation"].is_object()) {
            // One the agent took back, or whose answer it refused, is not kept: nobody will read it.
            let asked = open.iter().find(|q| q["requestId"] == request)?;
            if asked["status"] == "waiting" {
                self.runtime.record_question_answer(ctx, id, body).ok()?;
            }
            return Some(LateAnswer::Kept);
        }
        open.retain(|q| q["requestId"] != request && q["status"] == "answered");
        open.sort_by_key(|q| events.iter().position(|e| e["kind"] == "user_question.requested" && e["payload"]["requestId"] == q["requestId"]));
        open.push(serde_json::json!({"requestId": request, "questions": questions, "answers": body["answers"]}));
        let mut prompt = resume_prompt(&body["resumePrompt"]).unwrap_or_else(|| ANSWERED_PROMPT.to_owned());
        for question in &open {
            prompt.push('\n');
            prompt.push_str(&codevalanche_agent_control::questions::answer_text(question, "ask_user_question").ok()?);
        }
        self.carry_continue(ports, ctx, id, &prompt, true).map(LateAnswer::Carried)
    }

    /// The words a run was started with, or `None` while it has no model call yet.
    fn words_of(&self, run: &str) -> Option<String> {
        let events = self.runtime.store.read_run(run).ok()?;
        let call = events.iter().find(|e| e["kind"] == "tool.requested" && e["payload"]["capabilityId"] == "external_agent.run")?;
        let input = &call["payload"]["input"];
        Some(format!("{}\n{}", text(&input["displayPrompt"]), text(&input["prompt"])))
    }
}

/// `studio.recovery.answeredPrompt` in the English bundle: the opening line a
/// carried answer gets when the caller sent none of its own.
const ANSWERED_PROMPT: &str =
    "These are my answers to your question. Continue where you left off. My earlier instructions still apply.";

/// The Studio's own sentence, in the person's language, when it is one line of at
/// most 200 characters.
fn resume_prompt(value: &Value) -> Option<String> {
    let trimmed = js_trim(value.as_str()?);
    (!trimmed.is_empty()
        && trimmed.encode_utf16().count() <= PROMPT_MAX_UNITS
        && !trimmed.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}'))
    .then(|| trimmed.to_owned())
}

/// `buildCodevalancheDesktopUnwaitedApprovalPrompt`.
pub fn unwaited_prompt(deny: bool, native: &Value) -> String {
    let title = native["title"].as_str().unwrap_or("");
    let preview = native["commandPreview"].as_str().unwrap_or("");
    let method = native["method"].as_str().unwrap_or("");
    let joined = [title, preview]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(": ");
    let action = shorten_action(if joined.is_empty() { method } else { &joined });
    js_replace_once(
        if deny {
            DECLINED_PROMPT
        } else {
            ALLOWED_PROMPT
        },
        "{action}",
        &action,
    )
}

/// One line, at most 100 characters: the action as the answer names it.
fn shorten_action(value: &str) -> String {
    let mut line = String::new();
    let mut gap = false;
    for c in value.chars() {
        if c <= '\u{1f}' || c == '\u{7f}' || c.is_whitespace() {
            gap = true;
            continue;
        }
        if gap && !line.is_empty() {
            line.push(' ');
        }
        gap = false;
        line.push(c);
    }
    let units = line.encode_utf16().collect::<Vec<_>>();
    if units.len() > ACTION_MAX_UNITS {
        format!(
            "{}…",
            String::from_utf16_lossy(&units[..ACTION_MAX_UNITS - 1])
        )
    } else {
        line
    }
}

/// `String.prototype.replace(string, string)`: the replacement's `$$`, `` $` ``,
/// `$'` and `$&` are patterns there, so a command containing them reads as the
/// incumbent's sentence does.
fn js_replace_once(template: &str, pattern: &str, replacement: &str) -> String {
    let Some(at) = template.find(pattern) else {
        return template.to_owned();
    };
    let (before, after) = (&template[..at], &template[at + pattern.len()..]);
    let mut out = String::from(before);
    let mut chars = replacement.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        match chars.peek() {
            Some('$') => {
                chars.next();
                out.push('$')
            }
            Some('&') => {
                chars.next();
                out.push_str(pattern)
            }
            Some('`') => {
                chars.next();
                out.push_str(before)
            }
            Some('\'') => {
                chars.next();
                out.push_str(after)
            }
            _ => out.push('$'),
        }
    }
    out.push_str(after);
    out
}

#[test]
fn approval_resume_prompt_applies_the_declared_limit_after_trim() {
    let pair = "\u{1f642}";
    let full = pair.repeat(PROMPT_MAX_UNITS / 2);
    let prompt = |s: &str| resume_prompt(&Value::String(s.into()));
    assert_eq!(prompt(&format!("\u{feff}{full}\u{3000}")), Some(full.clone()));
    assert_eq!(prompt(&format!("{full}x")), None);
    for bad in [" ", "a\nb", "\u{feff}", "a\u{7f}b"] {
        assert_eq!(prompt(bad), None);
    }
}
