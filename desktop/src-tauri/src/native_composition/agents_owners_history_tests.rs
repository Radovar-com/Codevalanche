//! The handoff history and fork lineage over a synthetic profile: FN-4's real
//! conversation store, a real signed run journal and the production
//! transcript writer. No provider, CLI or account is touched.
use super::*;
use crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization;
use codevalanche_agent_runtime::{
    ports::ModelChoice,
    runtime::{ConversationOwner, TranscriptWrite},
    JournalConfig,
};
use codevalanche_projects::{registry, ProjectsContext};
use std::collections::BTreeMap;

const TENANT: &str = "local-dev";
const USER: &str = "local-user";

struct Fixture {
    _temp: tempfile::TempDir,
    profile: PathBuf,
    storage: PathBuf,
    home: PathBuf,
    workspace: String,
    root: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(temp.path()).unwrap();
        let (profile, storage, home) = (base.join("profile"), base.join("workspaces"), base.join("home"));
        for dir in [&profile, &storage, &home] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let ctx = ProjectsContext {
            storage_root: storage.clone(),
            profile_dir: profile.clone(),
            home_dir: home.clone(),
            tenant_id: TENANT.into(),
            owner_id: USER.into(),
            now: "2026-10-29T10:00:00.000Z".into(),
            authorization: None,
        };
        let made = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"History fixture"})).unwrap();
        let workspace = made["workspace"]["id"].as_str().unwrap().to_owned();
        let root = PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
        Self { _temp: temp, profile, storage, home, workspace, root }
    }
    fn projects(&self) -> ProjectsContext {
        ProjectsContext {
            storage_root: self.storage.clone(),
            profile_dir: self.profile.clone(),
            home_dir: self.home.clone(),
            tenant_id: TENANT.into(),
            owner_id: USER.into(),
            now: "2026-10-29T10:00:00.000Z".into(),
            authorization: Some(Arc::new(LocalDevWorkspaceAuthorization)),
        }
    }
    fn ctx(&self) -> AgentContext {
        AgentContext { projects: self.projects(), request_id: "req_fixture".into(), now: "2026-10-29T10:00:00.000Z".into() }
    }
    fn scope(&self, conversation: &str) -> RunScope {
        RunScope {
            tenant_id: TENANT.into(),
            actor_id: USER.into(),
            workspace_id: self.workspace.clone(),
            workspace_root: self.root.clone(),
            conversation_id: conversation.into(),
        }
    }
    fn store(&self) -> Arc<RuntimeStore> {
        RuntimeStore::open(JournalConfig {
            root_dir: self.profile.join("journal"),
            owner_id: "fn3-history-fixture".into(),
            external_key: None,
            created_at: "2026-10-29T10:00:00.000Z".into(),
        })
        .unwrap()
    }
    fn conversation(&self) -> String {
        let conversations = codevalanche_conversations::Context::new(self.projects());
        conversations::create(&conversations, &self.workspace, &json!({})).unwrap()["id"].as_str().unwrap().to_owned()
    }
}

fn choice() -> ModelChoice {
    ModelChoice { connection_id: "conn_codex".into(), driver_id: "codex".into(), model_id: "gpt-5".into(), harness_id: "codex".into() }
}

