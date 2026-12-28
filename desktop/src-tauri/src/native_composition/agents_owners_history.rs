//! FN-3's durable reads behind the handoff history and the Claude fork
//! lineage: FN-4's exact conversation and message store and the run journal
//! (`agents_owners_host::bound_store`), answered as the incumbent's JSON
//! (`readAcceptedHistory`, `createDurableLineageReader`).
use codevalanche_agent_runtime::{
    runtime::{
        plan_stores::{
            claude_sessions::ForkResolution,
            fork_lineage,
            handoff_facts::{HandoffFacts, RunVersion},
            handoff_history::{self, HistoryIdentity, HistoryInputs},
            handoff_materials, handoff_resolver,
            handoff_sources::{HandoffSources, RunLog},
            handoff_steer, handoff_window,
        },
        accepted_material,
        native_plans::{HistoricalMaterials, NativeAttachment},
        RunScope,
    },
    AgentContext, AgentError, AgentResult, RuntimeStore,
};
use codevalanche_conversations::{conversations, messages};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};
#[path = "agents_owners_resume.rs"]
mod resume;

/// FN-4's store context for a request the ingress already admitted.
fn store(ctx: &AgentContext) -> codevalanche_conversations::Context {
    let mut projects = ctx.projects.clone();
    if projects.now.is_empty() {
        projects.now = ctx.now.clone();
    }
    codevalanche_conversations::Context::new(projects)
}

fn refuse(status: u16, code: &str) -> AgentError {
    AgentError::new(status, code, code)
}

/// One conversation's durable sources.
pub struct ShellHandoffSources {
    conversations: codevalanche_conversations::Context,
    workspace_id: String,
    conversation_id: String,
    through_message: Option<String>,
    journal: Option<Arc<RuntimeStore>>,
}
impl ShellHandoffSources {
    pub fn new(ctx: &AgentContext, workspace_id: &str, conversation_id: &str, journal: Option<Arc<RuntimeStore>>) -> Self {
        Self {
            conversations: store(ctx),
            workspace_id: workspace_id.into(),
            conversation_id: conversation_id.into(),
            through_message: None,
            journal,
        }
    }
    /// The run's own conversation, from the bound journal.
    pub fn bound(ctx: &AgentContext, scope: &RunScope) -> Self {
        Self::new(ctx, &scope.workspace_id, &scope.conversation_id, super::agents_owners_host::bound_store())
    }
}
impl HandoffSources for ShellHandoffSources {
    fn conversation(&self) -> AgentResult<Option<Value>> {
        Ok(conversations::get(&self.conversations, &self.workspace_id, &self.conversation_id)?)
    }
    fn messages(&self) -> AgentResult<Vec<Value>> {
        let mut rows = messages::list(&self.conversations, &self.workspace_id, &self.conversation_id)?;
        if let Some(through) = &self.through_message {
            let end = rows.iter().position(|row| row.id == *through && row.origin_conversation_id.is_none())
                .ok_or_else(|| refuse(409, "conversation_history_unavailable"))?;
            rows.truncate(end + 1);
        }
        rows.iter()
            .map(|row| serde_json::to_value(row).map_err(|_| refuse(500, "conversation_message_invalid")))
            .collect()
    }
    /// The journal verifies as a whole when it opens: a signed journal is
    /// `clean`, an unsigned one never is (`legacy_unsigned`).
    fn run_log(&self, run_id: &str) -> AgentResult<RunLog> {
        let Some(journal) = &self.journal else {
            return Err(refuse(409, "codevalanche_native_fork_run_log_unavailable"));
        };
        let events = journal.read_run(run_id)?;
        let verification = &journal.runtime_truth()?["verification"];
        Ok(if events.is_empty() {
            RunLog::Missing
        } else if verification["verified"] == true && verification["state"] == "clean" {
            RunLog::Clean(events)
        } else {
            RunLog::Unverified { has_events: true }
        })
    }
    fn journal_root(&self) -> Option<PathBuf> {
        self.journal.as_ref().map(|journal| journal.journal_root().to_path_buf())
    }
    fn handoff_facts(&self) -> Option<&HandoffFacts> {
        self.journal.as_ref().map(|journal| journal.handoff_facts())
    }
    fn run_version(&self, run_id: &str) -> Option<RunVersion> {
        self.journal.as_ref()?.handoff_run_version(run_id)
    }
}

/// `readAcceptedHistory` for the run being planned, with the plan's fields.
/// Node's `null` (the conversation is not readable) is an incomplete empty
/// history: a full continuation refuses and an ordinary run hands off nothing.
pub fn history(
    ctx: &AgentContext,
    scope: &RunScope,
    choice: &codevalanche_agent_runtime::ports::ModelChoice,
    run_id: Option<&str>,
    window: &handoff_window::WindowSources,
) -> AgentResult<Value> {
    history_with(&ShellHandoffSources::bound(ctx, scope), scope, choice, run_id, window)
}
pub fn history_with(
    sources: &ShellHandoffSources,
    scope: &RunScope,
    choice: &codevalanche_agent_runtime::ports::ModelChoice,
    run_id: Option<&str>,
    window: &handoff_window::WindowSources,
) -> AgentResult<Value> {
    let mut history = own_history(sources, scope, choice, run_id, window)?;
    if scope.conversation_id.starts_with(conversations::RESUME_PREFIX) {
        resume::include_source(&mut history, sources, scope, choice, window)?;
    }
    Ok(history)
}

