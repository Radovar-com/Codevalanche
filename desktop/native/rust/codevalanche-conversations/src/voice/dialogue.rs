//! Voice transactions delegate durable run and control admission to the runtime.
use super::{fs, text, VoiceConfig, VoiceOwners};
use super::replies::{BadBody, Dialogue, Failure, Flag, Issue};
use crate::{
    conversations,
    http::{Request, Response},
    Context, Error, Result,
};
use codevalanche_voice::dialogue::{self, Host, Outcome};
use serde_json::{json, Value};
use std::{
    any::Any,
    sync::{atomic::AtomicBool, Arc},
};
pub struct ControlRequest<'a> {
    pub action: &'a str,
    pub target_run_id: &'a str,
    pub text: &'a str,
    pub utterance_id: &'a str,
    pub session: &'a Value,
}
/// The native runtime owner must scope run reads and deferred tickets to ctx's
/// authenticated actor and to the exact persisted session's workspace/run.
pub trait DialogueOwner: Send + Sync {
    fn run(&self, ctx: &Context, run_id: &str) -> Result<(Value, Vec<Value>)>;
    fn prepare_control(
        &self,
        ctx: &Context,
        request: &ControlRequest<'_>,
        cancelled: &AtomicBool,
    ) -> Result<Box<dyn Any + Send>>;
    fn dispatch_control(&self, ctx: &Context, ticket: Box<dyn Any + Send>) -> Result<bool>;
}
struct NativeDialogueHost<'a> {
    ctx: &'a Context,
    config: &'a VoiceConfig,
    owner: Option<&'a dyn DialogueOwner>,
    current: Value,
}
fn convert(error: Error) -> dialogue::Error {
    dialogue::Error::new(&error.message, error.status)
}
fn missing() -> dialogue::Error {
    dialogue::Error::new("fn3_voice_dialogue_owner_required", 503)
}
fn session_id(id: &str) -> bool {
    regex::Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        .unwrap()
        .is_match(id)
}
impl Host for NativeDialogueHost<'_> {
    type ControlTicket = Box<dyn Any + Send>;
    fn actor(&self) -> dialogue::Actor {
        dialogue::Actor {
            tenant_id: self.ctx.projects.tenant_id.clone(),
            user_id: self.ctx.projects.owner_id.clone(),
        }
    }
    fn now_ms(&self) -> i64 {
        (self.config.clock)()
    }
    fn new_uuid(&mut self) -> String {
        self.ctx.next_id()
    }
    fn workspace(&mut self, id: &str) -> Outcome<Value> {
        self.ctx.workspace(id, "workspace.read").map_err(convert)
    }
    fn conversation(&mut self, wid: &str, cid: &str) -> Outcome<Option<Value>> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ConversationScope {
            id: String,
            model_id: Option<String>,
            internal_voice_parent_conversation_id: Option<String>,
        }
        conversations::raw_get(self.ctx, wid, cid)
            .and_then(|raw| {
                raw.map(|s| serde_json::from_str::<ConversationScope>(&s).map(|scope|json!({"id":scope.id,"modelId":scope.model_id,"internalVoiceParentConversationId":scope.internal_voice_parent_conversation_id})).map_err(Into::into))
                    .transpose()
            })
            .map_err(convert)
    }
    fn read_session(&mut self, id: &str) -> Outcome<Option<Value>> {
        if !session_id(id) {
            return Err(dialogue::Error::new("voice_dialogue_session_invalid", 400));
        }
        let root = self.config.profile_root.join("voice-dialogue");
        let Some(bytes) = fs::read(&root, &format!("{id}.json")).map_err(convert)? else {
            return Ok(None);
        };
        if bytes.len() > 128_000 {
            return Err(dialogue::Error::new("voice_dialogue_session_oversize", 500));
        }
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| dialogue::Error::new("voice_dialogue_session_corrupt", 500))?;
        if value["version"] != 1
            || value["id"] != id
            || !text(&value, "conversationId")
                .strip_prefix("cwv_")
                .is_some_and(session_id)
            || value["turns"].as_array().is_none_or(|a| a.len() > 12)
            || value
                .get("retiredUtteranceIds")
                .is_some_and(|v| v.as_array().is_none_or(|a| a.len() > 256))
        {
            return Err(dialogue::Error::new("voice_dialogue_session_corrupt", 500));
        }
        self.current = value.clone();
        Ok(Some(value))
    }
    fn transact<T>(
        &mut self,
        id: &str,
        update: impl FnOnce(&mut Self, Option<Value>) -> Outcome<(Value, T)>,
    ) -> Outcome<T> {
        if !session_id(id) {
            return Err(dialogue::Error::new("voice_dialogue_session_invalid", 400));
        }
        let root = self.config.profile_root.join("voice-dialogue");
        fs::ensure(&root).map_err(convert)?;
        let mut projects = self.ctx.projects.clone();
        projects.now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let lease = codevalanche_projects::files::lease::DirectoryLease::acquire(
            &projects,
            &root,
            &format!("{id}.json.lock"),
            "voice_dialogue_session_busy",
        )
        .map_err(convert)?;
        let current = self.read_session(id)?;
        let (next, result) = update(self, current)?;
        if next["id"] != id || next["turns"].as_array().is_none_or(|a| a.len() > 12) {
            return Err(dialogue::Error::new("voice_dialogue_session_invalid", 500));
        }
        let bytes = serde_json::to_vec(&next)
            .map_err(|_| dialogue::Error::new("voice_dialogue_session_invalid", 500))?;
        if bytes.len() > 128_000 {
            return Err(dialogue::Error::new("voice_dialogue_session_full", 500));
        }
        fs::write(&root, &format!("{id}.json"), &bytes).map_err(convert)?;
        lease.finish().map_err(convert)?;
        self.current = next;
        Ok(result)
    }
    fn create_child(&mut self, input: &Value) -> Outcome<()> {
        conversations::create_internal_voice(
            self.ctx,
            text(input, "workspaceId"),
            text(input, "conversationId"),
            text(input, "parentConversationId"),
            text(input, "modelId"),
        )
        .map(|_| ())
        .map_err(convert)
    }
    fn run(&mut self, id: &str) -> Outcome<(Value, Vec<Value>)> {
        self.owner
            .ok_or_else(missing)?
            .run(self.ctx, id)
            .map_err(convert)
    }
    fn preload_control(
        &mut self,
        action: &str,
        target: &str,
        text: &str,
        utterance: &str,
        cancelled: &AtomicBool,
    ) -> Outcome<Self::ControlTicket> {
        self.owner
            .ok_or_else(missing)?
            .prepare_control(
                self.ctx,
                &ControlRequest {
                    action,
                    target_run_id: target,
                    text,
                    utterance_id: utterance,
                    session: &self.current,
                },
                cancelled,
            )
            .map_err(convert)
    }
    fn dispatch_control(&mut self, ticket: Self::ControlTicket) -> Outcome<bool> {
        self.owner
            .ok_or_else(missing)?
            .dispatch_control(self.ctx, ticket)
            .map_err(convert)
    }
}
pub fn handle(
    config: &Arc<VoiceConfig>,
    ctx: &Context,
    request: &Request<'_>,
    cancelled: &AtomicBool,
    owners: &VoiceOwners<'_>,
) -> Result<Response> {
    if request.method != "POST" {
        return Err(Error::new(405, "", "Method not allowed."));
    }
    let body = match serde_json::from_slice::<Value>(request.body) {
        Ok(body) if body.is_object() => body,
        _ => {
            return Dialogue::Invalid(BadBody {
                ok: Flag, error: "Invalid request body".into(),
                issues: vec![Issue {
                    code: "invalid_json".into(), path: vec![],
                    message: "Request body is not valid JSON.".into(),
                }],
            }).send(400)
        }
    };
    if !["prepare", "complete", "heard", "close", "worker-update"].contains(&text(&body, "action"))
    {
        return Dialogue::Failed(Failure::new("voice_dialogue_action_invalid")).send(400);
    }
    let mut host = NativeDialogueHost {
        ctx,
        config,
        owner: owners.dialogue,
        current: Value::Null,
    };
    match dialogue::handle(&mut host, &body, cancelled) {
        Ok(value) => Dialogue::success(value)?.send(200),
        Err(e) => Dialogue::Failed(Failure::new(&e.message)).send(e.status),
    }
}