#[test]
fn history_uses_the_reserved_image_capability() {
    use codevalanche_agent_runtime::{http::metadata::attachments, runtime::accepted_material};
    use sha2::{Digest, Sha256};
    let fixture = Fixture::new();
    let store = fixture.store();
    let ctx = fixture.ctx();
    let conversation = fixture.conversation();
    let conversations = codevalanche_conversations::Context::new(fixture.projects());
    let body = b"\x89PNG\r\n\x1a\nfixture";
    let uploaded = codevalanche_conversations::attachments::upload(
        &conversations,
        &fixture.workspace,
        &json!({"batchId":"cab_handoff","fileName":"sample.png","mimeType":"image/png","contentBase64":base64::Engine::encode(&base64::engine::general_purpose::STANDARD, body)}),
    )
    .unwrap();
    let id = uploaded["id"].as_str().unwrap().to_owned();
    let (run, tool, at) = ("run_source_turn", "tool_source_turn", "2026-10-29T10:00:01.000Z");
    let root_ref = format!("local:{}", fixture.root.display());
    let source_choice = json!({"harnessId":"claude-code","connectionId":"conn_claude","driverId":"anthropic-cli","modelId":"claude-sonnet"});
    let projects = fixture.projects();
    let manifest = registry::read_manifest_raw(&projects, &fixture.workspace).unwrap();
    let metadata_root = registry::metadata_root(&projects, &manifest).unwrap();
    let ids = vec![id.clone()];
    let resolved = attachments::resolve_material(&projects, &metadata_root, &fixture.workspace, "cab_handoff", run, &ids, None, None, &attachments::NativeAttachmentIntegrity).unwrap();
    let scope = json!({"tenantId":TENANT,"userId":USER,"workspaceId":fixture.workspace,"conversationId":conversation,"runId":run,"messageId":tool,"batchId":"cab_handoff",
        "driverId":"anthropic-cli","modelId":"claude-sonnet","connectionId":"conn_claude","harnessId":"claude-code","harnessConnectionId":null});
    let snapshot = attachments::capture_snapshot(&scope, &resolved, &attachments::NativeAttachmentIntegrity).unwrap();
    let input = json!({"prompt":"Describe the image","attachmentBatchId":"cab_handoff","attachmentIds":ids});
    store
        .append(run, "run.started", &json!({"actor":{"id":USER,"kind":"local_user"},
            "workspace":{"id":fixture.workspace,"rootRef":root_ref,"conversationId":conversation},"permissionSnapshot":[],"engine":{"modelChoice":source_choice}}), at)
        .unwrap();
    store.append(run, "tool.requested", &json!({"toolCallId":tool,"capabilityId":"external_agent.run","providerId":"claude-code","input":input,"cancelPolicy":"boundary_only"}), at).unwrap();
    let evidence = |content: String| json!({"kind":"artifact","toolCallId":tool,"capabilityId":"external_agent.run","providerId":"claude-code","content":content});
    let checkpoint = |phase: &str, delivery: Value| {
        let checkpoint = json!({"format":"codevalanche.attachment_manifest_checkpoint.v1","phase":phase,"snapshot":snapshot,"actorId":USER,"workspaceRootRef":root_ref,
            "requestedInputDigest":accepted_material::input_digest(&input),"nativeInputDigest":accepted_material::input_digest(&input),"deliveryEvidenceDigest":delivery,"observedAt":at});
        codevalanche_projects::fs::json_stringify(&store.sign_accepted_attachment_manifest(&checkpoint).unwrap(), false)
    };
    store.append(run, "evidence.added", &evidence(checkpoint("prepared", Value::Null)), at).unwrap();
    let delivered = accepted_material::delivery_evidence(&snapshot, true);
    store.append(run, "evidence.added", &evidence(delivered.clone()), at).unwrap();
    let digest = format!("{:x}", Sha256::digest(delivered.as_bytes()));
    store.append(run, "evidence.added", &evidence(checkpoint("delivered", json!(digest))), at).unwrap();
    store.append(run, "tool.resolved", &json!({"toolCallId":tool,"capabilityId":"external_agent.run","providerId":"claude-code","output":{}}), at).unwrap();

    let sources = ShellHandoffSources::new(&ctx, &fixture.workspace, &conversation, Some(store.clone()));
    let material = json!({"messageId":"msg_material","runId":run,"snapshotDigest":snapshot["digest"],"source":scope,"attachments":snapshot["attachments"]});
    let mut facts = history_facts();
    facts.choice.driver_id = "creator-local".into();
    facts.choice.model_id = "fixture-vl".into();
    for (run_id, sees) in [("run_visual", true), ("run_text", false)] {
        facts.model = json!({"seesImages":sees});
        let got = historical_materials_with_facts(
            &sources, &ctx, &fixture.scope(&conversation), &facts, run_id, std::slice::from_ref(&material),
        );
        assert!(got.refused.is_empty(), "{:?}", got.refused);
        assert_eq!(got.attachments.len(), 1);
        let file = &got.attachments[0];
        let parts = codevalanche_agent_runtime::runtime::native_plans::codex_input("Check", None, &got.attachments);
        if sees {
            assert_eq!(parts[1]["type"], "localImage");
            assert_eq!(file.bytes.as_deref(), Some(&body[..]));
        } else {
            assert_eq!(parts[1]["type"], "mention");
            assert!(file.bytes.is_none());
        }
    }
}

