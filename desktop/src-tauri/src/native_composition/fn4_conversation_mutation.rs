//! FN-4's conversation mutation owner (`services::ConversationMutation`) over
//! FN-3's prompt-queue authority: archive, unarchive and delete hold the
//! conversation's queue first, as the conversation route does
//! (`holdWorkspaceConversationPromptQueue`,
//! `workspaceConversationQueueHold.ts`).
//!
//! The hold: only a listed conversation (existing, not deleted) whose queue
//! ledger exists is held; an unarchive only while it is archived. A person's
//! archive or delete pauses the queue under its own actor when a row is
//! waiting or a claim has not started; a background archive
//! (`refuse_held_work`) pauses nothing and is refused while anything is
//! queued. A queue that cannot be read or paused refuses the mutation with
//! the incumbent's sentence.
//!
//! Retirement after the summary commits: the incumbent ends Claude processes
//! it parked for the conversation (`retireClaudeCliSessionProcessesForConversation`)
//! and cancels the agent's wake-ups (`cancelCodevalancheWakesForConversation`),
//! both best effort (a failure is swallowed). The native runtime parks no
//! Claude work (`agents_owners_plans::parked` is none); its wake-ups are the
//! shell's own service (`agents_tools_wake::cancel_conversation`, FN-3 L4a),
//! cancelled here. Node's own parked work belongs to runs Node started,
//! which this owner cannot reach.
use super::agents_owners::pause_queue_as;
use codevalanche_agent_runtime::workspace::{queue, queue_ledger_files as files};
use codevalanche_conversations::{
    archive::Admission,
    services::ConversationMutation,
    Context, Error, Result,
};
use serde_json::Value;

struct Held;
impl Admission for Held {
    /// The hold is durable on the queue; nothing is reserved beyond it.
    fn check_current(&self) -> Result<()> {
        Ok(())
    }
}

/// `protectsARow`: a waiting row, or a claim whose run has not started.
fn protects_a_row(snapshot: &Value) -> bool {
    snapshot["rows"].as_array().is_some_and(|rows| !rows.is_empty())
        || snapshot["claims"]
            .as_array()
            .is_some_and(|claims| claims.iter().any(|claim| claim["delivery"]["startedAt"].is_null()))
}
fn count(snapshot: &Value, key: &str) -> usize {
    snapshot[key].as_array().map_or(0, Vec::len)
}

