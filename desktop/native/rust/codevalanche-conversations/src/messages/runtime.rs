//! The run owner supplies evidence. Request JSON cannot construct a terminal proof.
use super::*;
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeSettlement {
    pub binding: Value,
    pub terminal_sequence: u64,
    pub terminal_event_sha256: String,
}
pub trait RuntimeMessageEvidence: Send + Sync {
    fn recovery_only_if_missing(&self) -> bool { false }
    fn committed_send_admission_key(&self) -> Option<&str> { None }
    fn ensure_send_prompts(&self, _ctx: &Context, _wid: &str, _cid: &str) -> Result<()> { Ok(()) }
    fn read_send_prompts(&self, ctx: &Context, wid: &str, cid: &str) -> Result<Vec<CommittedSendPrompt>> {
        self.ensure_send_prompts(ctx, wid, cid)?;
        Ok(Vec::new())
    }
    fn recover_finished_replies_on_startup(&self, _ctx: &Context) {}
    fn run_status(&self, workspace_id: &str, run_id: &str) -> Result<Option<String>>;
    fn run_status_for_conversation(&self, workspace_id: &str, _conversation_id: &str, run_id: &str) -> Result<Option<String>> {
        self.run_status(workspace_id, run_id)
    }
    fn terminal_settlement(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        run_id: &str,
    ) -> Result<Option<NativeSettlement>>;
    /// COR-S (5 Dec 2026): what a person can read inside the run's folded
    /// steps (the command and what it printed), so Ctrl+F finds a string that
    /// is only there. None: the owner knows no such run in this conversation.
    fn run_step_texts(&self, _workspace_id: &str, _conversation_id: &str, _run_id: &str) -> Result<Option<crate::search::RunStepTexts>> {
        Ok(None)
    }
}