#[test]
fn a_journaled_run_crosses_into_the_next_runs_history() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ctx = fixture.ctx();
    let conversation = fixture.conversation();
    let run = "run_history_fixture";
    let at = "2026-10-29T10:00:01.000Z";
    let workspace = json!({"id":fixture.workspace,"rootRef":format!("local:{}", fixture.root.display()),"conversationId":conversation});
    store
        .append(run, "run.started", &json!({"runtimeContractVersion":1,"correlationId":"correlation_1","parentRunId":null,"actor":{"id":USER,"kind":"local_user"},
            "workspace":workspace,"goal":"Fix the bug","engine":{"modelChoice":{"harnessId":"codex","connectionId":"conn_codex","driverId":"codex","modelId":"gpt-5"}},
            "permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null,"retryOfRunId":null}), at)
        .unwrap();
    store.append(run, "run.finished", &json!({"reason":"completed"}), at).unwrap();
    for (role, text) in [("user", "Fix the bug"), ("assistant", "Fixed.")] {
        super::super::agents_owners::Fn4RunConversations
            .persist(&ctx, &TranscriptWrite {
                scope: fixture.scope(&conversation),
                run_id: run.into(),
                message_id: format!("desktop-run-{role}:{run}"),
                role: role.into(),
                text: text.into(),
                created_at: at.into(),
                metadata: json!({"modelId":"gpt-5","status":"finished"}),
            })
            .unwrap();
    }
    let sources = ShellHandoffSources::new(&ctx, &fixture.workspace, &conversation, Some(store.clone()));
    let window = handoff_window::WindowSources::default();
    let history = history_with(&sources, &fixture.scope(&conversation), &choice(), Some("run_next"), &window).unwrap();
    // The canonical answer crosses; the run never reached its harness (no
    // external call in its journal), so it holds no session and its prompt
    // has no signed acceptance: the history is honest about being incomplete.
    let messages = history["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0]["id"], format!("desktop-run-assistant:{run}"));
    assert_eq!(messages[0]["body"], "Fixed.");
    assert_eq!(messages[0]["nativeAccepted"], false);
    assert_eq!(messages[0]["nativeSessionKey"], Value::Null);
    assert_eq!(history["completeHistory"], false);
    // The next Send answers the ended run from the store's memory, word for word the same.
    let held = store.handoff_facts().in_use().unwrap();
    assert_eq!((held.runs, held.answered), (1, 0));
    let again = history_with(&sources, &fixture.scope(&conversation), &choice(), Some("run_next"), &window).unwrap();
    assert_eq!(again.to_string(), history.to_string());
    assert_eq!(store.handoff_facts().in_use().unwrap().answered, 1);
    // Not a fork: the lineage reader answers before any run is read.
    assert_eq!(fork_with(&sources, &fixture.scope(&conversation)), ForkResolution::NotForked);
}

#[test]
fn compact_resume_reads_the_signed_source_through_its_anchor_only_once() {
    use codevalanche_agent_runtime::runtime::{native_plans::Continuity, native_plans_context};
    let fixture = Fixture::new();
    let store = fixture.store();
    let ctx = fixture.ctx();
    let old = fixture.conversation();
    let conversations = codevalanche_conversations::Context::new(fixture.projects());
    let model = ModelChoice {
        harness_id: "claude-code".into(), driver_id: "anthropic-cli".into(),
        connection_id: "conn_claude".into(), model_id: "claude-sonnet".into(),
    };
    let turn = |cid: &str, run: &str, prompt: &str, answer: &str, second: u32| {
        let at = format!("2026-10-29T10:00:{second:02}.000Z");
        let end = format!("2026-10-29T10:00:{:02}.000Z", second + 1);
        let tool = format!("call_{run}");
        let workspace = json!({"id":fixture.workspace,"rootRef":format!("local:{}",fixture.root.display()),"conversationId":cid});
        store.append(run, "run.started", &json!({
            "actor":{"id":USER,"kind":"local_user"},"workspace":workspace,"permissionSnapshot":[],
            "engine":{"modelChoice":{"harnessId":model.harness_id,"driverId":model.driver_id,
                "connectionId":model.connection_id,"modelId":model.model_id}}
        }), &at).unwrap();
        store.append(run, "tool.requested", &json!({"toolCallId":tool,"capabilityId":"external_agent.run",
            "providerId":"claude-code","input":{"prompt":prompt,"displayPrompt":prompt},"cancelPolicy":"boundary_only"}), &at).unwrap();
        store.append(run, "tool.resolved", &json!({"toolCallId":tool,"capabilityId":"external_agent.run",
            "providerId":"claude-code","output":{}}), &end).unwrap();
        store.append(run, "run.finished", &json!({"reason":"completed"}), &end).unwrap();
        for (role, words, date) in [("user",prompt,&at), ("assistant",answer,&end)] {
            super::super::agents_owners::Fn4RunConversations.persist(&ctx, &TranscriptWrite {
                scope: fixture.scope(cid), run_id:run.into(), role:role.into(), text:words.into(),
                message_id:format!("desktop-run-{role}:{run}"),created_at:date.clone(),
                metadata:json!({"modelId":"claude-sonnet","status":"finished"}),
            }).unwrap();
        }
    };
    turn(&old, "run_anchor", "Build an offline map", "Decision: keep amber.\nDone: saved.\nOpen: add lakes?", 1);
    let created = conversations::create(&conversations, &fixture.workspace, &json!({
        "idempotencyKey":"resume-fixture", "compactResume":true,
        "forkedFromConversationId":old, "forkedFromMessageId":"desktop-run-assistant:run_anchor",
        "forkedFromRunId":"run_anchor","forkedAt":ctx.now
    })).unwrap();
    let child = created["id"].as_str().unwrap();
    turn(&old, "run_later", "New private topic", "Do not carry this answer", 3);
    let scope = fixture.scope(child);
    let sources = ShellHandoffSources::new(&ctx, &fixture.workspace, child, Some(store.clone()));
    let read = |model: &ModelChoice, scope: &RunScope| {
        history_with(&sources, scope, model, Some("run_next"), &handoff_window::WindowSources::default())
    };
    let history = read(&model, &scope).unwrap();
    assert_eq!(history["compactResume"], true);
    assert_eq!(history["messages"].as_array().unwrap().len(), 2);
    assert_eq!(fork_with(&sources, &scope), ForkResolution::NotForked);
    let words = "Continue where we left off.";
    let built = native_plans_context::materialize(&history, &model, "run_next", words, &Continuity::Fresh).unwrap();
    assert_eq!(built["currentPrompt"], words);
    assert_eq!(built["selectedMaterials"], json!([]));
    let context = built["context"].as_str().unwrap();
    for wanted in ["Build an offline map", "keep amber", "saved", "add lakes?"] {
        assert!(context.contains(wanted));
    }
    for absent in ["New private topic", "Do not carry", "quotedHistory", words] {
        assert!(!context.contains(absent));
    }
    let mut different = fixture.scope(child);
    different.actor_id = "other-user".into();
    assert!(read(&model, &different).is_err());
    assert!(read(&choice(), &scope).is_err());
    let mut other_connection = model.clone();
    other_connection.connection_id = "different".into();
    assert!(read(&other_connection, &scope).is_err());
    turn(child, "run_first_child", words, "Added lakes.", 5);
    let later = read(&model, &scope).unwrap();
    assert_ne!(later["compactResume"], true);
    assert!(later["messages"].to_string().contains("Added lakes."));
    assert!(!later["messages"].to_string().contains("keep amber"));
}

#[test]
fn without_a_journal_the_history_is_empty_and_a_fork_is_never_resolved() {
    let fixture = Fixture::new();
    let ctx = fixture.ctx();
    let conversation = fixture.conversation();
    let sources = ShellHandoffSources::new(&ctx, &fixture.workspace, &conversation, None);
    let window = handoff_window::WindowSources::default();
    let history = history_with(&sources, &fixture.scope(&conversation), &choice(), None, &window).unwrap();
    assert_eq!(history["messages"], json!([]));
    assert!(history.get("completeHistory").is_none());
    let unreadable = ShellHandoffSources::new(&ctx, &fixture.workspace, "missing-conversation", None);
    let gone = history_with(&unreadable, &fixture.scope("missing-conversation"), &choice(), None, &window);
    assert!(gone.is_err() || gone.unwrap()["completeHistory"] == false);
}

fn history_facts() -> codevalanche_agent_runtime::ports::ModelFacts {
    codevalanche_agent_runtime::ports::ModelFacts {
        choice: choice(), account: Value::Null, connection: Value::Null, model: json!({}),
        bound_usage: codevalanche_agent_runtime::ports::BoundUsage::Unknown,
        credential_generation: "fixture".into(),
    }
}

fn historical_materials_with(
    sources: &ShellHandoffSources,
    ctx: &AgentContext,
    scope: &RunScope,
    choice: &ModelChoice,
    run_id: &str,
    selected: &[Value],
) -> HistoricalMaterials {
    let mut facts = history_facts();
    facts.choice = choice.clone();
    historical_materials_with_facts(sources, ctx, scope, &facts, run_id, selected)
}

/// CVX006 end to end over a real signed journal: a file an earlier Claude
/// turn received crosses into a later Codex run's handoff as the same bytes,
/// written for the new run; a material whose digest no journal holds, or a
/// conversation that is gone, is refused with the incumbent's reason.
#[test]
fn an_earlier_runs_accepted_file_is_materialized_for_the_next_run() {
    use codevalanche_agent_runtime::{http::metadata::attachments, runtime::accepted_material};
    use sha2::{Digest, Sha256};
    let fixture = Fixture::new();
    let store = fixture.store();
    let ctx = fixture.ctx();
    let conversation = fixture.conversation();
    let conversations = codevalanche_conversations::Context::new(fixture.projects());
    let body = "quarterly numbers\r\n";
    let uploaded = codevalanche_conversations::attachments::upload(
        &conversations,
        &fixture.workspace,
        &json!({"batchId":"cab_handoff","fileName":"report.txt","mimeType":"text/plain","contentBase64":base64::Engine::encode(&base64::engine::general_purpose::STANDARD, body)}),
    )
    .unwrap();
    let id = uploaded["id"].as_str().unwrap().to_owned();
    let (run, tool, at) = ("run_source_turn", "tool_source_turn", "2026-10-29T10:00:01.000Z");
    let root_ref = format!("local:{}", fixture.root.display());
    let source_choice = json!({"harnessId":"claude-code","connectionId":"conn_claude","driverId":"anthropic-cli","modelId":"claude-sonnet"});
    let projects = fixture.projects();
    let manifest = registry::read_manifest_raw(&projects, &fixture.workspace).unwrap();
    let metadata_root = registry::metadata_root(&projects, &manifest).unwrap();
    let ids = vec![id.clone()];
    let resolved = attachments::resolve_material(&projects, &metadata_root, &fixture.workspace, "cab_handoff", run, &ids, None, None, &attachments::NativeAttachmentIntegrity).unwrap();
    let scope = json!({"tenantId":TENANT,"userId":USER,"workspaceId":fixture.workspace,"conversationId":conversation,"runId":run,"messageId":tool,"batchId":"cab_handoff",
        "driverId":"anthropic-cli","modelId":"claude-sonnet","connectionId":"conn_claude","harnessId":"claude-code","harnessConnectionId":null});
    let snapshot = attachments::capture_snapshot(&scope, &resolved, &attachments::NativeAttachmentIntegrity).unwrap();
    let input = json!({"prompt":"Read the report","attachmentBatchId":"cab_handoff","attachmentIds":ids});
    store
        .append(run, "run.started", &json!({"actor":{"id":USER,"kind":"local_user"},
            "workspace":{"id":fixture.workspace,"rootRef":root_ref,"conversationId":conversation},"permissionSnapshot":[],"engine":{"modelChoice":source_choice}}), at)
        .unwrap();
    store.append(run, "tool.requested", &json!({"toolCallId":tool,"capabilityId":"external_agent.run","providerId":"claude-code","input":input,"cancelPolicy":"boundary_only"}), at).unwrap();
    let evidence = |content: String| json!({"kind":"artifact","toolCallId":tool,"capabilityId":"external_agent.run","providerId":"claude-code","content":content});
    let checkpoint = |phase: &str, delivery: Value| {
        let checkpoint = json!({"format":"codevalanche.attachment_manifest_checkpoint.v1","phase":phase,"snapshot":snapshot,"actorId":USER,"workspaceRootRef":root_ref,
            "requestedInputDigest":accepted_material::input_digest(&input),"nativeInputDigest":accepted_material::input_digest(&input),"deliveryEvidenceDigest":delivery,"observedAt":at});
        codevalanche_projects::fs::json_stringify(&store.sign_accepted_attachment_manifest(&checkpoint).unwrap(), false)
    };
    store.append(run, "evidence.added", &evidence(checkpoint("prepared", Value::Null)), at).unwrap();
    let delivered = accepted_material::delivery_evidence(&snapshot, true);
    store.append(run, "evidence.added", &evidence(delivered.clone()), at).unwrap();
    let digest = format!("{:x}", Sha256::digest(delivered.as_bytes()));
    store.append(run, "evidence.added", &evidence(checkpoint("delivered", json!(digest))), at).unwrap();
    store.append(run, "tool.resolved", &json!({"toolCallId":tool,"capabilityId":"external_agent.run","providerId":"claude-code","output":{}}), at).unwrap();

    let sources = ShellHandoffSources::new(&ctx, &fixture.workspace, &conversation, Some(store.clone()));
    let material = json!({"messageId":"msg_material","runId":run,"snapshotDigest":snapshot["digest"],"source":scope,"attachments":snapshot["attachments"]});
    let stale = json!({"messageId":"msg_stale","runId":run,"snapshotDigest":"f".repeat(64),"source":scope,"attachments":snapshot["attachments"]});
    let got = historical_materials_with(&sources, &ctx, &fixture.scope(&conversation), &choice(), "run_target_turn", &[material.clone(), stale]);
    assert_eq!(got.refused.len(), 1, "{:?}", got.refused);
    assert_eq!((got.refused[0].message_id.as_str(), got.refused[0].reason.as_str()), ("msg_stale", "attachment_receipt_mismatch"));
    assert_eq!(got.attachments.len(), 1);
    let file = &got.attachments[0];
    assert!(file.absolute_path.is_absolute());
    assert!(file.workspace_relative_path.contains("chat-attachments/native/run_target_turn/"), "{}", file.workspace_relative_path);
    assert_eq!(std::fs::read_to_string(&file.absolute_path).unwrap(), body);
    assert_eq!((file.kind.as_str(), file.file_name.as_str(), file.mime_type.as_str()), ("document", "report.txt", "text/plain"));

    // No journal: the durable runtime is required. Another conversation's
    // material never crosses; an unreadable conversation reads no record back.
    let none = ShellHandoffSources::new(&ctx, &fixture.workspace, &conversation, None);
    let got = historical_materials_with(&none, &ctx, &fixture.scope(&conversation), &choice(), "run_target_turn", std::slice::from_ref(&material));
    assert_eq!(got.refused[0].reason, "attachment_manifest_durable_runtime_required");
    let other = ShellHandoffSources::new(&ctx, &fixture.workspace, "conversation_other", Some(store.clone()));
    let got = historical_materials_with(&other, &ctx, &fixture.scope("conversation_other"), &choice(), "run_target_turn", std::slice::from_ref(&material));
    assert_eq!(got.refused[0].reason, "attachment_actor_mismatch");
    let gone = ShellHandoffSources::new(&ctx, &fixture.workspace, "conversation_gone", Some(store));
    let got = historical_materials_with(&gone, &ctx, &fixture.scope(&conversation), &choice(), "run_target_turn", &[material]);
    assert_eq!(got.refused[0].reason, "attachment_receipt_mismatch");
}

/// The handoff reads the list the model picker shows, so a signed list from
/// the network reaches it; it used to be left out.
#[test]
fn the_handoff_reads_the_model_pickers_list() {
    let temp = tempfile::tempdir().unwrap();
    let values = BTreeMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), temp.path().display().to_string())]);
    let sources = window_sources(&values);
    assert!(sources.declared.is_some());
    assert!(sources.learned_store.is_some());
    let destination = serde_json::json!({"harnessId":"codex","driverId":"openai"});
    assert_eq!(handoff_window::resolve(&sources, "openai:gpt-5.4", &destination, None).window_tokens, Some(258_400));
    assert!(window_sources(&BTreeMap::new()).declared.is_none());
}