pub struct RuntimeConversationMutation {
    /// The profile whose wake-up store the cancel rewrites.
    pub wake_store: Option<std::path::PathBuf>,
}
impl RuntimeConversationMutation {
    /// `readQueueOfListedConversation` then the pause; `None` when there is
    /// nothing a hold protects.
    fn hold(ctx: &Context, workspace_id: &str, conversation_id: &str, actor: &str, refuse: bool) -> std::result::Result<Option<Value>, ()> {
        let manifest = codevalanche_projects::registry::get_with_request_manifest_source(&ctx.projects, workspace_id).map_err(|_| ())?;
        let root = ctx.projects.metadata_root(&manifest).map_err(|_| ())?;
        let Some(names) = files::presence(&files::directory(&root)).map_err(|_| ())? else {
            return Ok(None);
        };
        if !files::present(&names, conversation_id).map_err(|_| ())? {
            return Ok(None);
        }
        let Some(conversation) =
            codevalanche_conversations::conversations::get(ctx, workspace_id, conversation_id).map_err(|_| ())?
        else {
            return Ok(None);
        };
        if actor == "conversation-unarchived" && conversation["archived"] != true {
            return Ok(None);
        }
        let snapshot = queue::read(&ctx.projects, &manifest, conversation_id).map_err(|_| ())?;
        if !refuse && protects_a_row(&snapshot) {
            pause_queue_as(&ctx.projects, &manifest, conversation_id, actor).map_err(|_| ())?;
        }
        Ok(Some(snapshot))
    }
}
impl ConversationMutation for RuntimeConversationMutation {
    fn reserve(
        &self,
        ctx: &Context,
        workspace_id: &str,
        conversation_id: &str,
        actor: &str,
        refuse_held_work: bool,
    ) -> Result<Box<dyn Admission>> {
        let queue = Self::hold(ctx, workspace_id, conversation_id, actor, refuse_held_work).map_err(|()| {
            let verb = actor.strip_prefix("conversation-").unwrap_or(actor);
            let step = if refuse_held_work { "read" } else { "paused" };
            Error::new(
                500,
                "",
                &format!("The prompts queued in this conversation could not be {step}, so it was not {verb}."),
            )
        })?;
        if refuse_held_work
            && queue.is_some_and(|q| count(&q, "rows") + count(&q, "claims") + count(&q, "steering") > 0)
        {
            return Err(Error::new(
                500,
                "",
                "Conversation changed since this retention action was planned: it holds queued prompts.",
            ));
        }
        Ok(Box::new(Held))
    }
    fn retire_retained_and_cancel_wakes(&self, ctx: &Context, workspace_id: &str, conversation_id: &str) -> Result<()> {
        // W6 item 17: the agent's wake-ups and monitors close with the conversation.
        super::agents_tools_wake::cancel_conversation(self.wake_store.as_deref(), workspace_id, conversation_id);
        // Check of 1.1.58: and so do its running turns (one waiting for the
        // local engine, or holding it, would otherwise keep it).
        super::agents::stop_conversation_runs(ctx, workspace_id, conversation_id);
        Ok(())
    }
    fn conversation_erased(&self, ctx: &Context, workspace_id: &str, conversation_id: &str) {
        // Delete is permanent (Maintainer, 13 Nov 2026): its queued prompts go with it,
        if let Ok(manifest) = codevalanche_projects::registry::get_with_request_manifest_source(&ctx.projects, workspace_id) {
            use codevalanche_conversations::archive::ArchiveEvidence as _;
            let _ = super::fn4_archive_evidence::RuntimeArchiveEvidence.remove_purged_queue(ctx, &manifest, conversation_id);
        }
        // and a project's Coordinator record of the agent ends, wherever the delete came from.
        if let Some(missions) = super::missions::engine() {
            let _ = missions.on_conversation_deleted(workspace_id, conversation_id);
        }
        forget_elsewhere(ctx, workspace_id, conversation_id);
    }
}

/// What a deleted chat's other owners keep of it, after Delete chat and after
/// a delete from the archive alike.
pub(super) fn forget_elsewhere(ctx: &Context, workspace_id: &str, conversation_id: &str) {
    // The agent journal forgets the chat too (Maintainer, 24 Nov 2026): its runs
    // are named, and a compaction pass soon empties their text.
    if let Some(runtime) = super::agents::composed_runtime() {
        runtime.retire_erased_conversation(&ctx.projects, workspace_id, conversation_id);
        forget_in_journal(&runtime.store, workspace_id, conversation_id, FORGET_DELAY);
    }
    // Retire bindings after private copies and individually attested transcripts.
    forget_cli_copies_later(ctx, workspace_id, conversation_id, FORGET_DELAY);
}

/// Verified copies first, then the bindings. Retry locked copies at startup.
pub(super) fn forget_cli_copies(ctx: &Context, chats: &codevalanche_conversations::archive::cli_copies::Chats) -> codevalanche_conversations::archive::cli_copies::Forgotten {
    use codevalanche_agent_runtime::runtime::plan_stores::{claude_sessions, codex_threads};
    let out = codevalanche_conversations::archive::cli_copies::forget(ctx, chats);
    let profile = &ctx.projects.profile_dir;
    let mut unrecorded = 0;
    for (workspace, chat) in &out.claude_done {
        unrecorded += usize::from(claude_sessions::forget_conversation(&profile.join(claude_sessions::STORE_FILE_NAME), workspace, chat).unwrap_or(false));
    }
    for (workspace, chat) in &out.codex_done {
        unrecorded += usize::from(codex_threads::forget_conversation(&codex_threads::store_path_in(profile), workspace, chat).unwrap_or(false));
    }
    if out.files + out.rows + out.left_for_later + unrecorded > 0 {
        crate::logging::info(
            "Local provider bindings and verified copies of deleted chats processed",
            Some(serde_json::json!({ "files": out.files, "rows": out.rows, "chats": unrecorded, "leftForLater": out.left_for_later })),
        );
    }
    out
}

