//! A single-use Studio decision. There is deliberately no question event,
//! answer record, durable grant, secret lookup or generic MCP handler.
mod transport;

use super::agents_tools_approvals::runtime_for;
use crate::{commands::ShellState, host_bridge::authorize_studio_caller};
use codevalanche_agent_runtime::{
    ports::ModelChoice,
    runtime::{NativeToolRequest, RunScope},
    AgentContext,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver, RecvTimeoutError, SyncSender},
    Mutex,
};
use std::time::{Duration, Instant};
use tauri::{
    ipc::{InvokeBody, Request},
    State, WebviewWindow,
};
use zeroize::Zeroizing;

pub(super) use codevalanche_agent_runtime::runtime::secret_once::REQUEST_HTTPS_ONCE as TOOL;

pub(super) fn schema() -> Value {
    json!({
        "type":"function", "name": TOOL, "deferLoading":false,
        "description":"Ask the user to authorize one HTTPS GET with a private Bearer credential. The engine returns only success or failure. Never ask for a credential in chat. Supply a public canonical URL with path and a short plain-text purpose.",
        "inputSchema":{"type":"object","additionalProperties":false,
          "properties":{"url":{"type":"string","maxLength":2048},"purpose":{"type":"string","maxLength":180}},
          "required":["url","purpose"]}
    })
}

#[derive(Deserialize, PartialEq, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Subject {
    tenant_id: String,
    user_id: String,
    workspace_id: String,
    conversation_id: String,
    run_id: String,
}

struct Prompt {
    subject: Subject,
    agent: String,
    purpose: String,
    url: String,
    request_id: String,
}

impl Prompt {
    fn new(subject: Subject, agent: String, args: &Value) -> Option<Self> {
        if args.as_object()?.len() != 2 {
            return None;
        }
        let purpose = args.get("purpose")?.as_str()?.trim();
        if purpose.is_empty()
            || purpose.chars().count() > 180
            || purpose.chars().any(|c| {
                c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            })
        {
            return None;
        }
        let url = transport::destination(args.get("url")?.as_str()?)?;
        Some(Self {
            subject,
            agent,
            purpose: purpose.to_owned(),
            url,
            request_id: uuid::Uuid::new_v4().to_string(),
        })
    }

    fn card(&self, status: &str) -> Value {
        let s = &self.subject;
        json!({"tenantId":s.tenant_id,"userId":s.user_id,"workspaceId":s.workspace_id,
            "conversationId":s.conversation_id,"runId":s.run_id,"agent":self.agent,
            "requestId":self.request_id,"url":self.url,"purpose":self.purpose,"status":status})
    }
}

// Secret bytes have no Debug, Serialize or Clone implementation.
struct OneUse(Zeroizing<Vec<u8>>);
type Reply = Option<OneUse>;
struct Slot {
    subject: Subject,
    card: Value,
    answer: Option<SyncSender<Reply>>,
    created: Instant,
}
const MAX_WAIT: Duration = Duration::from_secs(300);
struct Desk {
    closed: AtomicBool,
    slots: Mutex<Vec<Slot>>,
}
static DESK: Desk = Desk::new();

impl Desk {
    const fn new() -> Self {
        Self {
            closed: AtomicBool::new(false),
            slots: Mutex::new(Vec::new()),
        }
    }

    fn open(&self, p: &Prompt) -> Option<Receiver<Reply>> {
        let mut slots = self.slots.lock().ok()?;
        if self.closed.load(Ordering::Acquire)
            || slots
                .iter()
                .any(|s| s.subject.run_id == p.subject.run_id && s.answer.is_some())
        {
            return None;
        }
        slots.retain(|s| s.subject.run_id != p.subject.run_id);
        let (tx, rx) = mpsc::sync_channel(1);
        slots.push(Slot {
            subject: p.subject.clone(),
            card: p.card("waiting"),
            answer: Some(tx),
            created: Instant::now(),
        });
        Some(rx)
    }

    fn read(&self, subject: &Subject) -> Option<Value> {
        self.slots
            .lock()
            .ok()?
            .iter()
            .find(|s| {
                &s.subject == subject && (s.answer.is_none() || s.created.elapsed() < MAX_WAIT)
            })
            .map(|s| s.card.clone())
    }

    fn answer(&self, frame: &[u8]) -> bool {
        let Some((card, bytes)) = parse(frame) else {
            return false;
        };
        let Ok(mut slots) = self.slots.lock() else {
            return false;
        };
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        let Some(slot) = slots
            .iter_mut()
            .find(|s| s.card == card && s.created.elapsed() < MAX_WAIT)
        else {
            return false;
        };
        let Some(tx) = slot.answer.take() else {
            return false;
        };
        let reply = (!bytes.is_empty()).then(|| OneUse(Zeroizing::new(bytes.to_vec())));
        let accepted = tx.try_send(reply).is_ok();
        slot.card["status"] = json!(if accepted && !bytes.is_empty() {
            "allowed"
        } else {
            "declined"
        });
        accepted
    }

