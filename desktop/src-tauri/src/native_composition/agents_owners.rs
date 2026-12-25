//! FN-3's production owners over stores that already have a native owner:
//! FN-4's conversation and message store, the workspace prompt-queue ledger
//! and the run journal's own audit key. Each is the store's incumbent
//! behaviour (cited per method), never a guess from disk.
use codevalanche_agent_runtime::{
    http::runs::start::{RunStartConversations, QUEUE_CLAIM_ACTIVE},
    ports::ModelFacts,
    runtime::{
        accepted_material::{ImageSupport, ImageSupportOwner},
        receipts, ArchiveDeletion, ConversationOwner, RunQueue, RunScope, SharedReceipts,
        TranscriptWrite,
    },
    workspace::{
        ports::{self as workspace_ports, QueueRunOwner, Scope},
        queue,
    },
    AgentContext, AgentError, AgentResult,
};
use codevalanche_conversations::messages;
#[path = "agents_owners_transcript.rs"]
pub(super) mod transcript;
use codevalanche_projects::{registry, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// `String.prototype.trim`.
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| {
        matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

/// FN-4's store context for a request the ingress already admitted.
fn store(ctx: &AgentContext) -> codevalanche_conversations::Context {
    let mut projects = ctx.projects.clone();
    if projects.now.is_empty() {
        projects.now = ctx.now.clone();
    }
    codevalanche_conversations::Context::new(projects)
}

/// The registered workspace and its root as the start route binds it
/// (`local:<rootDir>`, the incumbent's `path.resolve(rootDir)`), after the
/// session's authorization and a physical check of the root.
fn workspace(ctx: &ProjectsContext, workspace_id: &str) -> ProjectsResult<(Value, PathBuf)> {
    let manifest = registry::get_with_request_manifest_source(ctx, workspace_id)?;
    ctx.authorize_workspace(&manifest, "agent.run")?;
    let physical = ctx.root(&manifest)?;
    let registered = manifest["rootDir"]
        .as_str()
        .map(js_trim)
        .filter(|root| !root.is_empty() && Path::new(root).is_absolute())
        .map(PathBuf::from)
        .unwrap_or(physical);
    Ok((manifest, registered))
}

/// `readWorkspaceArchiveDeletionRecordsAtRoot` at the authorized metadata
/// root, with the ledger's own schema: a missing file is empty; a blank,
/// malformed or invalid one is an error, never "no deletions".
pub fn archive_deletions_at(metadata_root: &Path) -> AgentResult<Vec<ArchiveDeletion>> {
    let invalid = || AgentError::new(500, "workspace_archive_deletions_invalid", "workspace_archive_deletions_invalid");
    let file = codevalanche_projects::fs::checked_path(metadata_root, ".creator/archive-deletions.json", false)?;
    let bytes = match std::fs::read(&file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let rows: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let rows = rows.as_array().ok_or_else(invalid)?;
    rows.iter()
        .map(|row| {
            let conversation = row["conversationId"].as_str().filter(|id| (1..=96).contains(&id.encode_utf16().count()));
            let deleted = row["deletedAt"]
                .as_str()
                .is_some_and(|at| at.ends_with('Z') && time::OffsetDateTime::parse(at, &time::format_description::well_known::Rfc3339).is_ok());
            let run_ids = row["runIds"].as_array().and_then(|ids| {
                ids.iter().map(|id| id.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>()
            });
            match (conversation, row["projectId"].is_string() && deleted, run_ids) {
                (Some(conversation), true, Some(run_ids)) => Ok(ArchiveDeletion {
                    conversation_id: conversation.to_owned(),
                    run_ids,
                }),
                _ => Err(invalid()),
            }
        })
        .collect()
}

/// FN-4's conversations for runs: scope resolution, tombstones, the first
/// prompt's new conversation and the run's transcript rows.
pub struct Fn4RunConversations;
impl Fn4RunConversations {
    fn scope(&self, ctx: &AgentContext, workspace_id: &str, conversation_id: Option<&str>) -> AgentResult<(RunScope, Value)> {
        let (manifest, root) = workspace(&ctx.projects, workspace_id)?;
        // The run's chat id, trimmed; a run without one belongs to no chat.
        let conversation = messages::normalize_id(conversation_id.unwrap_or(""));
        Ok((
            RunScope {
                tenant_id: ctx.projects.tenant_id.clone(),
                actor_id: ctx.projects.owner_id.clone(),
                workspace_id: manifest["id"].as_str().unwrap_or(workspace_id).to_owned(),
                workspace_root: root,
                conversation_id: conversation,
            },
            manifest,
        ))
    }
}
impl ConversationOwner for Fn4RunConversations {
    fn archive_deletions(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Vec<ArchiveDeletion>> {
        let (manifest, _) = workspace(&ctx.projects, &scope.workspace_id)?;
        archive_deletions_at(&ctx.projects.metadata_root(&manifest)?)
    }
    fn read_scope(&self, ctx: &AgentContext, workspace_id: &str, conversation_id: Option<&str>, _: Option<&str>) -> AgentResult<RunScope> {
        Ok(self.scope(ctx, workspace_id, conversation_id)?.0)
    }
    /// n10 V1: the run list asks for many conversations of one workspace.
    /// The workspace (its registry entry, `agent.run` and the physical root)
    /// is opened once for all of them, at this call; each scope is then the
    /// one `read_scope` gives. Nothing is kept after the call.
    fn read_scopes(&self, ctx: &AgentContext, workspace_id: &str, conversation_ids: &[Option<&str>]) -> Vec<AgentResult<RunScope>> {
        match workspace(&ctx.projects, workspace_id) {
            Err(error) => {
                let error = AgentError::from(error);
                conversation_ids.iter().map(|_| Err(error.clone())).collect()
            }
            Ok((manifest, root)) => conversation_ids
                .iter()
                .map(|conversation| {
                    Ok(RunScope {
                        tenant_id: ctx.projects.tenant_id.clone(),
                        actor_id: ctx.projects.owner_id.clone(),
                        workspace_id: manifest["id"].as_str().unwrap_or(workspace_id).to_owned(),
                        workspace_root: root.clone(),
                        conversation_id: messages::normalize_id(conversation.unwrap_or("")),
                    })
                })
                .collect(),
        }
    }
    /// `assertWorkspaceConversationNotPermanentlyDeleted`: a purged
    /// conversation never takes a new run. Materialization is the
    /// transcript append's (`touch`), as it is the incumbent's.
    fn resolve(&self, ctx: &AgentContext, workspace_id: &str, conversation_id: Option<&str>, _: Option<&str>) -> AgentResult<RunScope> {
        let (scope, manifest) = self.scope(ctx, workspace_id, conversation_id)?;
        let purged = archive_deletions_at(&ctx.projects.metadata_root(&manifest)?)?;
        if purged.iter().any(|row| row.conversation_id == scope.conversation_id) {
            return Err(AgentError::new(404, "not_found", "Conversation not found."));
        }
        Ok(scope)
    }
    /// `readWorkspaceConversationDeletion(...) !== null` (#184): a tombstone
    /// (purged) or an index row with `deletedAt` (deleted, restorable).
    fn conversation_gone(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<bool> {
        let (manifest, _) = workspace(&ctx.projects, &scope.workspace_id)?;
        if archive_deletions_at(&ctx.projects.metadata_root(&manifest)?)?.iter().any(|row| row.conversation_id == scope.conversation_id) {
            return Ok(true);
        }
        Ok(codevalanche_conversations::conversations::is_deleted(&store(ctx), &scope.workspace_id, &scope.conversation_id)?)
    }
    /// The run's rows through FN-4's runtime append: provenance is stamped
    /// by the store for the exact `desktop-run-<role>:<runId>` ids only, and
    /// the store's own dedupe keeps a repeated write idempotent.
    fn persist(&self, ctx: &AgentContext, write: &TranscriptWrite) -> AgentResult<()> {
        transcript::persist(ctx, write).inspect_err(|error| {
            // The run's own result is safe; recovery adds the row later. Until
            // then this line is the only trace of why the chat lacks it.
            eprintln!("[codevalanche] The {} row of run {} could not be saved in its conversation: {}", write.role, write.run_id, error.code);
        })
    }
    fn forget(&self, ctx: &AgentContext, scope: &RunScope, message_id: &str) -> AgentResult<()> {
        Ok(messages::remove_runtime_row(&store(ctx), &scope.workspace_id, &scope.conversation_id, message_id)?)
    }
    fn recorded_run_replies(&self, ctx: &AgentContext, scope: &RunScope, runs: &[&str]) -> AgentResult<Vec<bool>> {
        Ok(messages::recorded_run_replies(&store(ctx), &scope.workspace_id, &scope.conversation_id, runs)?)
    }
    fn recorded_send_prompts(&self, ctx: &AgentContext, scope: &RunScope, runs: &[&str]) -> AgentResult<Vec<bool>> {
        Ok(messages::recorded_send_prompts(&store(ctx), &scope.workspace_id, &scope.conversation_id, runs)?)
    }
}
/// `createWorkspaceConversation` for a first prompt: no title (the store's
/// "New conversation"), the id derived from the key when there is one.
impl RunStartConversations for Fn4RunConversations {
    fn create(&self, ctx: &AgentContext, workspace_id: &str, idempotency_key: Option<&str>) -> AgentResult<String> {
        let input = match idempotency_key {
            Some(key) => json!({ "idempotencyKey": key }),
            None => json!({}),
        };
        let row = codevalanche_conversations::conversations::create(&store(ctx), workspace_id, &input)?;
        row["id"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| AgentError::new(500, "conversation_create_invalid", "conversation_create_invalid"))
    }
}
/// `normalizePromptQueueConversationId`: the queue ledger's own id rule.
/// Deletion of a dispatching conversation is the reducer's refusal.
impl workspace_ports::ConversationOwner for Fn4RunConversations {
    fn canonical_id(&self, _: &ProjectsContext, _: &Value, id: &str, _: bool) -> ProjectsResult<String> {
        let id = id.trim();
        if id.is_empty() || id.encode_utf16().count() > 96 {
            return Err(ProjectsError::new(400, "workspace_prompt_queue_conversation_invalid", "workspace_prompt_queue_conversation_invalid"));
        }
        Ok(id.to_owned())
    }
    /// `withSession`'s conversation door: a purged conversation is a 404
    /// ("Not found.") for every method, before the route's own work.
    fn assert_not_purged(&self, ctx: &ProjectsContext, manifest: &Value, id: &str) -> ProjectsResult<()> {
        let purged = archive_deletions_at(&ctx.metadata_root(manifest)?).map_err(|e| ProjectsError::new(e.status, e.code, e.message))?;
        if purged.iter().any(|row| row.conversation_id == id) {
            return Err(ProjectsError::new(404, "not_found", "Not found."));
        }
        Ok(())
    }
}

/// A pause never reaches its queue owner (only claims and clears do); any
/// call here is a refusal, never a granted claim.
struct PauseOnly;
fn pause_only() -> ProjectsError {
    ProjectsError::new(409, "prompt_queue_refusal", "queue_owner_unavailable")
}
impl QueueRunOwner for PauseOnly {
    fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn workspace_ports::QueueAdmissionGuard + 'a>> {
        Err(pause_only())
    }
    fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
        Err(pause_only())
    }
    fn run_status(&self, _: &Scope<'_>, _: &str, _: &str) -> ProjectsResult<workspace_ports::QueueRunStatus> {
        Err(pause_only())
    }
    fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<workspace_ports::ClaimRecoveryEvidence> {
        Err(pause_only())
    }
    fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Err(pause_only())
    }
    fn wake(&self, _: &Scope<'_>) {}
}

/// `pauseWorkspacePromptQueue`: read, return when already paused, apply one
/// `pause` intent keyed by the observed generation and sequence (recorded
/// under `actor`), and retry only a stale read, three times.
pub(crate) fn pause_queue_as(projects: &ProjectsContext, manifest: &Value, conversation: &str, actor: &str) -> AgentResult<()> {
    for _ in 0..3 {
        let current = queue::read(projects, manifest, conversation)?;
        // 1.1.70 review #13: messages already held after a failed run become
        // the person's own Stop; a queue already stopped is left as it is.
        if current["dispatchPaused"] == true && current["dispatchPauseReason"].as_str().is_none_or(|r| r == "stopped") {
            return Ok(());
        }
        let intent = json!({
            "kind": "pause",
            "expectedGeneration": current["queueGeneration"],
            "expectedSequence": current["sequence"],
            "idempotencyKey": format!(
                "pause:{}:{}",
                current["queueGeneration"].as_str().unwrap_or(""),
                current["sequence"]
            ),
        });
        match queue::apply_as(projects, manifest, conversation, &intent, &PauseOnly, actor) {
            Ok(_) => return Ok(()),
            Err(error) if error.code == "prompt_queue_refusal" && error.message.starts_with("stale_") => continue,
            Err(error) => {
                let reason = format!("queue_pause_failed:{}", error.message);
                return Err(AgentError::new(500, reason.clone(), reason));
            }
        }
    }
    Err(AgentError::new(500, "queue_pause_failed:concurrent_changes", "queue_pause_failed:concurrent_changes"))
}

/// The workspace prompt queue as the run's contention owner.
pub struct PromptQueueRunQueue;
impl RunQueue for PromptQueueRunQueue {
    /// `admitCodevalancheDesktopDirectRun`: a direct start contends with the
    /// conversation's queue claims. A queued start carries the claim the
    /// queue binding verifies under the ledger lock, so it is not refused by
    /// its own claim.
    fn assert_admissible(&self, ctx: &AgentContext, scope: &RunScope, start: &Value) -> AgentResult<()> {
        if !start["workspace"]["queueClaim"].is_null() {
            return Ok(());
        }
        let (manifest, _) = workspace(&ctx.projects, &scope.workspace_id)?;
        let snapshot = queue::read(&ctx.projects, &manifest, &scope.conversation_id)?;
        if snapshot["claims"].as_array().is_some_and(|claims| !claims.is_empty()) {
            return Err(AgentError::new(409, QUEUE_CLAIM_ACTIVE, QUEUE_CLAIM_ACTIVE));
        }
        Ok(())
    }
    /// `pauseWorkspacePromptQueue`: read, return when already paused, apply
    /// one `pause` intent keyed by the observed generation and sequence, and
    /// retry only a stale read, three times.
    fn pause(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<()> {
        let (manifest, _) = workspace(&ctx.projects, &scope.workspace_id)?;
        pause_queue_as(&ctx.projects, &manifest, &scope.conversation_id, &ctx.projects.owner_id)
    }
    /// A run's end asks the wakeup to settle and dispatch
    /// (`requestCodevalancheDesktopPromptQueueSettleWake`); deferred inside a
    /// running wakeup, a no-op until the shell's waker is installed.
    fn wake(&self, _: &RunScope) {
        codevalanche_agent_runtime::workspace::queue_tick::request_settle_wake(None);
    }
}

/// The steer receipt authority over the run journal, keyed with the
/// journal's own audit secret exactly as `readCodevalancheSteerHistoryReceiptPage`
/// reads it: a signed journal is required, and the key must match the
/// manifest's key id. Read after the journal is held, never generated here.
pub fn journal_receipts(root: &Path) -> Option<SharedReceipts> {
    let root = root.canonicalize().ok()?;
    let manifest: Value = serde_json::from_slice(&std::fs::read(root.join("manifest.json")).ok()?).ok()?;
    let audit = manifest.get("audit").filter(|audit| audit.is_object())?;
    let key_path = if audit["keyStorage"] == "external_file" {
        PathBuf::from(audit["keyPath"].as_str()?)
    } else {
        root.join("events.audit.key")
    };
    let secret = String::from_utf8(std::fs::read(key_path).ok()?).ok()?.trim().to_owned();
    let key_id = format!("{:x}", Sha256::digest(secret.as_bytes()));
    if secret.is_empty() || audit["keyId"].as_str() != Some(&key_id[..16]) {
        return None;
    }
    receipts::shared(&root, receipts::ReceiptKey::new(secret).ok()?).ok()
}

/// `codevalancheComputerUseModelSeesImages`, the incumbent's modality
/// answer for accepted attachments (`_acceptedAttachmentProducer.ts`): by
/// driver, and for open model families by a vision-naming model id.
pub fn model_sees_images(driver_id: &str, model_id: &str) -> bool {
    let driver = js_trim(driver_id).to_lowercase();
    let model = js_trim(model_id).to_lowercase();
    let matches = |pattern: &str| regex::Regex::new(pattern).is_ok_and(|re| re.is_match(&model));
    let names_vision = matches(r"(?:^|[-_./:])(?:vl|vision|llava|pixtral|moondream|minicpm-v|internvl)(?:$|[-_./:\d])")
        || matches(r"qwen[\d.]*-?vl");
    match driver.as_str() {
        "anthropic-cli" | "anthropic" | "gemini" => true,
        "codex" | "openai" => {
            model.is_empty()
                || !matches(r"^(?:gpt-3\.5|text-|davinci|babbage|o1-mini|o3-mini|gpt-oss)|embedding|whisper|tts|audio")
        }
        "grok" => names_vision || (matches("grok-4") && !matches("code")),
        "meta" => names_vision || matches("llama-4"),
        "zai" | "zai-plan" => names_vision || matches(r"glm-[\d.]+v"),
        "moonshot" | "lmstudio" | "openai-compatible-local" => names_vision,
        _ => false,
    }
}
// Only the installed local model's projected receipt can vouch for a
// vision adapter. A suggestive model name or a remote flag is insufficient.
fn accepts_image_attachment(driver: &str, model: &str, sees_images: bool) -> bool {
    if driver == "creator-local" { sees_images } else { model_sees_images(driver, model) }
}

pub(super) fn reserved_image_support(facts: &ModelFacts) -> bool {
    facts.local_image_input().unwrap_or_else(|| {
        accepts_image_attachment(&facts.choice.driver_id, &facts.choice.model_id, false)
    })
}

pub struct ModelImageSupport;
impl ImageSupportOwner for ModelImageSupport {
    fn supports_images(&self, _: &AgentContext, facts: &ModelFacts) -> AgentResult<ImageSupport> {
        Ok(if reserved_image_support(facts) {
            ImageSupport::Supported
        } else {
            ImageSupport::Unsupported
        })
    }
}

#[cfg(test)]
#[path = "agents_owners_tests.rs"]
mod tests;
