//! Accepted material producer. Signed preparation, bound native materialization
//! and observed delivery are separate facts; provider success is not a receipt.
use super::{
    native_plans::NativeAttachment,
    owners::{ConversationOwner, NativeToolRequest, RunScope},
};
use crate::http::metadata::attachments::{self, NativeAttachmentIntegrity};
use crate::{
    actors::ActorEventSink,
    ports::{ModelFacts, ModelReservation},
    AgentContext, AgentError, AgentResult, RuntimeClock, RuntimeStore,
};
use codevalanche_projects::{fs as files, registry};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};
#[path = "accepted_material_steer.rs"]
mod steer;
fn fail(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}
fn map_attachment(error: attachments::AttachmentError) -> AgentError {
    AgentError::new(error.status, error.code, error.message)
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}
fn id(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
fn sha(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}
pub fn input_digest(input: &Value) -> String {
    sha(codevalanche_agent_durable_writer::canonical_persisted_json(
        input,
    ))
}
pub struct AttachmentIdentity {
    pub batch_id: String,
    pub ids: Vec<String>,
}
pub fn normalize_identity(value: &Value) -> AgentResult<AttachmentIdentity> {
    let invalid = |reason: &str| {
        AgentError::new(
            400,
            "attachment_manifest_refused",
            format!("external_agent_attachment_identity_invalid:{reason}"),
        )
    };
    let batch = value.get("attachmentBatchId");
    if batch.is_some_and(|v| !v.is_null() && !v.is_string()) {
        return Err(invalid("attachmentBatchId_must_be_string"));
    }
    let batch_id = js_trim(batch.and_then(Value::as_str).unwrap_or("")).to_owned();
    if !batch_id.is_empty() && !id(&batch_id, 96) {
        return Err(invalid("attachmentBatchId_malformed"));
    }
    let raw = value.get("attachmentIds");
    if raw.is_some_and(|v| !v.is_null() && !v.is_array()) {
        return Err(invalid("attachmentIds_must_be_array"));
    }
    let mut ids = vec![];
    for v in raw.and_then(Value::as_array).into_iter().flatten() {
        let s = v
            .as_str()
            .ok_or_else(|| invalid("attachmentIds_must_be_strings"))?;
        let s = js_trim(s);
        if s.is_empty() {
            continue;
        }
        if !id(s, 96) {
            return Err(invalid("attachment_id_malformed"));
        }
        if !ids.iter().any(|old| old == s) {
            ids.push(s.into());
        }
    }
    if ids.len() > 12 {
        return Err(invalid("attachmentIds_over_limit"));
    }
    Ok(AttachmentIdentity { batch_id, ids })
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ImageSupport {
    Supported,
    Unsupported,
    Unknown,
}
pub trait ImageSupportOwner: Send + Sync {
    fn supports_images(&self, ctx: &AgentContext, facts: &ModelFacts) -> AgentResult<ImageSupport>;
}
pub struct AcceptedMaterialProducer {
    images: Arc<dyn ImageSupportOwner>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MaterialObservation {
    Ignored,
    Delivered,
    PublicationUnknown,
}
struct Materialized {
    path: PathBuf,
    reference: String,
}
#[derive(Default)]
struct MaterialState {
    files: Option<Vec<Materialized>>,
    materialized_seq: u64,
    codex_echo: bool,
    codex_echo_turn: Option<String>,
    delivery: Option<String>,
}
/// Native-only capability, minted after the prepared checkpoint is durable.
/// No public constructor, Debug, Serialize or deserialization from request JSON.
pub struct PreparedMaterial {
    ctx: AgentContext,
    scope: RunScope,
    metadata_root: PathBuf,
    snapshot: Value,
    provider_id: String,
    tool_call_id: String,
    requested_digest: String,
    native_digest: String,
    root_ref: String,
    prepared_seq: u64,
    store: Arc<RuntimeStore>,
    clock: Arc<dyn RuntimeClock>,
    conversations: Arc<dyn ConversationOwner>,
    state: Mutex<MaterialState>,
    /// False: the model cannot see pictures; they go as files (`native_plans_paths.rs`).
    sees_images: bool,
}
fn lexical(path: &Path, fold: bool) -> AgentResult<String> {
    if !path.is_absolute() {
        return Err(fail("attachment_manifest_workspace_root_mismatch"));
    }
    let mut result = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            _ => result.push(part),
        }
    }
    let result = result
        .to_str()
        .ok_or_else(|| fail("native_path_unrepresentable"))?
        .replace('\\', "/");
    let result = if let Some(suffix) = result.strip_prefix("//?/UNC/") {
        format!("//{suffix}")
    } else {
        result.strip_prefix("//?/").unwrap_or(&result).to_owned()
    };
    Ok(if fold && cfg!(windows) {
        result.to_lowercase()
    } else {
        result
    })
}
fn same_path(left: &Path, right: &Path) -> bool {
    matches!((lexical(left,true),lexical(right,true)),(Ok(a),Ok(b))if a==b)
}
fn choice_key(value: &Value) -> Value {
    json!([
        value["driverId"],
        value["modelId"],
        value["connectionId"],
        value["harnessId"],
        value.get("harnessConnectionId").unwrap_or(&Value::Null)
    ])
}
fn current_roots(
    ctx: &AgentContext,
    scope: &RunScope,
    conversations: &dyn ConversationOwner,
) -> AgentResult<PathBuf> {
    let current =
        conversations.read_scope(ctx, &scope.workspace_id, Some(&scope.conversation_id), None)?;
    if current.tenant_id != scope.tenant_id
        || current.actor_id != scope.actor_id
        || current.workspace_id != scope.workspace_id
        || current.conversation_id != scope.conversation_id
        || !same_path(&current.workspace_root, &scope.workspace_root)
    {
        return Err(fail("attachment_manifest_conversation_not_authorized"));
    }
    let manifest = registry::read_manifest_raw(&ctx.projects, &scope.workspace_id)?;
    ctx.projects.authorize_workspace(&manifest, "agent.run")?;
    if manifest["id"] != scope.workspace_id
        || !same_path(Path::new(text(&manifest["rootDir"])), &scope.workspace_root)
    {
        return Err(fail("attachment_manifest_workspace_binding_mismatch"));
    }
    Ok(registry::metadata_root(&ctx.projects, &manifest)?)
}
impl AcceptedMaterialProducer {
    pub fn new(images: Arc<dyn ImageSupportOwner>) -> Self {
        Self { images }
    }
    pub fn prepare(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn ModelReservation,
        request: &NativeToolRequest,
        store: Arc<RuntimeStore>,
        clock: Arc<dyn RuntimeClock>,
        conversations: Arc<dyn ConversationOwner>,
    ) -> AgentResult<Option<Arc<PreparedMaterial>>> {
        if request.capability_id != "external_agent.run" || request.user_question_resume.is_some() {
            return Ok(None);
        }
        let identity = normalize_identity(&request.input)?;
        if identity.ids.is_empty() {
            return Ok(None);
        }
        model.assert_current()?;
        let events = store.read_run(&request.run_id)?;
        let start = events
            .iter()
            .find(|event| event["kind"] == "run.started")
            .map(|event| &event["payload"])
            .ok_or_else(|| fail("attachment_manifest_run_binding_required"))?;
        let policy = &request.policy_context;
        let choice = &start["engine"]["modelChoice"];
        if text(&choice["harnessId"]).is_empty()
            || scope.conversation_id.is_empty()
            || ctx.projects.owner_id != scope.actor_id
            || ctx.projects.tenant_id != scope.tenant_id
            || start["actor"]["id"] != scope.actor_id
            || policy["actor"]["id"] != start["actor"]["id"]
            || policy["runId"] != request.run_id
            || policy["workspace"] != start["workspace"]
            || choice_key(&policy["modelChoice"]) != choice_key(choice)
            || !model.facts().choice.matches(choice)
            || start["workspace"]["id"] != scope.workspace_id
            || start["workspace"]["conversationId"] != scope.conversation_id
        {
            return Err(fail("attachment_manifest_actor_binding_mismatch"));
        }
        let terminals = events
            .iter()
            .filter(|e| e["kind"] == "tool.resolved" || e["kind"] == "tool.failed")
            .map(|e| text(&e["payload"]["toolCallId"]))
            .collect::<BTreeSet<_>>();
        let operation = request.operation["payload"]["operationId"]
            .as_str()
            .filter(|s| !s.is_empty());
        let pending = events
            .iter()
            .filter(|e| e["kind"] == "tool.requested")
            .map(|e| &e["payload"])
            .filter(|tool| {
                tool["capabilityId"] == "external_agent.run"
                    && tool["providerId"] == request.provider_id
                    && !terminals.contains(text(&tool["toolCallId"]))
                    && operation.is_none_or(|id| tool["operation"]["payload"]["operationId"] == id)
            })
            .collect::<Vec<_>>();
        if pending.len() != 1 || pending[0]["toolCallId"] != request.tool_call_id {
            return Err(fail("attachment_manifest_tool_binding_ambiguous"));
        }
        let original = normalize_identity(&pending[0]["input"])?;
        if original.batch_id != identity.batch_id
            || identity.ids.iter().any(|id| !original.ids.contains(id))
        {
            return Err(fail("attachment_manifest_input_binding_mismatch"));
        }
        let requested_digest = input_digest(&pending[0]["input"]);
        for event in &events {
            if event["kind"] != "evidence.added"
                || event["payload"]["toolCallId"] != request.tool_call_id
            {
                continue;
            }
            let Ok(previous) = serde_json::from_str::<Value>(text(&event["payload"]["content"]))
            else {
                continue;
            };
            let checkpoint = &previous["checkpoint"];
            let previous_scope = &checkpoint["snapshot"]["scope"];
            if checkpoint["format"] == "codevalanche.attachment_manifest_checkpoint.v1"
                && checkpoint["phase"] == "prepared"
                && previous_scope["runId"] == request.run_id
                && previous_scope["messageId"] == request.tool_call_id
                && previous_scope["tenantId"] == scope.tenant_id
                && previous_scope["userId"] == scope.actor_id
                && checkpoint["requestedInputDigest"] == requested_digest
                && store.verify_accepted_attachment_manifest(&previous)
            {
                return Err(fail("attachment_manifest_recovery_required"));
            }
        }
        let metadata_root = current_roots(ctx, scope, conversations.as_ref())?;
        let root_ref = text(&start["workspace"]["rootRef"]).to_owned();
        let attested = root_ref
            .strip_prefix("local:")
            .ok_or_else(|| fail("attachment_manifest_workspace_root_mismatch"))?;
        if !same_path(Path::new(attested), &scope.workspace_root) {
            return Err(fail("attachment_manifest_workspace_root_mismatch"));
        }
        let mut projects = ctx.projects.clone();
        projects.now = clock.now();
        let summaries = attachments::read_material_summaries(
            &projects,
            &metadata_root,
            &scope.workspace_id,
            &identity.batch_id,
            &request.run_id,
            &identity.ids,
        )
        .map_err(map_attachment)?;
        // 1.1.37: never refused; a model that cannot see pictures gets them as files.
        let sees_images = !summaries.iter().any(|row| row["kind"] == "image")
            || self.images.supports_images(ctx, model.facts())? == ImageSupport::Supported;
        let selected = attachments::resolve_material(
            &projects,
            &metadata_root,
            &scope.workspace_id,
            &identity.batch_id,
            &request.run_id,
            &identity.ids,
            None,
            None,
            &NativeAttachmentIntegrity,
        )
        .map_err(map_attachment)?;
        // Only "Automatic" names no model; any other choice without one is refused.
        let model_id = if choice["modelId"].is_null() && choice["kind"] != "agent_default" { json!("") } else { choice["modelId"].clone() };
        let snapshot_scope = json!({"tenantId":scope.tenant_id,"userId":scope.actor_id,"workspaceId":scope.workspace_id,"conversationId":scope.conversation_id,"runId":request.run_id,"messageId":request.tool_call_id,"batchId":original.batch_id,"driverId":choice["driverId"],"modelId":model_id,"connectionId":choice["connectionId"],"harnessId":choice["harnessId"],"harnessConnectionId":choice.get("harnessConnectionId").unwrap_or(&Value::Null)});
        let snapshot =
            attachments::capture_snapshot(&snapshot_scope, &selected, &NativeAttachmentIntegrity)
                .map_err(map_attachment)?;
        attachments::resolve_material(
            &projects,
            &metadata_root,
            &scope.workspace_id,
            &identity.batch_id,
            &request.run_id,
            &identity.ids,
            Some(snapshot["attachments"].as_array().unwrap()),
            snapshot["digest"].as_str(),
            &NativeAttachmentIntegrity,
        )
        .map_err(map_attachment)?;
        let mut prepared = PreparedMaterial {
            ctx: ctx.clone(),
            scope: scope.clone(),
            metadata_root,
            snapshot,
            provider_id: request.provider_id.clone(),
            tool_call_id: request.tool_call_id.clone(),
            requested_digest,
            native_digest: input_digest(&request.input),
            root_ref,
            prepared_seq: 0,
            store,
            clock,
            conversations,
            state: Mutex::new(MaterialState::default()),
            sees_images,
        };
        let event = prepared
            .persist_checkpoint("prepared", None)
            .map_err(|error| {
                AgentError::new(
                    error.status,
                    "attachment_manifest_prepare_not_durable",
                    error.message,
                )
            })?;
        prepared.prepared_seq = event["seq"]
            .as_u64()
            .ok_or_else(|| fail("attachment_manifest_checkpoint_readback_failed"))?;
        Ok(Some(Arc::new(prepared)))
    }
}
impl PreparedMaterial {
    pub fn snapshot(&self) -> Value {
        self.snapshot.clone()
    }
    pub fn belongs_to(&self, run_id: &str, tool_id: &str) -> bool {
        self.snapshot["scope"]["runId"] == run_id && self.tool_call_id == tool_id
    }
    fn persist_checkpoint(&self, phase: &str, delivery: Option<&str>) -> AgentResult<Value> {
        let now = self.clock.now();
        let checkpoint = json!({"format":"codevalanche.attachment_manifest_checkpoint.v1","phase":phase,"snapshot":self.snapshot,"actorId":self.scope.actor_id,"workspaceRootRef":self.root_ref,"requestedInputDigest":self.requested_digest,"nativeInputDigest":self.native_digest,"deliveryEvidenceDigest":delivery,"observedAt":now});
        let signed = self.store.sign_accepted_attachment_manifest(&checkpoint)?;
        let content = files::json_stringify(&signed, false);
        let event=self.store.append(text(&self.snapshot["scope"]["runId"]),"evidence.added",&json!({"kind":"artifact","toolCallId":self.tool_call_id,"capabilityId":"external_agent.run","providerId":self.provider_id,"content":content}),&self.clock.now())?;
        let stored = self
            .store
            .read_run(text(&self.snapshot["scope"]["runId"]))?;
        if !stored
            .iter()
            .any(|v| v["seq"] == event["seq"] && v["payload"]["content"] == content)
            || !self.store.verify_accepted_attachment_manifest(&signed)
        {
            return Err(fail("attachment_manifest_checkpoint_readback_failed"));
        }
        Ok(event)
    }
    pub fn materialize(
        &self,
        run_id: &str,
        workspace_root: &Path,
        batch_id: &str,
        ids: &[String],
    ) -> AgentResult<Vec<NativeAttachment>> {
        let expected = self.snapshot["attachments"].as_array().unwrap();
        let expected_ids = expected
            .iter()
            .map(|v| text(&v["id"]).to_owned())
            .collect::<Vec<_>>();
        if self.snapshot["scope"]["runId"] != run_id
            || !same_path(workspace_root, &self.scope.workspace_root)
            || self.snapshot["scope"]["batchId"] != batch_id
            || ids != expected_ids
        {
            return Err(fail("accepted_attachment_materializer_binding_mismatch"));
        }
        let current = current_roots(&self.ctx, &self.scope, self.conversations.as_ref())?;
        if !same_path(&current, &self.metadata_root) {
            return Err(fail("attachment_manifest_workspace_root_mismatch"));
        }
        let mut ctx = self.ctx.projects.clone();
        ctx.now = self.clock.now();
        let (output, records) = write_native(
            &ctx,
            self.clock.unix_ms(),
            &self.metadata_root,
            &self.scope.workspace_root,
            &self.scope.workspace_id,
            batch_id,
            run_id,
            ids,
            expected,
        )?;
        let seq = self
            .store
            .read_run(run_id)?
            .last()
            .and_then(|e| e["seq"].as_u64())
            .unwrap_or(0);
        let mut state = self
            .state
            .lock()
            .map_err(|_| fail("accepted_material_poisoned"))?;
        state.files = Some(records);
        state.materialized_seq = seq;
        Ok(if self.sees_images { output } else { super::native_plans::paths::as_files(output) })
    }
    /// Called only after the normal evidence commit has returned. Its argument
    /// must match the canonical durable event, not a caller's claimed receipt.
    pub fn observe_committed(&self, event: &Value) -> AgentResult<MaterialObservation> {
        if event["kind"] != "evidence.added" || event["runId"] != self.snapshot["scope"]["runId"] {
            return Ok(MaterialObservation::Ignored);
        }
        let payload = &event["payload"];
        if payload["kind"] != "artifact"
            || payload["toolCallId"] != self.tool_call_id
            || payload["providerId"] != self.provider_id
            || payload["capabilityId"] != "external_agent.run"
        {
            return Ok(MaterialObservation::Ignored);
        }
        let Some(content) = payload["content"].as_str() else {
            return Ok(MaterialObservation::Ignored);
        };
        if !matches_delivery(content, &self.snapshot) {
            return Ok(MaterialObservation::Ignored);
        }
        let seq = event["seq"].as_u64().unwrap_or(0);
        let mut state = self
            .state
            .lock()
            .map_err(|_| fail("accepted_material_poisoned"))?;
        if state.files.is_none()
            || state.delivery.is_some()
            || seq <= state.materialized_seq
            || seq <= self.prepared_seq
        {
            return Ok(MaterialObservation::Ignored);
        }
        let events = self
            .store
            .read_run(text(&self.snapshot["scope"]["runId"]))?;
        if !events.iter().any(|stored| stored == event) {
            return Ok(MaterialObservation::Ignored);
        }
        let digest = sha(content);
        state.delivery = Some(digest.clone());
        drop(state);
        Ok(
            if self.persist_checkpoint("delivered", Some(&digest)).is_ok() {
                MaterialObservation::Delivered
            } else {
                MaterialObservation::PublicationUnknown
            },
        )
    }
    pub(crate) fn claude_input_written(
        &self,
        input: &Value,
        sink: &dyn ActorEventSink,
    ) -> AgentResult<()> {
        if !self.claude_input_matches(input)? {
            return Ok(());
        }
        self.emit_outcome(sink, true)
    }
    fn claude_input_matches(&self, input: &Value) -> AgentResult<bool> {
        let state = self
            .state
            .lock()
            .map_err(|_| fail("accepted_material_poisoned"))?;
        let Some(files) = &state.files else {
            return Ok(false);
        };
        Self::matches_claude_files(input, files, &self.snapshot, self.sees_images)
    }

    fn matches_claude_files(
        input: &Value, files: &[Materialized], snapshot: &Value, _sees_images: bool,
    ) -> AgentResult<bool> {
        if input["type"] != "user" || input["message"]["role"] != "user" {
            return Ok(false);
        }
        let content = &input["message"]["content"];
        let texts = if let Some(text) = content.as_str() {
            text.to_owned()
        } else {
            content
                .as_array()
                .into_iter()
                .flatten()
                .filter(|v| v["type"] == "text")
                .filter_map(|v| v["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        };
        for (index, file) in files.iter().enumerate() {
            let expected = &snapshot["attachments"][index];
            let path = if file.reference.chars().any(char::is_whitespace) {
                format!("\"{}\"", file.reference)
            } else {
                file.reference.clone()
            };
            if !_sees_images && expected["kind"] == "image" {
                let line = texts.lines().next_back().unwrap_or_default();
                if !line.match_indices(path.as_str()).any(|(start, _)| {
                    (start == 0 || line[..start].ends_with(' '))
                        && matches!(line[start + path.len()..].chars().next(), None | Some(' '))
                }) {
                    return Ok(false);
                }
                continue;
            }
            if texts.contains(&format!("@{path}")) {
                continue;
            }
            let image = content.as_array().into_iter().flatten().any(|block| {
                if block["type"] != "image"
                    || block["source"]["type"] != "base64"
                    || block["source"]["media_type"] != expected["mimeType"]
                {
                    return false;
                }
                use base64::Engine;
                base64::engine::general_purpose::STANDARD
                    .decode(text(&block["source"]["data"]))
                    .is_ok_and(|bytes| sha(bytes) == expected["sha256"])
            });
            if !image {
                return Ok(false);
            }
        }
        Ok(true)
    }
    pub(crate) fn codex_echo(&self, params: &Value, thread: &str, turn: &str) -> AgentResult<()> {
        if thread.is_empty()
            || params["threadId"] != thread
            || (!turn.is_empty() && params.get("turnId").is_some_and(|v| v != turn))
            || params["item"]["type"] != "userMessage"
        {
            return Ok(());
        }
        let mut state = self
            .state
            .lock()
            .map_err(|_| fail("accepted_material_poisoned"))?;
        let Some(files) = &state.files else {
            return Ok(());
        };
        let paths = params["item"]["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v["path"].as_str())
            .filter_map(|p| lexical(Path::new(p), false).ok())
            .collect::<BTreeSet<_>>();
        if files
            .iter()
            .all(|file| lexical(&file.path, false).is_ok_and(|p| paths.contains(&p)))
        {
            state.codex_echo = true;
            state.codex_echo_turn = params["turnId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .or_else(|| (!turn.is_empty()).then(|| turn.to_owned()));
        }
        Ok(())
    }
    pub(crate) fn codex_completed(&self, sink: &dyn ActorEventSink, turn: &str) -> AgentResult<()> {
        let state = self
            .state
            .lock()
            .map_err(|_| fail("accepted_material_poisoned"))?;
        let ack = !turn.is_empty()
            && state.codex_echo
            && state
                .codex_echo_turn
                .as_deref()
                .is_none_or(|observed| observed == turn);
        drop(state);
        self.emit_outcome(sink, ack)
    }
    fn emit_outcome(&self, sink: &dyn ActorEventSink, ack: bool) -> AgentResult<()> {
        let state = self
            .state
            .lock()
            .map_err(|_| fail("accepted_material_poisoned"))?;
        if state.files.is_none() {
            return Ok(());
        }
        drop(state);
        let content = delivery_evidence(&self.snapshot, ack);
        sink.commit(json!({"kind":"evidence","entry":{"kind":"artifact","content":content}}))
    }
}
pub fn delivery_evidence(snapshot: &Value, ack: bool) -> String {
    let files=snapshot["attachments"].as_array().into_iter().flatten().map(|file|json!({"fileName":file["fileName"],"mimeType":file["mimeType"],"sizeBytes":file["sizeBytes"],"kind":file["kind"]})).collect::<Vec<_>>();
    let total = files
        .iter()
        .filter_map(|file| file["sizeBytes"].as_u64())
        .sum::<u64>();
    files::json_stringify(
        &json!({"format":if ack{"codevalanche.native_attachments.delivered.v1"}else{"codevalanche.native_attachments.unconfirmed.v1"},"count":files.len(),"totalBytes":total,"files":files}),
        false,
    )
}
fn matches_delivery(content: &str, snapshot: &Value) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(content) else {
        return false;
    };
    let expected: Value = serde_json::from_str(&delivery_evidence(snapshot, true)).unwrap();
    value["format"] == expected["format"]
        && value["count"].as_f64() == expected["count"].as_f64()
        && value["totalBytes"].as_f64() == expected["totalBytes"].as_f64()
        && files::json_stringify(&value["files"], false)
            == files::json_stringify(&expected["files"], false)
}
pub fn native_file_name(id: &str, name: &str, mime: &str) -> AgentResult<String> {
    let extensions = registry::attachment_extensions(mime)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| fail("invalid_attachment"))?;
    let cleaned = js_trim(name).replace('\\', "/");
    let base = cleaned.rsplit('/').next().unwrap_or("");
    let extension = base
        .rsplit_once('.')
        .filter(|(_, ext)| !ext.is_empty())
        .map(|(_, ext)| ext.to_lowercase())
        .unwrap_or_default();
    if !extension.is_empty() && !extensions.contains(&extension.as_str()) {
        return Err(fail("attachment_mime_extension_mismatch"));
    }
    let stem = if extension.is_empty() {
        base
    } else {
        &base[..base.len() - extension.len() - 1]
    };
    let mut normalized = String::new();
    let mut last_invalid = false;
    for c in stem.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() || "._-".contains(c) {
            if c != '.' || !normalized.ends_with('.') {
                normalized.push(c);
            }
            last_invalid = false;
        } else if !last_invalid {
            normalized.push('-');
            last_invalid = true;
        }
    }
    let normalized = normalized
        .trim_matches(['-', '.'])
        .chars()
        .take(120)
        .collect::<String>();
    Ok(format!(
        "{id}-{}.{}",
        if normalized.is_empty() {
            "attachment"
        } else {
            &normalized
        },
        if extension.is_empty() {
            extensions[0]
        } else {
            &extension
        }
    ))
}
fn workspace_reference(root: &Path, path: &Path) -> AgentResult<String> {
    let root = lexical(root, false)?;
    let path = lexical(path, false)?;
    let prefix = format!("{}/", root.trim_end_matches('/'));
    let inside = if cfg!(windows) {
        path.to_lowercase().starts_with(&prefix.to_lowercase())
    } else {
        path.starts_with(&prefix)
    };
    Ok(if inside {
        path[prefix.len()..].into()
    } else {
        path
    })
}
/// The accepted bytes of `ids` written for one run under
/// `.creator/chat-attachments/native/<run>` and verified against `expected`
/// (`materializeCodevalancheDesktopNativeAttachments` with an accepted
/// snapshot's references): the producer's own turn and a later run's
/// re-authorized historical materials share it.
#[allow(clippy::too_many_arguments)]
fn write_native(
    ctx: &codevalanche_projects::ProjectsContext,
    now_ms: u64,
    metadata_root: &Path,
    workspace_root: &Path,
    workspace_id: &str,
    batch_id: &str,
    run_id: &str,
    ids: &[String],
    expected: &[Value],
) -> AgentResult<(Vec<NativeAttachment>, Vec<Materialized>)> {
        let resolved = attachments::resolve_material(
            ctx,
            metadata_root,
            workspace_id,
            batch_id,
            run_id,
            ids,
            Some(expected),
            None,
            &NativeAttachmentIntegrity,
        )
        .map_err(map_attachment)?;
        let run_id = js_trim(run_id);
        if run_id.is_empty()
            || run_id.len() > 128
            || !run_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        {
            return Err(fail("invalid_attachment"));
        }
        let native_root = files::checked_path(
            metadata_root,
            ".creator/chat-attachments/native",
            true,
        )?;
        std::fs::create_dir_all(&native_root)?;
        files::assert_physical_directory(&native_root)?;
        collect_expired(&native_root, run_id, now_ms);
        let run_root = files::checked_path(&native_root, run_id, true)?;
        std::fs::create_dir_all(&run_root)?;
        files::assert_physical_directory(&run_root)?;
        let mut records = vec![];
        let mut output = vec![];
        for (row, bytes) in resolved {
            if row["sizeBytes"].as_u64() != Some(bytes.len() as u64) {
                return Err(fail("attachment_size_mismatch"));
            }
            let filename = native_file_name(
                text(&row["id"]),
                text(&row["fileName"]),
                text(&row["mimeType"]),
            )?;
            let target = files::checked_path(&run_root, &filename, true)?;
            let same = std::fs::read(&target).is_ok_and(|old| old == bytes);
            if !same {
                files::write_atomic(&target, files::private_stream(|file| Ok(file.write_all(&bytes)?)))?;
            }
            if sha(std::fs::read(&target)?) != sha(&bytes) {
                return Err(fail("attachment_byte_verification_failed"));
            }
            let plain = PathBuf::from(lexical(&target, false)?);
            let reference = workspace_reference(workspace_root, &plain)?;
            records.push(Materialized {
                path: plain.clone(),
                reference: reference.clone(),
            });
            output.push(NativeAttachment {
                kind: text(&row["kind"]).into(),
                file_name: text(&row["fileName"]).into(),
                absolute_path: plain,
                workspace_relative_path: reference,
                mime_type: text(&row["mimeType"]).into(),
                bytes: (row["kind"] == "image").then_some(bytes),
            });
        }
    Ok((output, records))
}
/// `write_native` for a historical material: the files only.
#[allow(clippy::too_many_arguments)]
pub fn materialize_accepted(
    ctx: &codevalanche_projects::ProjectsContext,
    now_ms: u64,
    metadata_root: &Path,
    workspace_root: &Path,
    workspace_id: &str,
    batch_id: &str,
    run_id: &str,
    ids: &[String],
    expected: &[Value],
) -> AgentResult<Vec<NativeAttachment>> {
    write_native(ctx, now_ms, metadata_root, workspace_root, workspace_id, batch_id, run_id, ids, expected).map(|(files, _)| files)
}
fn collect_expired(root: &Path, keep: &str, now_ms: u64) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_name() == keep {
            continue;
        }
        let path = entry.path();
        if path.parent() != Some(root) {
            continue;
        }
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        let link = codevalanche_platform::paths::is_link_or_reparse(&metadata);
        if link {
            let _ = if metadata.is_dir() {
                std::fs::remove_dir(&path)
            } else {
                std::fs::remove_file(&path)
            };
            continue;
        }
        let old = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .is_some_and(|time| {
                now_ms.saturating_sub(time.as_millis() as u64) > 7 * 24 * 60 * 60 * 1000
            });
        if old {
            let _ = if metadata.is_dir() {
                std::fs::remove_dir_all(&path)
            } else {
                std::fs::remove_file(&path)
            };
        }
    }
}

#[cfg(test)]
#[test]
fn claude_delivery_checks_the_picture_reference_and_transport() {
    let files = ["one.png", "two files.png", "note.txt"].map(|reference| Materialized {
        reference: reference.to_owned(), path: PathBuf::from(reference),
    });
    let snapshot = json!({"attachments":[
        {"kind":"image","mimeType":"image/png","sha256":sha(b"a")},
        {"kind":"image","mimeType":"image/png","sha256":sha(b"b")},
        {"kind":"document","mimeType":"text/plain"},
    ]});
    let matches = |content: Value, sees| {
        let input = json!({"type":"user","message":{"role":"user","content":content}});
        PreparedMaterial::matches_claude_files(&input, &files, &snapshot, sees).unwrap()
    };
    let references = "Review\n\none.png \"two files.png\" @note.txt";
    assert!(!matches(json!(references), true));
    let image = |data: &str| json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":data}});
    let blocks = |second: &str| json!([{"type":"text","text":"Review\n\n@note.txt"},image("YQ=="),image(second)]);
    assert!(matches(blocks("Yg=="), true));
    assert!(!matches(blocks("YQ=="), true));
    for wrong in [
        "Review\n\none.png.bak \"two files.png\" @note.txt",
        "Review\n\none.png two files.png @note.txt",
        "Review\n\none.png \"two files.png\" note.txt",
        "one.png\n\n\"two files.png\" @note.txt",
    ] {
        assert!(!matches(json!(wrong), false), "{wrong}");
    }
    assert!(matches(json!(references), false), "exact references were not acknowledged");
    assert!(!matches(json!("@one.png @\"two files.png\" @note.txt"), false));
}