pub struct CommittedSendPrompt {
    pub(crate) message: Message,
    pub(crate) local_message_id: String,
}
impl CommittedSendPrompt {
    pub fn new(mut message: Message, admission_key: &str) -> Result<Self> {
        let run = message.run_id.as_deref().ok_or_else(|| fail("conversation_message_send_invalid"))?;
        if admission_key.is_empty() || message.role != "user" || message.id != format!("desktop-run-user:{run}") {
            return Err(fail("conversation_message_send_invalid"));
        }
        message.extra.insert("runtimeProvenance".into(), serde_json::json!({
            "v":1,"kind":"codevalanche_desktop_agent_run","runId":run,"role":"user",
        }));
        validate(&mut message)?;
        Ok(Self { message, local_message_id: local_send_message_id(admission_key) })
    }
}
pub(super) fn local_send_message_id(admission_key: &str) -> String {
    format!("desktop-user-{admission_key}")
}
#[derive(Clone, Debug)]
pub struct TerminalEvidence {
    workspace_id: String,
    conversation_id: String,
    run_id: String,
    status: String,
    settlement: Option<NativeSettlement>,
}
impl TerminalEvidence {
    pub fn verify(
        ctx: &Context,
        wid: &str,
        cid: &str,
        run: &str,
        owner: &dyn RuntimeMessageEvidence,
    ) -> Result<Self> {
        ctx.workspace(wid, "workspace.read")?;
        let cid = normalize_id(cid);
        let run = run.trim();
        if run.is_empty() {
            return Err(fail("native_projection_terminal_mismatch"));
        }
        let status = owner
            .run_status_for_conversation(wid, &cid, run)?
            .filter(|s| {
                matches!(
                    s.as_str(),
                    "completed" | "completed_with_warnings" | "failed" | "cancelled"
                )
            })
            .ok_or_else(|| fail("native_projection_terminal_unverified"))?;
        let settlement = owner.terminal_settlement(wid, &cid, run)?;
        if let Some(s) = &settlement {
            if s.binding["workspaceId"] != wid
                || s.binding["conversationId"] != cid
                || s.binding["runId"] != run
            {
                return Err(fail("native_projection_terminal_mismatch"));
            }
            let mut probe = Message {
                id: format!("desktop-run-assistant:{run}"),
                conversation_id: cid.clone(),
                role: "assistant".into(),
                title: "Runtime".into(),
                body: "Evidence".into(),
                created_at: ctx.now()?,
                model_id: JsString::default(),
                origin_conversation_id: None,
                run_id: Some(run.into()),
                run_status: Some(status.clone()),
                steer_segment_lead: None,
                extra: Map::new(),
            };
            probe.extra.insert("runtimeProvenance".into(),serde_json::json!({"v":1,"kind":"codevalanche_desktop_agent_run","runId":run,"role":"assistant","projectionCompleted":true,"nativeSettlement":s}));
            validate(&mut probe)?;
        }
        Ok(Self {
            workspace_id: wid.into(),
            conversation_id: cid,
            run_id: run.into(),
            status,
            settlement,
        })
    }
    pub fn workspace_id(&self) -> &str {
        &self.workspace_id
    }
    pub fn conversation_id(&self) -> &str {
        &self.conversation_id
    }
    pub fn run_id(&self) -> &str {
        &self.run_id
    }
    pub fn status(&self) -> &str {
        &self.status
    }
    pub fn native_settlement(&self) -> Option<&NativeSettlement> {
        self.settlement.as_ref()
    }
}
fn completed(m: &Message, e: &TerminalEvidence) -> bool {
    m.id == format!("desktop-run-assistant:{}", e.run_id)
        && m.role == "assistant"
        && m.run_id.as_deref() == Some(&e.run_id)
        && canonical(m)
        && m.extra["runtimeProvenance"]["projectionCompleted"] == true
        && e.settlement.as_ref().is_none_or(|s| {
            m.extra["runtimeProvenance"]["nativeSettlement"] == serde_json::to_value(s).unwrap()
        })
}
fn receipt(mut m: Message, e: &TerminalEvidence) -> Message {
    let mut p = serde_json::json!({"v":1,"kind":"codevalanche_desktop_agent_run","runId":e.run_id,"role":"assistant","projectionCompleted":true});
    if let Some(s) = &e.settlement {
        p["nativeSettlement"] = serde_json::to_value(s).unwrap();
    }
    m.extra.insert("runtimeProvenance".into(), p);
    m
}
pub fn append_runtime(
    ctx: &Context,
    wid: &str,
    cid: &str,
    rows: &[Message],
    owner: &dyn RuntimeMessageEvidence,
) -> Result<Vec<Message>> {
    let mut rows = rows.to_vec();
    for m in &mut rows {
        if m.role == "assistant" {
            if let Some(run) = &m.run_id {
                m.run_status = owner.run_status_for_conversation(wid, cid, run)?;
            }
        }
    }
    if owner.committed_send_admission_key().is_some() {
        return append_internal(ctx, wid, cid, &rows, AppendAuthority::RuntimeSend, Some(owner));
    }
    let authority = if owner.recovery_only_if_missing() {
        AppendAuthority::RuntimeRecovery
    } else {
        AppendAuthority::Runtime
    };
    append(ctx, wid, cid, &rows, authority)
}
pub fn commit_runtime_terminal(
    ctx: &Context,
    rows: &[Message],
    e: &TerminalEvidence,
) -> Result<Vec<Message>> {
    let wid = &e.workspace_id;
    let cid = &e.conversation_id;
    let root = ctx.metadata_root(wid, "workspace.read")?;
    assert_visible(&root, cid)?;
    let mut incoming = Vec::new();
    for raw in rows {
        let mut m = raw.clone();
        m.conversation_id = cid.clone();
        m.origin_conversation_id = None;
        if m.run_id.as_deref() == Some(&e.run_id)
            && m.id == format!("desktop-run-{}:{}", m.role, e.run_id)
        {
            m.extra.insert("runtimeProvenance".into(),serde_json::json!({"v":1,"kind":"codevalanche_desktop_agent_run","runId":e.run_id,"role":m.role}));
            if m.role == "assistant" {
                m.extra.remove("promptOrigin");
                m.extra.remove("promptBodyKind");
                m.run_status = Some(e.status.clone());
                m = receipt(m, e);
            }
        } else {
            m.extra.remove("runtimeProvenance");
            m.extra.remove("promptOrigin");
            m.extra.remove("promptBodyKind");
        }
        validate(&mut m)?;
        if !m.body.trim().is_empty() {
            incoming.push(m)
        }
    }
    crate::search::mutate(ctx, wid, || {
        let marker = super::migration::ensure(ctx, &root, wid)?;
        let store = journal::Store::new(&root, wid, cid, &marker.store_id)?;
        let result = retained_appended(store.append_terminal(ctx, incoming.clone(), e)?, &incoming);
        if let Some(last) = result.last() {
            crate::conversations::touch(ctx, wid, cid, last)?;
        }
        Ok(result)
    })
}
pub fn complete_runtime_projection(ctx: &Context, e: &TerminalEvidence) -> Result<bool> {
    let root = ctx.metadata_root(&e.workspace_id, "workspace.read")?;
    assert_visible(&root, &e.conversation_id)?;
    crate::search::mutate(ctx, &e.workspace_id, || {
        let marker = super::migration::ensure(ctx, &root, &e.workspace_id)?;
        let id = format!("desktop-run-assistant:{}", e.run_id);
        journal::Store::new(&root, &e.workspace_id, &e.conversation_id, &marker.store_id)?
            .update_turn(ctx, &e.run_id, &[&id], |rows| {
                let mut found = false;
                let next = rows
                    .into_iter()
                    .map(|m| {
                        if m.id == id
                            && m.role == "assistant"
                            && m.run_id.as_deref() == Some(&e.run_id)
                            && canonical(&m)
                        {
                            found = true;
                            if completed(&m, e) {
                                m
                            } else {
                                receipt(m, e)
                            }
                        } else {
                            m
                        }
                    })
                    .collect();
                Ok((next, found))
            })
    })
}
/// Fresh read under HEAD custody. The proof carries the persisted message hash.
pub fn projection_evidence(ctx: &Context, e: &TerminalEvidence) -> Result<ProjectionEvidence> {
    if e.settlement.is_none() {
        return Err(fail("native_projection_terminal_unverified"));
    }
    let root = ctx.metadata_root(&e.workspace_id, "workspace.read")?;
    assert_visible(&root, &e.conversation_id)?;
    let marker = super::migration::ensure(ctx, &root, &e.workspace_id)?;
    let id = format!("desktop-run-assistant:{}", e.run_id);
    journal::Store::new(&root, &e.workspace_id, &e.conversation_id, &marker.store_id)?.inspect_turn(
        ctx,
        &e.run_id,
        &[&id],
        |rows| {
            let message = rows
                .iter()
                .find(|m| completed(m, e))
                .ok_or_else(|| fail("native_projection_receipt_missing"))?;
            Ok(ProjectionEvidence {
                terminal: e.clone(),
                message_sha256: journal::hash(serde_json::to_string(message)?),
            })
        },
    )
}
#[derive(Clone, Debug)]
pub struct ProjectionEvidence {
    terminal: TerminalEvidence,
    message_sha256: String,
}
impl ProjectionEvidence {
    pub fn terminal(&self) -> &TerminalEvidence {
        &self.terminal
    }
    pub fn message_sha256(&self) -> &str {
        &self.message_sha256
    }
}
pub(super) fn owner_repeat(
    rows: &[Message],
    incoming: Vec<Message>,
    e: &TerminalEvidence,
) -> Vec<Message> {
    let answered = rows.iter().any(|m| completed(m, e));
    incoming
        .into_iter()
        .filter(|m| {
            !(answered && m.id == format!("desktop-run-assistant:{}", e.run_id))
                && !rows.iter().any(|r| r == m)
        })
        .collect()
}