fn own_history(
    sources: &ShellHandoffSources,
    scope: &RunScope,
    choice: &codevalanche_agent_runtime::ports::ModelChoice,
    run_id: Option<&str>,
    window: &handoff_window::WindowSources,
) -> AgentResult<Value> {
    let identity = HistoryIdentity {
        workspace_id: scope.workspace_id.clone(),
        conversation_id: scope.conversation_id.clone(),
        workspace_root_ref: format!("local:{}", scope.workspace_root.display()),
        actor_id: scope.actor_id.clone(),
        current_run_id: run_id.map(str::to_owned),
        tenant_id: scope.tenant_id.clone(),
        user_id: scope.actor_id.clone(),
    };
    let destination = json!({"harnessId":choice.harness_id,"connectionId":choice.connection_id,"driverId":choice.driver_id});
    let selected = format!("{}:{}", choice.driver_id, choice.model_id);
    let journal = sources.journal.clone();
    let verify = move |signed: &Value| journal.as_ref().is_some_and(|journal| journal.verify_accepted_attachment_manifest(signed));
    // `readCodevalancheSteerHistoryReceiptPage`: the signed receipt store keyed
    // with the journal's own audit secret, opened per read as Node does.
    let root = sources.journal_root();
    let receipts = root.as_deref().and_then(super::agents_owners::journal_receipts);
    let steer = root.as_deref().zip(receipts.as_ref()).map(|(root, authority)| handoff_steer::ReceiptPages { root, authority });
    let read = handoff_history::read(
        &HistoryInputs {
            identity: &identity,
            destination: &destination,
            selected_model_id: &selected,
            verify_manifest: &verify,
            steer: steer.as_ref().map(|store| store as &dyn handoff_steer::SteerReceipts),
            window,
        },
        sources,
    )?;
    Ok(read.unwrap_or_else(|| json!({"messages":[],"completeHistory":false})))
}

/// `resolveCodevalancheConversationNativeFork` over the durable lineage
/// reader; any failure is `fresh` (`lineage_unreadable`), as in Node.
pub fn fork(ctx: &AgentContext, scope: &RunScope) -> ForkResolution {
    fork_with(&ShellHandoffSources::bound(ctx, scope), scope)
}
pub fn fork_with(sources: &ShellHandoffSources, scope: &RunScope) -> ForkResolution {
    if scope.conversation_id.starts_with(conversations::RESUME_PREFIX) {
        return ForkResolution::NotForked;
    }
    fork_lineage::resolve(&fork_identity(scope), sources)
}
/// `resolveCodevalancheConversationNativeForkLineage` over the durable
/// lineage reader, for the fork's announcement.
pub fn fork_lineage(ctx: &AgentContext, scope: &RunScope) -> Result<fork_lineage::Lineage, ()> {
    if scope.conversation_id.starts_with(conversations::RESUME_PREFIX) {
        return Ok(fork_lineage::Lineage::NotForked);
    }
    fork_lineage::resolve_lineage(&fork_identity(scope), &ShellHandoffSources::bound(ctx, scope)).map_err(|_| ())
}
fn fork_identity(scope: &RunScope) -> fork_lineage::ForkIdentity {
    fork_lineage::ForkIdentity {
        workspace_id: scope.workspace_id.clone(),
        conversation_id: scope.conversation_id.clone(),
        workspace_root_ref: format!("local:{}", scope.workspace_root.display()),
        actor_id: scope.actor_id.clone(),
    }
}

/// `planCodevalancheCodexNativeFork`: a fork's first Codex turn forks its
/// source's thread through the anchor's turn, when the anchor ran on Codex, no
/// earlier Codex fork attempt here failed, and the source conversation's own
/// record on this account (`read_source`) names that very thread. Anything
/// else (including an unreadable lineage) starts fresh.
pub fn codex_fork(
    ctx: &AgentContext,
    scope: &RunScope,
    read_source: impl FnOnce(&str) -> AgentResult<Option<String>>,
) -> Option<(String, String)> {
    let sources = ShellHandoffSources::bound(ctx, scope);
    let Ok(fork_lineage::Lineage::Origin(origin)) = fork_lineage::resolve_lineage(&fork_identity(scope), &sources) else {
        return None;
    };
    if origin.destination.harness_id != "codex" || origin.failed_attempt("codex").is_some() {
        return None;
    }
    let anchor = origin.codex?;
    let thread = read_source(&origin.source_conversation_id).ok().flatten()?;
    (thread == anchor.thread_id).then_some((thread, anchor.last_turn_id))
}