/// After `delay`, on its own thread: the chat's stopped tool has written its
/// last lines by then. The delete does not wait for it.
fn forget_cli_copies_later(ctx: &Context, workspace_id: &str, conversation_id: &str, delay: std::time::Duration) -> Option<std::thread::JoinHandle<()>> {
    let chats = codevalanche_conversations::archive::cli_copies::Chats::from([(
        workspace_id.trim().to_owned(),
        std::collections::BTreeSet::from([conversation_id.trim().to_owned()]),
    )]);
    let ctx = ctx.clone();
    std::thread::Builder::new()
        .name("cli-copies-forget".into())
        .spawn(move || {
            std::thread::sleep(delay);
            forget_cli_copies(&ctx, &chats);
        })
        .ok()
}

/// Time for the chat's stopped runs to write their last event first.
pub(super) const FORGET_DELAY: std::time::Duration = std::time::Duration::from_secs(30);
/// Passes in a row after a deletion: enough to finish an archive job a
/// killed pass left (a real journal needed 17) before the chat is emptied.
pub(super) const FORGET_PASSES: usize = 32;

/// Names the conversation's runs in the journal's forgotten list and, when
/// any is new, runs one compaction pass after `delay` on its own thread. A
/// run still ending then is covered by the hourly pass: the list stays pending.
fn forget_in_journal(store: &std::sync::Arc<codevalanche_agent_runtime::RuntimeStore>, workspace_id: &str, conversation_id: &str, delay: std::time::Duration) -> Option<std::thread::JoinHandle<()>> {
    // The project and the chat: every project has a chat called `default`.
    match store.forget_conversation(workspace_id, conversation_id) {
        Ok(0) => None,
        Ok(_) => {
            let store = std::sync::Arc::downgrade(store);
            std::thread::Builder::new()
                .name("journal-forget".into())
                .spawn(move || {
                    std::thread::sleep(delay);
                    let Some(store) = store.upgrade() else { return };
                    if let Err(error) = store.forget_now(FORGET_PASSES) {
                        crate::logging::warn("Journal pass after a deleted chat failed; the hourly pass retries.", Some(serde_json::json!({ "code": error.code })));
                    }
                })
                .ok()
        }
        Err(error) => {
            crate::logging::warn("Deleted chat not named in the journal.", Some(serde_json::json!({ "code": error.code })));
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Delete retires the app binding and leaves external history intact.
    #[test]
    fn delete_retires_only_the_local_claude_binding() {
        use codevalanche_agent_runtime::runtime::plan_stores::claude_sessions;
        let temp = tempfile::tempdir().unwrap();
        let real = temp.path().canonicalize().unwrap();
        let (profile, home) = (real.join("profile"), real.join("home"));
        std::fs::create_dir_all(&profile).unwrap();
        let ctx = Context::new(codevalanche_projects::ProjectsContext {
            storage_root: real.join("workspaces"),
            profile_dir: profile.clone(),
            home_dir: home.clone(),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-11-24T00:00:00.000Z".into(),
            authorization: None,
        });
        let store = profile.join(claude_sessions::STORE_FILE_NAME);
        let config = home.join(".claude");
        let session = |conversation: &str, word: &str| {
            let record = claude_sessions::upsert(&store, &claude_sessions::UpsertInput {
                workspace_id: "cws_one".into(),
                conversation_id: conversation.into(),
                model_id: "opus".into(),
                credential_fingerprint: "fingerprint".into(),
                session_id: claude_sessions::new_session_id(),
                account_scope: Some(claude_sessions::AccountScope { account_ref: "account".into(), config_dir: config.to_string_lossy().into_owned() }),
            }, None).unwrap();
            let transcript = config.join("projects/C--repo").join(format!("{}.jsonl", record.session_id));
            std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
            std::fs::write(&transcript, word).unwrap();
            transcript
        };
        let (gone, kept) = (session("conv_doomed", "ZEBRADOOMED"), session("conv_live", "ZEBRALIVE"));
        forget_cli_copies_later(&ctx, "cws_one", " conv_doomed ", std::time::Duration::ZERO).unwrap().join().unwrap();
        assert_eq!(std::fs::read_to_string(gone).unwrap(), "ZEBRADOOMED");
        assert!(kept.exists(), "the other chat keeps its transcript");
        let rows = std::fs::read_to_string(&store).unwrap();
        assert!(!rows.contains("conv_doomed") && rows.contains("conv_live"), "{rows}");
    }

    #[test]
    fn a_hold_protects_waiting_rows_and_unstarted_claims() {
        let snapshot = |rows: Value, claims: Value| serde_json::json!({"rows": rows, "claims": claims, "steering": []});
        assert!(!protects_a_row(&snapshot(serde_json::json!([]), serde_json::json!([]))));
        assert!(protects_a_row(&snapshot(serde_json::json!([{}]), serde_json::json!([]))));
        assert!(protects_a_row(&snapshot(serde_json::json!([]), serde_json::json!([{"delivery":{"startedAt":null}}]))));
        assert!(!protects_a_row(&snapshot(
            serde_json::json!([]),
            serde_json::json!([{"delivery":{"startedAt":"2026-10-29T00:00:00.000Z"}}])
        )));
        assert_eq!(count(&serde_json::json!({"steering":[{},{}]}), "steering"), 2);
    }

    #[test]
    fn retirement_cancels_through_the_wake_service_and_never_fails() {
        let temp = tempfile::tempdir().unwrap();
        let projects = codevalanche_projects::ProjectsContext {
            storage_root: temp.path().join("w"),
            profile_dir: temp.path().join("p"),
            home_dir: temp.path().join("h"),
            tenant_id: "t".into(),
            owner_id: "u".into(),
            now: "2026-11-03T00:00:00.000Z".into(),
            authorization: None,
        };
        let owner = RuntimeConversationMutation { wake_store: Some(temp.path().join("p")) };
        // No composed runtime in this test process: nothing to cancel, still Ok.
        assert!(owner.retire_retained_and_cancel_wakes(&Context::new(projects), "w", "c").is_ok());
        assert!(!temp.path().join("p").join(super::super::agents_tools_wake::STORE_FILE).exists());
    }

    #[test]
    fn a_deleted_chat_is_forgotten_in_the_journal_by_one_pass() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("journal");
        std::fs::create_dir_all(&root).unwrap();
        let store = codevalanche_agent_runtime::RuntimeStore::open(codevalanche_agent_runtime::JournalConfig {
            root_dir: root.canonicalize().unwrap(),
            owner_id: "forget-test".into(),
            external_key: None,
            created_at: "2026-11-24T00:00:00.000Z".into(),
        })
        .unwrap();
        for (run, conversation, word) in [("run_a_1", "conv_doomed", "ZEBRAGONE"), ("run_b_1", "conv_kept", "ZEBRASTAYS")] {
            store.append(run, "run.started", &serde_json::json!({"actor":{"id":"local-user","kind":"local_user"},
                "workspace":{"id":"w","rootRef":"local:C:/repo","conversationId":conversation},"goal":word,"permissionSnapshot":[]}),
                "2026-11-24T10:00:00.000Z").unwrap();
            store.append(run, "run.finished", &serde_json::json!({"summary": format!("{word} done")}), "2026-11-24T10:00:01.000Z").unwrap();
        }
        assert!(forget_in_journal(&store, "w", "conv_none", std::time::Duration::ZERO).is_none(), "a chat without runs starts no pass");
        // The same chat id in another project is another chat: nothing is named for it.
        assert!(forget_in_journal(&store, "w_other", "conv_doomed", std::time::Duration::ZERO).is_none(), "another project's chat of the same id");
        forget_in_journal(&store, "w", "conv_doomed", std::time::Duration::ZERO).unwrap().join().unwrap();
        let events = std::fs::read_to_string(root.join("events.jsonl")).unwrap();
        assert!(!events.contains("ZEBRAGONE"), "{events}");
        assert!(events.contains("ZEBRASTAYS"));
        store.drain_for_shutdown().unwrap();
    }
}
