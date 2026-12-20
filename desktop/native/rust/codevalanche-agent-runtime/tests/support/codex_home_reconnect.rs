//! Signed transcript and the request prepared for a fresh Codex thread after reconnect.

#[path = "../../../../../src-tauri/src/native_composition/agents_owners_transcript.rs"]
mod transcript;

use codevalanche_agent_runtime::{
    actors::{self, ActorResult},
    ports::{BoundUsage, LaunchMaterial, ModelChoice, ModelFacts, ModelReservation},
    runtime::{
        native_plans::*,
        plan_stores::{
            codex_threads as threads,
            handoff_history::{self, HistoryIdentity, HistoryInputs},
            handoff_sources::{HandoffSources, RunLog},
            handoff_window::WindowSources,
        },
        ActorPlanOwner, NativeActorPlan, NativeToolRequest, RunScope, TranscriptWrite,
    },
    AgentContext, AgentResult, JournalConfig, RuntimeStore,
};
use codevalanche_ai_connections::{
    accounts::{codex_home, process},
    configured::identity,
    Context,
};
use codevalanche_codex_adapter::Protocol;
use codevalanche_conversations::{conversations, messages};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

pub mod native_composition {
    pub mod agents_recap {
        pub fn schedule(_: &super::super::AgentContext, _: &super::super::TranscriptWrite) {}
    }
}

struct DurableHistory<'a> {
    store: codevalanche_conversations::Context,
    scope: &'a RunScope,
    journal: &'a RuntimeStore,
}

impl HandoffSources for DurableHistory<'_> {
    fn conversation(&self) -> AgentResult<Option<Value>> {
        Ok(conversations::get(
            &self.store,
            &self.scope.workspace_id,
            &self.scope.conversation_id,
        )?)
    }

    fn messages(&self) -> AgentResult<Vec<Value>> {
        Ok(messages::list(
            &self.store,
            &self.scope.workspace_id,
            &self.scope.conversation_id,
        )?
        .iter()
        .map(|row| serde_json::to_value(row).unwrap())
        .collect())
    }

    fn run_log(&self, run_id: &str) -> AgentResult<RunLog> {
        let events = self.journal.read_run(run_id)?;
        assert_eq!(
            self.journal.runtime_truth()?["verification"]["state"],
            "clean"
        );
        Ok(if events.is_empty() {
            RunLog::Missing
        } else {
            RunLog::Clean(events)
        })
    }

    fn journal_root(&self) -> Option<PathBuf> {
        Some(self.journal.journal_root().to_path_buf())
    }
}

const OLD_THREAD: &str = "historic-native-thread";
const OLD_RUN: &str = "run-before-reconnect";
const NEW_RUN: &str = "run-after-reconnect";
const OLD_PROMPT: &str = "Use the fixture value amber-410.";
const OLD_ANSWER: &str = "I recorded amber-410.";
const NEW_PROMPT: &str = "What fixture value did you record?";
const NOW: &str = "2026-11-19T13:00:00.000Z";
const OLD_FINISHED: &str = "2026-11-19T13:00:01.000Z";

struct PlannedModel {
    facts: ModelFacts,
    cwd: PathBuf,
    env: BTreeMap<String, String>,
}

impl ModelReservation for PlannedModel {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }

    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        Ok(LaunchMaterial {
            executable: std::env::current_exe().unwrap(),
            args: args.to_vec(),
            cwd: self.cwd.clone(),
            environment: self.env.clone(),
        })
    }

    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

struct Sources {
    journal: Arc<RuntimeStore>,
    threads: threads::StoreEnv,
    identity: threads::ThreadIdentity,
}
impl NativePlanSources for Sources {
    fn persist_result(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
        _: &dyn ModelReservation,
        _: &ActorResult,
        _: Option<&Value>,
    ) -> AgentResult<()> {
        Ok(())
    }

    fn known_secrets(
        &self,
        _: &AgentContext,
        _: &dyn ModelReservation,
    ) -> AgentResult<Vec<String>> {
        Ok(vec![])
    }

    fn historical_attachments(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &dyn ModelReservation,
        _: &str,
        _: &[Value],
    ) -> AgentResult<HistoricalMaterials> {
        unreachable!("plain text fixture")
    }

    fn transport(
        &self,
        _: &AgentContext,
        _: &RunScope,
        model: &dyn ModelReservation,
    ) -> AgentResult<TransportFacts> {
        Ok(TransportFacts::Codex(CodexFacts {
            api_key_environment: None,
            runtime_version: None,
            wire_model: model.facts().choice.model_id.clone(),
            model_provider: None,
            thread_config: json!({}),
            dynamic_tools: vec![],
            app_server_args: vec![],
            plugin: None,
        }))
    }