/// CVX006, the earlier runs' accepted materials a handoff selected
/// (`createCodevalancheConversationHandoffMaterialResolver`): re-read from the
/// bound journal, re-authorized for this conversation and workspace, checked
/// for the target model's image input and materialized for `run_id`
/// (`plan_stores::handoff_resolver`).
pub fn historical_materials(
    ctx: &AgentContext,
    scope: &RunScope,
    facts: &codevalanche_agent_runtime::ports::ModelFacts,
    run_id: &str,
    selected: &[Value],
) -> HistoricalMaterials {
    historical_materials_with_facts(&ShellHandoffSources::bound(ctx, scope), ctx, scope, facts, run_id, selected)
}
pub fn historical_materials_with_facts(
    sources: &ShellHandoffSources,
    ctx: &AgentContext,
    scope: &RunScope,
    facts: &codevalanche_agent_runtime::ports::ModelFacts,
    run_id: &str,
    selected: &[Value],
) -> HistoricalMaterials {
    let choice = &facts.choice;
    let choice_json = json!({"driverId":choice.driver_id,"modelId":choice.model_id,"connectionId":choice.connection_id,"harnessId":choice.harness_id});
    let root_ref = format!("local:{}", scope.workspace_root.display());
    let run = handoff_resolver::ResolverRun {
        run_id,
        tenant_id: &scope.tenant_id,
        user_id: &scope.actor_id,
        policy_actor_id: &scope.actor_id,
        workspace_id: &scope.workspace_id,
        conversation_id: &scope.conversation_id,
        workspace_root_ref: &root_ref,
        choice: &choice_json,
        supports_images: super::agents_owners::reserved_image_support(facts),
    };
    handoff_resolver::resolve(&run, &MaterialPorts { sources, ctx }, selected)
}
struct MaterialPorts<'a> {
    sources: &'a ShellHandoffSources,
    ctx: &'a AgentContext,
}
impl handoff_resolver::ResolverPorts for MaterialPorts<'_> {
    fn durable(&self) -> bool {
        self.sources.journal.is_some()
    }
    fn read_history(&self, identity: &handoff_materials::MaterialIdentity, run_ids: &[String]) -> AgentResult<Value> {
        let journal = self.sources.journal.clone();
        let verify = move |signed: &Value| journal.as_ref().is_some_and(|journal| journal.verify_accepted_attachment_manifest(signed));
        let authorized = self.sources.conversation().ok().flatten().is_some();
        handoff_materials::read(identity, authorized, run_ids, &|run| self.sources.run_log(run), &verify)
    }
    /// `getExactWorkspaceConversation` then `getCodevalancheWorkspace`.
    fn workspace(&self, workspace_id: &str, conversation_id: &str) -> Result<handoff_resolver::WorkspaceAuthority, String> {
        let exact = conversations::get(&self.sources.conversations, workspace_id, conversation_id).ok().flatten();
        if exact.is_none() {
            return Err("attachment_history_not_authorized".into());
        }
        let projects = &self.ctx.projects;
        let manifest = codevalanche_projects::registry::read_manifest_raw(projects, workspace_id).map_err(|e| AgentError::from(e).code)?;
        projects.authorize_workspace(&manifest, "agent.run").map_err(|e| AgentError::from(e).code)?;
        let metadata_root = codevalanche_projects::registry::metadata_root(projects, &manifest).map_err(|e| AgentError::from(e).code)?;
        Ok(handoff_resolver::WorkspaceAuthority {
            workspace_id: manifest["id"].as_str().unwrap_or_default().into(),
            root_dir: PathBuf::from(manifest["rootDir"].as_str().unwrap_or_default()),
            metadata_root,
        })
    }
    fn materialize(
        &self,
        workspace: &handoff_resolver::WorkspaceAuthority,
        run_id: &str,
        batch_id: &str,
        ids: &[String],
        expected: &[Value],
    ) -> Result<Vec<NativeAttachment>, String> {
        let mut projects = self.ctx.projects.clone();
        if projects.now.is_empty() {
            projects.now = self.ctx.now.clone();
        }
        let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
        accepted_material::materialize_accepted(&projects, now_ms, &workspace.metadata_root, &workspace.root_dir, &workspace.workspace_id, batch_id, run_id, ids, expected)
            .map_err(|e| e.code)
    }
}

/// What the handoff knows of the destination model's window: the learned store
/// under the profile's user data directory, and the list the model picker shows,
/// with the signed one from the network over it, read again for each handoff.
pub fn window_sources(values: &std::collections::BTreeMap<String, String>) -> handoff_window::WindowSources {
    use codevalanche_ai_connections::{models::model_window::DeclaredWindows, Context};
    let user_data = values.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(std::path::Path::new).filter(|path| path.is_absolute());
    let context = user_data.and_then(|path| {
        use super::agents_owners_prediction::{NoCustody, NoTransport};
        Context::new(path.to_path_buf(), values.clone(), 0, std::sync::Arc::new(NoTransport), std::sync::Arc::new(NoCustody)).ok()
    });
    let mut sources = handoff_window::WindowSources::from_user_data_dir(user_data);
    sources.declared = context.map(|context| Box::new(move || DeclaredWindows::current(&context)) as Box<dyn Fn() -> DeclaredWindows + Send + Sync>);
    sources
}

#[cfg(test)]
#[path = "agents_owners_history_tests.rs"]
mod tests;