    fn alive(&self, p: &Prompt) -> bool {
        !self.closed.load(Ordering::Acquire)
            && self.slots.lock().is_ok_and(|slots| {
                slots
                    .iter()
                    .any(|s| s.card["requestId"] == p.request_id && s.created.elapsed() < MAX_WAIT)
            })
    }

    fn forget(&self, run: &str) {
        if let Ok(mut all) = self.slots.lock() {
            all.retain(|s| s.subject.run_id != run);
        }
    }

    fn shutdown(&self) {
        self.closed.store(true, Ordering::Release);
        if let Ok(mut all) = self.slots.lock() {
            all.clear();
        }
    }
}

fn parse(frame: &[u8]) -> Option<(Value, &[u8])> {
    let len = u32::from_be_bytes(frame.get(..4)?.try_into().ok()?) as usize;
    if len > 16_384 {
        return None;
    }
    let bytes = frame.get(4 + len..)?;
    if bytes.len() > 4096 || !bytes.iter().all(u8::is_ascii_graphic) {
        return None;
    }
    let card: Value = serde_json::from_slice(frame.get(4..4 + len)?).ok()?;
    (card["status"] == "waiting").then_some((card, bytes))
}

pub(crate) fn shutdown() {
    DESK.shutdown();
}
pub(super) fn finished(run: &str) {
    DESK.forget(run);
}

#[tauri::command]
pub(crate) fn studio_custody_pending(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    scope: Subject,
) -> Option<Value> {
    authorize_studio_caller(&window, &shell).ok()?;
    let runtime = runtime_for(&scope.run_id)?;
    if !runtime.run_executing(&scope.run_id) {
        return None;
    }
    DESK.read(&scope)
}

#[tauri::command]
pub(crate) fn studio_custody_answer(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    request: Request<'_>,
) -> bool {
    if authorize_studio_caller(&window, &shell).is_err() {
        return false;
    }
    let InvokeBody::Raw(frame) = request.body() else {
        return false;
    };
    let Some((card, _)) = parse(frame) else {
        return false;
    };
    let Some(run) = card["runId"].as_str() else {
        return false;
    };
    runtime_for(run).is_some_and(|rt| rt.run_executing(run) && !rt.stop_requested(run))
        && DESK.answer(frame)
}

// Never forward a server string, headers, redirects, provider error or body,
// even when the response is an encoded or partial echo of the credential.
fn result(ok: bool) -> Value {
    let message = if ok {
        "HTTPS request succeeded. [redacted]"
    } else {
        "HTTPS request not completed. [redacted]"
    };
    json!({"success":ok,"contentItems":[{"type":"inputText","text":message}]})
}

fn request_once(
    desk: &Desk,
    prompt: &Prompt,
    active: &dyn Fn() -> bool,
    authorize: &dyn Fn() -> bool,
    send: impl FnOnce(&str, &mut [u8], &dyn Fn() -> bool) -> bool,
) -> bool {
    if !active() || !authorize() {
        return false;
    }
    let Some(rx) = desk.open(prompt) else {
        return false;
    };
    let live = || active() && desk.alive(prompt);
    let response = loop {
        if !live() {
            if let Ok(mut slots) = desk.slots.lock() {
                slots.retain(|s| s.card["requestId"] != prompt.request_id);
            }
            return false;
        }
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(answer) => break answer,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => return false,
        }
    };
    let Some(mut credential) = response else {
        return false;
    };
    let current = || live() && authorize();
    current() && send(&prompt.url, &mut credential.0, &current)
}

pub(super) fn execute(
    ctx: &AgentContext,
    scope: &RunScope,
    request: &NativeToolRequest,
    choice: Option<&ModelChoice>,
) -> Value {
    let id = &request.run_id;
    let Some(choice) = choice else {
        return result(false);
    };
    let Some(runtime) = runtime_for(id) else {
        return result(false);
    };
    let subject = Subject {
        tenant_id: scope.tenant_id.clone(),
        user_id: scope.actor_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        conversation_id: scope.conversation_id.clone(),
        run_id: id.clone(),
    };
    let agent = format!("Codex · {}", choice.model_id);
    let Some(prompt) = Prompt::new(subject, agent, &request.input["arguments"]) else {
        return result(false);
    };
    result(request_once(
        &DESK,
        &prompt,
        &|| runtime.https_request_active(id, choice),
        &|| runtime.can_ask_https_once(ctx, id, scope, choice),
        transport::send,
    ))
}

#[cfg(test)]
mod tests;