    fn conversation(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn ModelReservation,
    ) -> AgentResult<ConversationFacts> {
        let stored = threads::read(
            &self.threads,
            &scope.workspace_id,
            &scope.conversation_id,
            Some(&self.identity),
            threads::ReadOptions::native_run(&self.identity),
        )?;
        let continuity = stored.map_or(Continuity::Fresh, |record| Continuity::CodexResume {
            thread_id: record.thread_id,
        });
        let sources = DurableHistory {
            store: codevalanche_conversations::Context::new(ctx.projects.clone()),
            scope,
            journal: &self.journal,
        };
        let choice = &model.facts().choice;
        let history = handoff_history::read(
            &HistoryInputs {
                identity: &HistoryIdentity {
                    tenant_id: scope.tenant_id.clone(),
                    user_id: scope.actor_id.clone(),
                    actor_id: scope.actor_id.clone(),
                    workspace_id: scope.workspace_id.clone(),
                    workspace_root_ref: format!("local:{}", scope.workspace_root.display()),
                    conversation_id: scope.conversation_id.clone(),
                    current_run_id: Some(NEW_RUN.into()),
                },
                destination: &json!({"harnessId": choice.harness_id, "connectionId": choice.connection_id, "driverId": choice.driver_id}),
                selected_model_id: &format!("{}:{}", choice.driver_id, choice.model_id),
                verify_manifest: &|signed| self.journal.verify_accepted_attachment_manifest(signed),
                steer: None,
                window: &WindowSources::default(),
            },
            &sources,
        )?.expect("existing conversation");
        Ok(ConversationFacts {
            choice: model.facts().choice.clone(),
            credential_generation: model.facts().credential_generation.clone(),
            continuity,
            history,
            fork: None,
        })
    }

    fn additional_directories(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
    ) -> AgentResult<Vec<PathBuf>> {
        Ok(vec![])
    }
    fn attachments(
        &self,
        _: &AgentContext,
        _: &RunScope,
        ids: &[String],
    ) -> AgentResult<Vec<NativeAttachment>> {
        assert!(ids.is_empty());
        Ok(vec![])
    }
    fn image_store(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &str,
    ) -> AgentResult<actors::codex::ImageStoreFactory> {
        Ok(Box::new(|| {
            Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
        }))
    }
    fn mcp(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &dyn ModelReservation,
        _: &NativeToolRequest,
    ) -> AgentResult<Option<McpPrimitives>> {
        Ok(None)
    }
    fn parked(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
    ) -> AgentResult<Option<actors::parked::ParkedContext>> {
        Ok(None)
    }
}

fn record_history(
    ctx: &AgentContext,
    scope: &RunScope,
    journal: &RuntimeStore,
    choice: &ModelChoice,
) {
    let scope_value = json!({"id":scope.workspace_id,"rootRef":format!("local:{}", scope.workspace_root.display()),"conversationId":scope.conversation_id});
    let model = json!({"driverId": choice.driver_id, "harnessId":choice.harness_id,"modelId":choice.model_id,"connectionId":choice.connection_id});
    journal.append(OLD_RUN, "run.started", &json!({"correlationId":OLD_RUN,"parentRunId":null,"actor":{"id":scope.actor_id,"kind":"local_user"},"workspace":scope_value,"goal":OLD_PROMPT,"engine":{"modelChoice":model},"permissionMode":"ask","permissionSnapshot":[]}), NOW).unwrap();
    journal.append(OLD_RUN, "tool.requested", &json!({"toolCallId":"codex-turn","capabilityId":"external_agent.run","providerId":"external-agent","input":{"displayPrompt":OLD_PROMPT,"prompt":OLD_PROMPT},"cancelPolicy":"boundary_only"}), NOW).unwrap();
    journal.append(OLD_RUN, "tool.resolved", &json!({"toolCallId":"codex-turn","capabilityId":"external_agent.run","providerId":"external-agent","output":{"codex":{"threadId":OLD_THREAD}}}), OLD_FINISHED).unwrap();
    journal
        .append(
            OLD_RUN,
            "run.finished",
            &json!({"reason":"completed"}),
            OLD_FINISHED,
        )
        .unwrap();

    for (role, text, at) in [
        ("user", OLD_PROMPT, NOW),
        ("assistant", OLD_ANSWER, OLD_FINISHED),
    ] {
        transcript::persist(
            ctx,
            &TranscriptWrite {
                scope: scope.clone(),
                run_id: OLD_RUN.into(),
                message_id: format!("desktop-run-{role}:{OLD_RUN}"),
                role: role.into(),
                text: text.into(),
                created_at: at.into(),
                metadata: json!({"modelId":choice.model_id,"status":"finished"}),
            },
        )
        .unwrap();
    }
}

#[test]
fn reconnected_profile_prepares_accepted_history_for_a_fresh_codex_turn() {
    let temp =
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("synthetic test root"))
            .unwrap();
    let root = temp.path();
    let app = root.join("profile");
    let terminal = root.join("os-home/.codex");
    let legacy = app.join("providers/codex-subscription");
    let clean = app.join("providers/codex-reconnected");
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/fn3-agent-runtime/codex-home-node.json"
    ))
    .unwrap();
    super::write_auth(&legacy, &fixture, "ready-a");
    fs::create_dir_all(terminal.join(".sandbox")).unwrap();
    fs::write(terminal.join(".sandbox/sentinel"), b"terminal").unwrap();
    fs::create_dir(legacy.join("sessions")).unwrap();
    fs::write(
        legacy.join("sessions/old-rollout.jsonl"),
        b"private native-only history",
    )
    .unwrap();
    super::junction(root, &legacy.join(".sandbox"), &terminal.join(".sandbox"));
    let protected = [&legacy, &terminal].map(|path| super::snapshot(path));

    let show = |p: &Path| p.to_str().unwrap().to_owned();
    let app_text = show(&app);
    let connection =
        identity::ensure_slot(&identity::Env::new(Some(&app_text)), "codex-primary").unwrap();
    let env = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), app_text),
        ("HOME".into(), show(&root.join("os-home"))),
        ("USERPROFILE".into(), show(&root.join("os-home"))),
    ]);
    let mut accounts = Context::new(
        app.clone(),
        env,
        0,
        Arc::new(super::NoTransport),
        Arc::new(super::NoCustody),
    )
    .unwrap();
    assert_eq!(process::codex_account_home(&accounts, None), legacy);
    assert_eq!(
        codex_home::ready_account(&legacy).as_deref(),
        Some("acct-a")
    );
    assert!(process::prepare_codex_auxiliary_home(&app, &legacy).is_err());
    assert!(
        !clean.exists(),
        "the current primary login does not select a new home"
    );

    // Supply the outcome of a successful native sign-in in an explicitly
    // bound clean app home. No authentication material is read from the old home.
    codex_home::set_write_home(&mut accounts.env, &clean).unwrap();
    assert_eq!(process::codex_account_home(&accounts, None), clean);
    process::prepare_codex_auxiliary_home(&app, &clean).unwrap();
    assert_eq!(codex_home::ready_account(&clean), None);
    super::write_auth(&clean, &fixture, "ready-a");
    assert_eq!(codex_home::ready_account(&clean).as_deref(), Some("acct-a"));
    assert_eq!(
        identity::ensure_slot(
            &identity::Env::new(accounts.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR")),
            "codex-primary"
        )
        .unwrap(),
        connection
    );

    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.join("projects"),
            profile_dir: app.clone(),
            home_dir: root.join("os-home"),
            tenant_id: "local-dev".into(),
            owner_id: "fixture-user".into(),
            now: NOW.into(),
            authorization: None,
        },
        request_id: "request-after-reconnect".into(),
        now: NOW.into(),
    };
    let workspace = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"F7 reconnect fixture"}),
    )
    .unwrap();
    let workspace_id = workspace["workspace"]["id"].as_str().unwrap().to_owned();
    let workspace_root = PathBuf::from(workspace["workspace"]["rootDir"].as_str().unwrap());
    let visible = codevalanche_conversations::Context::new(ctx.projects.clone());
    let conversation = conversations::create(&visible, &workspace_id, &json!({})).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let scope = RunScope {
        workspace_id,
        workspace_root,
        conversation_id: conversation.clone(),
        tenant_id: ctx.projects.tenant_id.clone(),
        actor_id: ctx.projects.owner_id.clone(),
    };
    let journal = RuntimeStore::open(JournalConfig {
        root_dir: root.join("journal"),
        owner_id: "f7-reconnect-fixture".into(),
        external_key: None,
        created_at: NOW.into(),
    })
    .unwrap();
    let choice = ModelChoice {
        driver_id: "codex".into(),
        harness_id: "codex".into(),
        model_id: "fixture-model".into(),
        connection_id: connection,
    };
    let model = PlannedModel {
        facts: ModelFacts {
            choice: choice.clone(),
            credential_generation: "synthetic-reconnect".into(),
            account: json!({}),
            bound_usage: BoundUsage::Unknown,
            model: json!({}),
            connection: json!({}),
        },
        cwd: scope.workspace_root.clone(),
        env: accounts.env,
    };
    let threads = threads::StoreEnv {
        vars: [(
            "CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH".into(),
            show(&app.join("codex-threads.json")),
        )]
        .into(),
        platform: if cfg!(windows) { "win32" } else { "linux" }.into(),
        flavor: if cfg!(windows) {
            threads::PathFlavor::Windows
        } else {
            threads::PathFlavor::Posix
        },
        homedir: None,
    };
    let clean_identity = threads::ThreadIdentity {
        account: threads::AccountIdentity {
            driver_id: "codex".into(),
            account_ref: Some("acct-a".into()),
            credential_scope: "synthetic-same-account".into(),
        },
        model_id: choice.model_id.clone(),
        codex_home: show(&clean),
        connection_id: None,
    };
    let mut old_identity = clean_identity.clone();
    old_identity.codex_home = show(&legacy);
    let lookup = |identity| {
        threads::read(
            &threads,
            &scope.workspace_id,
            &conversation,
            Some(identity),
            threads::ReadOptions::native_run(identity),
        )
        .unwrap()
    };
    threads::upsert(
        &threads,
        &scope.workspace_id,
        &conversation,
        OLD_THREAD,
        Some(&old_identity),
        Some(NOW),
    )
    .unwrap()
    .unwrap();
    assert_eq!(lookup(&old_identity).unwrap().thread_id, OLD_THREAD);
    assert!(lookup(&clean_identity).is_none());
    assert!(!clean.join("sessions").exists());
    record_history(&ctx, &scope, &journal, &choice);
    let old_rows = messages::list(&visible, &scope.workspace_id, &conversation).unwrap();
    assert_eq!(old_rows.len(), 2);

    let sources = Arc::new(Sources {
        journal: journal.clone(),
        threads: threads.clone(),
        identity: clean_identity.clone(),
    });
    let helper = PathBuf::from(std::env::var_os("FN3_AGENT_HELPER").expect("process helper path"));
    let plans = NativePlans::new(helper, "fixture".into(), sources);
    let request = NativeToolRequest {
        effective_effort: None,
        quota_replay: None,
        accepted_material: None,
        run_id: NEW_RUN.into(),
        tool_call_id: "codex-turn".into(),
        capability_id: "external_agent.run".into(),
        provider_id: "external-agent".into(),
        input: json!({"prompt":NEW_PROMPT,"displayPrompt":NEW_PROMPT,"nativePermission":{"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}}}),
        operation: json!({}),
        policy_context: json!({}),
        user_question_resume: None,
    };
    let NativeActorPlan::Codex(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap()
    else {
        panic!("expected Codex plan");
    };
    let actors::codex::ThreadAction::Start(thread) = plan.thread else {
        panic!("the old thread cannot be resumed from the clean home");
    };
    assert!(thread.get("threadId").is_none());
    assert_eq!(thread["permissions"], ":read-only");
    let materialized = plans.handoff_materialization(NEW_RUN).unwrap();
    assert_eq!(materialized["omittedMessages"], 0);
    assert_eq!(
        materialized["coveredMessageIds"],
        json!([
            format!("desktop-run-user:{OLD_RUN}"),
            format!("desktop-run-assistant:{OLD_RUN}")
        ])
    );

    let frame = Protocol::new(true)
        .request("turn/start", plan.turn)
        .unwrap();
    assert_eq!(frame["method"], "turn/start");
    let turn = &frame["params"];
    assert_eq!(turn["permissions"], ":read-only");
    assert!(turn.get("threadId").is_none());
    let user_row = json!({"role":"user","createdAt":NOW,"text":OLD_PROMPT});
    let assistant_row = json!({"role":"assistant","createdAt":OLD_FINISHED,"text":OLD_ANSWER});
    let expected = format!("[Earlier conversation history]\n{user_row}\n{assistant_row}\n[End of earlier conversation history]\n\n{NEW_PROMPT}");
    assert_eq!(
        turn["input"],
        json!([{"type":"text","text":expected,"text_elements":[]}])
    );

    assert!(lookup(&clean_identity).is_none());
    assert_eq!(lookup(&old_identity).unwrap().thread_id, OLD_THREAD);
    assert_eq!(
        conversations::get(&visible, &scope.workspace_id, &conversation)
            .unwrap()
            .unwrap()["id"],
        conversation
    );
    let after_rows = messages::list(&visible, &scope.workspace_id, &conversation).unwrap();
    assert_eq!(
        serde_json::to_value(after_rows).unwrap(),
        serde_json::to_value(old_rows).unwrap()
    );
    assert_eq!(
        [&legacy, &terminal].map(|path| super::snapshot(path)),
        protected
    );
    println!("Same app conversation {conversation}; old native thread {OLD_THREAD} remains scoped to the old home.");
    println!("Prepared thread/start, before launch: {thread}");
    println!("Prepared turn/start, before launch: {frame}");
}
