//! FN-3 plans and effects: the route table, the transport facts per route,
//! the incumbent's secret list and replay probe, the effect refusals, the
//! plans built end to end through `NativePlans`, and the run runtime
//! composing with these owners (and refusing without them). Synthetic
//! reservations and temporary homes only; no CLI or account is touched.
use super::*;

#[path = "agents_tools_pages_tests.rs"]
mod pages;

#[path = "agents_custody_offer_tests.rs"]
mod custody_offer;

#[test]
fn full_access_cannot_inherit_an_elevated_windows_sandbox_overlay() {
    let plugins = json!({"windows.sandbox":"elevated","mcp_servers.fixture":{"command":"fixture"}});
    let sandbox = json!({"windows.sandbox":"elevated"});
    let full = merged_thread_config(Some(":danger-full-access"), plugins.clone(), sandbox.clone());
    assert!(full.get("windows.sandbox").is_none());
    assert_eq!(full["mcp_servers.fixture"]["command"], "fixture");
    assert_eq!(merged_thread_config(Some(":read-only"), plugins, sandbox)["windows.sandbox"], "elevated");
}
use crate::native_composition::agents::{compose_runtime, tests::complete_owners};
use codevalanche_agent_runtime::{
    ports::{BoundUsage, LaunchMaterial, ModelChoice, ModelFacts},
    runtime::{native_plans::NativePlans, ActorPlanOwner, NativeActorPlan},
};

struct Reservation {
    facts: ModelFacts,
    executable: PathBuf,
    environment: BTreeMap<String, String>,
    round: Option<codevalanche_agent_runtime::ports::CodexRound>,
    context: Option<codevalanche_agent_runtime::ports::LocalEngineContext>,
}
impl Reservation {
    fn new(harness: &str, driver: &str, model: &str) -> Self {
        Self {
            facts: ModelFacts {
                choice: ModelChoice {
                    connection_id: format!("{driver}-connection"),
                    driver_id: driver.into(),
                    model_id: model.into(),
                    harness_id: harness.into(),
                },
                account: Value::Null,
                bound_usage: BoundUsage::Unknown,
                model: json!({}),
                connection: json!({}),
                credential_generation: "7".into(),
            },
            executable: PathBuf::from("/nonexistent/cli"),
            environment: BTreeMap::from([
                ("OPENAI_API_KEY".to_owned(), "sk-fixture-openai".to_owned()),
                ("ANTHROPIC_API_KEY".to_owned(), "sk-ant-fixture".to_owned()),
            ]),
            round: None,
            context: None,
        }
    }
}
impl ModelReservation for Reservation {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        Ok(LaunchMaterial {
            executable: self.executable.clone(),
            args: args.to_vec(),
            cwd: std::env::temp_dir(),
            environment: self.environment.clone(),
        })
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn codex_round(&self) -> Option<codevalanche_agent_runtime::ports::CodexRound> {
        self.round.clone()
    }
    fn local_engine_context(&self) -> Option<codevalanche_agent_runtime::ports::LocalEngineContext> {
        self.context.clone()
    }
}

#[derive(Default)]
struct Store {
    continuity: Mutex<Option<Continuity>>,
    recorded: Mutex<Vec<String>>,
}
impl ContinuityStore for Store {
    fn read(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation) -> AgentResult<Continuity> {
        Ok(match self.continuity.lock().unwrap().as_ref() {
            Some(Continuity::CodexResume { thread_id }) => Continuity::CodexResume { thread_id: thread_id.clone() },
            Some(Continuity::ClaudeStart { session_id }) => Continuity::ClaudeStart { session_id: session_id.clone() },
            _ => Continuity::Fresh,
        })
    }
    fn record(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, identity: &NativeIdentity) -> AgentResult<()> {
        let id = match identity {
            NativeIdentity::Codex { thread_id, .. } => thread_id.clone(),
            NativeIdentity::Claude { session_id } => session_id.clone(),
            _ => unreachable!(),
        };
        self.recorded.lock().unwrap().push(id);
        Ok(())
    }
}

fn sources(codex: Arc<Store>, claude: Arc<Store>) -> ShellPlanSources {
    ShellPlanSources {
        codex: Some(codex),
        claude: Some(claude),
        gemini: None,
        codex_runtime_version: Arc::new(|| Some("0.156.1".into())),
        engine_window: Arc::new(|_| None),
        replay: ReplaySupport::default(),
        window: Default::default(),
        read_history: false,
        tools: Default::default(),
        threads_read: Default::default(),
        plugins: None,
    }
}
fn ctx(root: &Path) -> AgentContext {
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.into(),
            profile_dir: root.into(),
            home_dir: root.into(),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T13:00:00.000Z".into(),
            authorization: None,
        },
        request_id: "request-1".into(),
        now: "2026-10-29T13:00:00.000Z".into(),
    }
}
fn scope(root: &Path) -> RunScope {
    RunScope {
        tenant_id: "local-dev".into(),
        actor_id: "local-user".into(),
        workspace_id: "ws".into(),
        workspace_root: root.into(),
        conversation_id: "conversation".into(),
    }
}
fn request(capability: &str, input: Value) -> NativeToolRequest {
    NativeToolRequest {
        run_id: "run-1".into(),
        tool_call_id: "tool-1".into(),
        capability_id: capability.into(),
        provider_id: "external-agent".into(),
        input,
        operation: Value::Null,
        policy_context: json!({}),
        user_question_resume: None,
        effective_effort: Some("high".into()),
        quota_replay: None,
        accepted_material: None,
    }
}

#[test]
fn only_the_ported_routes_are_planned() {
    assert_eq!(route("codex", "codex").unwrap(), Route::CodexAccount);
    assert_eq!(route("codex", "openai").unwrap(), Route::CodexApiKey);
    assert_eq!(route("claude-code", "anthropic-cli").unwrap(), Route::ClaudeAccount);
    assert_eq!(route("claude-code", "anthropic").unwrap(), Route::ClaudeApiKey);
    assert_eq!(route("gemini-cli", "gemini").unwrap(), Route::Gemini);
    // L5a: the API-key gateway table, each vendor only on its own harness.
    for driver in ["deepseek", "zai", "moonshot"] {
        assert_eq!(route("claude-code", driver).unwrap(), Route::ClaudeGateway, "{driver}");
    }
    for driver in ["grok", "meta", "openrouter"] {
        assert_eq!(route("codex", driver).unwrap(), Route::CodexGateway, "{driver}");
    }
    // L5a: the external local servers, on both harnesses.
    for driver in ["lmstudio", "openai-compatible-local"] {
        assert_eq!(route("claude-code", driver).unwrap(), Route::ClaudeLocal, "{driver}");
        assert_eq!(route("codex", driver).unwrap(), Route::CodexLocal, "{driver}");
    }
    // L5b: Claude Code over the managed local engine (Codex over it is not ported).
    assert_eq!(route("claude-code", "creator-local").unwrap(), Route::ClaudeEngine);
    // L5c: the in-process DeepSeek Harness, over the managed engine only.
    assert_eq!(route("deepseek-harness", "creator-local").unwrap(), Route::Deepseek);
    assert_eq!(route("deepseek-harness", "lmstudio").unwrap_err().code, "native_plan_route_unported");
    assert_eq!(route("codex", "creator-local").unwrap(), Route::CodexEngine);
    assert_eq!(route("gemini-cli", "lmstudio").unwrap_err().code, "native_plan_route_unported");
    // L5d: an ACP connection from `acp-connections.json`, on its own harness only.
    assert_eq!(route("acp", "acp").unwrap(), Route::Acp);
    assert_eq!(route("claude-code", "acp").unwrap_err().code, "native_plan_route_unported");
    // L5g: ZCode over the person's own install, on its own harness only.
    assert_eq!(route("zcode", "zai-plan").unwrap(), Route::ZCode);
    assert_eq!(route("claude-code", "zai-plan").unwrap_err().code, "native_plan_route_unported");
    // L5g: Pi over the person's own install, on its own harness only.
    assert_eq!(route("pi", "pi").unwrap(), Route::Pi);
    assert_eq!(route("claude-code", "pi").unwrap_err().code, "native_plan_route_unported");
    for (harness, driver) in [
        ("claude-code", "grok"),
        ("claude-code", "meta"),
        ("claude-code", "openrouter"),
        ("codex", "zai"),
        ("codex", "moonshot"),
        ("codex", "deepseek"),
        ("gemini", "google"),
        ("acp", "kimi"),
        ("claude-code", "codex"),
    ] {
        assert_eq!(route(harness, driver).unwrap_err().code, "native_plan_route_unported", "{harness}/{driver}");
    }
    let refused = claude_wire_model("AUTO").unwrap_err();
    assert_eq!((refused.code.as_str(), refused.message.as_str()), ("ambiguous_model", "ambiguous_model"));
    assert_eq!(claude_wire_model("claude-opus-4-8").unwrap(), "claude-opus-4-8");
}

#[test]
fn the_replay_flag_matches_the_incumbent_pattern() {
    // Each case is the result of the incumbent's regex
    // /(?:^|\s)--replay-user-messages(?:\s|[,<[]|$)/m, evaluated in Node.
    for (help, offered) in [
        ("  --replay-user-messages  Re-emit user messages", true),
        ("--replay-user-messages", true),
        ("x\n--replay-user-messages,--other", true),
        ("  --replay-user-messages<bool>", true),
        ("  --replay-user-messages[=x]", true),
        ("  --no-replay-user-messages", false),
        ("  --replay-user-messages-extra", false),
        ("  --replay-user-messages=true", false),
        ("", false),
    ] {
        assert_eq!(help_offers_replay(help), offered, "{help:?}");
    }
}

#[cfg(unix)]
#[test]
fn the_replay_probe_reads_the_selected_executable_and_caches_by_stamp() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let cli = temp.path().join("claude");
    std::fs::write(&cli, "#!/bin/sh\necho \"  --replay-user-messages  Re-emit\"\n").unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut model = Reservation::new("claude-code", "anthropic-cli", "claude-opus-4-8");
    model.executable = cli.clone();
    let probe = ReplaySupport::default();
    assert!(probe.supported(&model));
    // An upgrade (new stamp) is read again; a failing probe is never support.
    std::fs::write(&cli, "#!/bin/sh\necho \"  --verbose\" ; exit 0\n").unwrap();
    assert!(!probe.supported(&model));
    std::fs::write(&cli, "#!/bin/sh\necho \"  --replay-user-messages\"; exit 3\n").unwrap();
    assert!(!probe.supported(&model));
    model.executable = temp.path().join("missing");
    assert!(!probe.supported(&model));
}

#[cfg(windows)]
#[test]
fn exact_agents_exclusion_refuses_unknown_images_and_different_workspaces() {
    let dir = tempfile::tempdir().unwrap();
    let mut model = Reservation::new("claude-code", "anthropic", "claude-opus-4-8");
    model.executable = dir.path().join("claude.exe");
    std::fs::write(&model.executable, b"2.1.336 (Claude Code)").unwrap();
    let owner = sources(Arc::default(), Arc::default());
    assert!(!owner.claude_exact_agents_exclusion(&model, &std::env::temp_dir()));
    assert!(!owner.claude_exact_agents_exclusion(&model, dir.path()));
}

#[cfg(windows)]
#[test]
#[ignore = "requires an isolated copy of the qualified Claude Code 2.1.336 Windows image"]
fn exact_agents_exclusion_matches_the_verified_cli_once_per_image() {
    let exe = PathBuf::from(std::env::var_os("FN3_RULES_CLI").expect("isolated CLI copy"));
    let mut model = Reservation::new("claude-code", "anthropic", "claude-opus-4-8");
    model.executable = exe;
    let owner = sources(Arc::default(), Arc::default());
    let cwd = std::env::temp_dir();
    let home = tempfile::tempdir().unwrap();
    model.environment.clear();
    for key in ["TEMP","TMP","HOME","USERPROFILE","LOCALAPPDATA","APPDATA","CLAUDE_CONFIG_DIR"] {
        model.environment.insert(key.into(), home.path().to_string_lossy().into_owned());
    }
    model.environment.insert("SystemRoot".into(), std::env::var("SystemRoot").unwrap());
    model.environment.insert("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(), "1".into());
    model.environment.insert("DISABLE_AUTOUPDATER".into(), "1".into());
    assert!(!owner.claude_exact_agents_exclusion(&model, &cwd), "no help evidence yet");
    assert!(owner.replay.supported(&model));
    assert!(!owner.claude_exact_agents_exclusion(&model, &cwd.join("another")));
    for phase in ["cold", "cached"] {
        let start = Instant::now();
        assert!(owner.claude_exact_agents_exclusion(&model, &cwd));
        eprintln!("exact agents exclusion {phase} {:?}", start.elapsed());
    }
}

/// F1: the persisted per-folder answer decides whether a Claude run loads
/// the folder's own settings (`codevalanche_projects::claude_trust`, replayed
/// against the incumbent in that crate).
#[test]
fn claude_runs_load_folder_settings_only_for_a_trusted_folder() {
    let temp = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(temp.path()).unwrap();
    let (project, profile) = (base.join("proj"), base.join("profile"));
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&profile).unwrap();
    let mut ctx = ctx(&base);
    ctx.projects.profile_dir = profile.clone();
    let scope = scope(&project);
    let sources = sources(Arc::default(), Arc::default());
    let claude = |ctx: &AgentContext| match sources.transport(ctx, &scope, &Reservation::new("claude-code", "anthropic", "claude-opus-4-8")).unwrap() {
        TransportFacts::Claude(facts) => facts.repository_settings_trusted,
        _ => panic!("claude route"),
    };
    assert!(!claude_project_settings_with_config(&ctx, &scope, None), "no answer: ignored");
    // Use only the admitted home, even when the process has trusted ancestors.
    // Claude stores ordinary paths, not canonicalize()'s extended Windows prefix.
    let folder = project.to_string_lossy();
    let key = folder.strip_prefix(r"\\?\").unwrap_or(&folder);
    let answer = serde_json::json!({"projects":{(key): {"hasTrustDialogAccepted":true}}});
    std::fs::write(base.join(".claude.json"), answer.to_string()).unwrap();
    assert!(claude_project_settings_with_config(&ctx, &scope, None));
    assert!(!claude_project_settings_with_config(&ctx, &scope, profile.to_str()));
    let write = |trusted| codevalanche_projects::claude_trust::write(&project.to_string_lossy(), trusted, profile.to_str(), "2026-11-02T12:00:00.000Z");
    assert_eq!(write(true)["state"], "trusted");
    assert!(claude(&ctx), "trusted: loaded");
    assert_eq!(write(false)["state"], "declined");
    assert!(!claude(&ctx), "declined: ignored");
    assert!(!claude_project_settings_with_config(&ctx, &scope, None), "decline overrides CLI trust");
}

/// #200: a bound run keeps a Codex-generated picture once under the app's data
/// folder, by the hash of its bytes (no workspace owns it), where the FN-4
/// generated-image route reads it (`runtime::generated_images`, replayed
/// against the incumbent in the runtime crate).
#[test]
fn a_bound_run_keeps_codex_generated_pictures_in_the_app_data_folder() {
    let temp = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(temp.path()).unwrap();
    let ctx = ctx(&base);
    let mut bound = sources(Arc::default(), Arc::default());
    bound.read_history = true;
    let mut store = (bound.image_store(&ctx, &scope(&base), "run-1").unwrap())();
    let png = [&[0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][..], b"body"].concat();
    let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &png);
    let codevalanche_codex_adapter::ImageStoreResult::Kept(reference) = store(&encoded) else { panic!("kept") };
    let id = reference["id"].as_str().unwrap().to_owned();
    assert_eq!(reference, json!({"id":id,"mimeType":"image/png","sizeBytes":png.len(),"sha256":id}));
    assert_eq!(std::fs::read(base.join("generated-images").join(format!("{id}.png"))).unwrap(), png);
    assert!(!base.join("generated-images/owners").exists(), "no workspace marker is written");
    assert!(matches!(store("R0lGODlh"), codevalanche_codex_adapter::ImageStoreResult::Refused(reason) if reason == "unsupported_type"));
}

#[test]
fn transport_facts_follow_the_route() {
    let temp = tempfile::tempdir().unwrap();
    let sources = sources(Arc::default(), Arc::default());
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let TransportFacts::Codex(account) = sources.transport(&ctx, &scope, &Reservation::new("codex", "codex", "gpt-5.5")).unwrap() else {
        panic!("codex route")
    };
    assert_eq!((account.api_key_environment, account.model_provider), (None, None));
    assert_eq!(account.runtime_version.as_deref(), Some("0.156.1"));
    assert_eq!(account.wire_model, "gpt-5.5");
    assert_eq!(account.dynamic_tools.iter().filter_map(|t| t["name"].as_str()).collect::<Vec<_>>(), [
        "codevalanche_page_publish", "codevalanche_page_guide", "codevalanche_page_check", "codevalanche_page_list", "codevalanche_page_read",
        "codevalanche_page_comments", "codevalanche_page_reply","codevalanche_board_publish","codevalanche_board_read",
        "codevalanche_react", "codevalanche_suggest_task", agents_tools::GUIDE, "request_secret_for_https",
    ]);
    assert_eq!(account.thread_config, json!({}));
    let TransportFacts::Codex(key) = sources.transport(&ctx, &scope, &Reservation::new("codex", "openai", "gpt-5.5")).unwrap() else {
        panic!("openai route")
    };
    assert_eq!(key.api_key_environment.as_deref(), Some("OPENAI_API_KEY"));
    assert_eq!(key.model_provider.as_deref(), Some("openai"));
    let TransportFacts::Claude(claude) = sources
        .transport(&ctx, &scope, &Reservation::new("claude-code", "anthropic-cli", "claude-opus-4-8"))
        .unwrap()
    else {
        panic!("claude route")
    };
    assert_eq!(claude.wire_model, "claude-opus-4-8");
    assert!(claude.accepts_effort && !claude.repository_settings_trusted && !claude.replay_user_messages);
    assert!(claude.extra_args.is_empty() && claude.pre_allowed_tools.is_empty());
    let refused = sources.transport(&ctx, &scope, &Reservation::new("codex", "deepseek", "m")).err().unwrap();
    assert_eq!(refused.code, "native_plan_route_unported");
}

#[test]
fn known_secrets_are_the_route_key_only() {
    let temp = tempfile::tempdir().unwrap();
    let sources = sources(Arc::default(), Arc::default());
    let ctx = ctx(temp.path());
    assert!(sources.known_secrets(&ctx, &Reservation::new("codex", "codex", "m")).unwrap().is_empty());
    assert_eq!(sources.known_secrets(&ctx, &Reservation::new("codex", "openai", "m")).unwrap(), vec!["sk-fixture-openai"]);
    assert_eq!(
        sources.known_secrets(&ctx, &Reservation::new("claude-code", "anthropic", "m")).unwrap(),
        vec!["sk-ant-fixture"]
    );
    assert!(sources.known_secrets(&ctx, &Reservation::new("claude-code", "anthropic-cli", "m")).unwrap().is_empty());
}

#[test]
fn unported_sources_refuse_or_deliver_nothing() {
    let temp = tempfile::tempdir().unwrap();
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let bare = ShellPlanSources {
        codex: None,
        claude: None,
        gemini: None,
        codex_runtime_version: Arc::new(|| None),
        engine_window: Arc::new(|_| None),
        replay: ReplaySupport::default(),
        window: Default::default(),
        read_history: false,
        tools: Default::default(),
        threads_read: Default::default(),
        plugins: None,
    };
    let model = Reservation::new("codex", "codex", "m");
    assert_eq!(bare.conversation(&ctx, &scope, &model).err().unwrap().code, "native_continuity_store_unavailable");
    let folders = request("external_agent.run", json!({"executionContext":{"additionalFolderPaths":["/x"]}}));
    assert_eq!(bare.additional_directories(&ctx, &scope, &folders).unwrap_err().code, "native_additional_folders_unavailable");
    assert!(bare.additional_directories(&ctx, &scope, &request("external_agent.run", json!({}))).unwrap().is_empty());
    assert_eq!(bare.attachments(&ctx, &scope, &["a".into()]).err().unwrap().code, "attachment_materialization_unavailable");
    assert!(bare.attachments(&ctx, &scope, &[]).unwrap().is_empty());
    let selected = [json!({"messageId":"m1"})];
    let materials = bare.historical_attachments(&ctx, &scope, &Reservation::new("codex", "codex", "m"), "run-1", &selected).unwrap();
    assert!(materials.attachments.is_empty());
    assert_eq!(materials.refused[0].reason, "attachment_handoff_resolver_unavailable");
    let mut store = (bare.image_store(&ctx, &scope, "run-1").unwrap())();
    assert!(matches!(store("data"), codevalanche_codex_adapter::ImageStoreResult::Refused(code) if code == "codex_image_store_unavailable"));
    assert!(bare.mcp(&ctx, &scope, &model, &folders).unwrap().is_none());
    assert!(bare.parked(&ctx, &scope, &folders).unwrap().is_none());
}

#[test]
fn an_observed_identity_reaches_its_own_store() {
    let temp = tempfile::tempdir().unwrap();
    let (codex, claude) = (Arc::new(Store::default()), Arc::new(Store::default()));
    let sources = sources(codex.clone(), claude.clone());
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let result = |identity| ActorResult {
        identity,
        answer: String::new(),
        outcome: actors::ActorOutcome::Observed,
        usage: None,
        context: None,
    };
    let run = request("external_agent.run", json!({}));
    sources
        .persist_result(&ctx, &scope, &run, &Reservation::new("codex", "codex", "m"),
            &result(Some(NativeIdentity::Codex { thread_id: "thread-1".into(), turn_id: "turn-1".into() })), None)
        .unwrap();
    sources
        .persist_result(&ctx, &scope, &run, &Reservation::new("claude-code", "anthropic-cli", "m"),
            &result(Some(NativeIdentity::Claude { session_id: "session-1".into() })), None)
        .unwrap();
    sources
        .persist_result(&ctx, &scope, &run, &Reservation::new("codex", "codex", "m"), &result(None), None)
        .unwrap();
    assert_eq!(*codex.recorded.lock().unwrap(), vec!["thread-1"]);
    assert_eq!(*claude.recorded.lock().unwrap(), vec!["session-1"]);
}

/// 23 Dec 2026: Usage & Stats stayed empty after dozens of messages; since
/// 4 Nov nothing wrote the ledger it reads.
#[test]
fn a_finished_answer_is_counted_where_the_usage_page_reads() {
    let temp = tempfile::tempdir().unwrap();
    let mut sources = sources(Arc::new(Store::default()), Arc::new(Store::default()));
    sources.tools = ToolEnv::from_values(&[("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), temp.path().to_str().unwrap().into())].into());
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let run = request("external_agent.run", json!({"selectedModelId":"gpt"}));
    let result = ActorResult { identity: None, answer: "done".into(), outcome: actors::ActorOutcome::Completed,
        usage: Some(json!({"input_tokens":100,"cached_input_tokens":60,"output_tokens":7})), context: None };
    sources.persist_result(&ctx, &scope, &run, &Reservation::new("codex", "codex", "m"), &result, None).unwrap();
    let folder = temp.path().join("ai-usage-ledger/tenants").join(&scope.tenant_id);
    let start = std::time::Instant::now();
    let line = loop {
        let file = std::fs::read_dir(&folder).ok().and_then(|mut files| files.next()).and_then(Result::ok);
        if let Some(text) = file.and_then(|file| std::fs::read_to_string(file.path()).ok()).filter(|text| text.ends_with('\n')) {
            break serde_json::from_str::<Value>(&text).unwrap();
        }
        assert!(start.elapsed() < std::time::Duration::from_secs(10), "no line was written");
        std::thread::yield_now();
    };
    assert_eq!((&line["provider"], &line["modelId"], &line["totalTokens"]), (&json!("codex"), &json!("gpt"), &json!(107)));
    assert_eq!((&line["context"]["runId"], &line["userId"]), (&json!(run.run_id), &json!(scope.actor_id)));
}

/// Audit 7 Nov 2026: Node's `createCodevalancheEmbeddedBrowserHost` lived as
/// long as its run. Natively `agents_tools_browser::forget` had no caller, so
/// every finished run kept its host — and the Preview tabs it opened stayed
/// open in the agent's browser until the Preview itself was stopped.
#[test]
fn a_finished_run_lets_go_of_its_browser_host() {
    use super::super::{agents_owners_browser::EmbeddedBrowserBroker, agents_tools_browser as browser};
    let temp = tempfile::tempdir().unwrap();
    let sources = sources(Arc::new(Store::default()), Arc::new(Store::default()));
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let broker = EmbeddedBrowserBroker::default();
    broker.register("ws-run-end", "studio", true);
    let model = Reservation::new("codex", "codex", "m");
    let outcomes = [
        (actors::ActorOutcome::Observed, true),
        (actors::ActorOutcome::Completed, false),
        (actors::ActorOutcome::Stopped, false),
        (actors::ActorOutcome::Failed("failed".into()), false),
    ];
    for (index, (outcome, kept)) in outcomes.into_iter().enumerate() {
        let mut run = request("external_agent.run", json!({}));
        run.run_id = format!("run-browser-end-{index}");
        assert_eq!(browser::bind_on(&broker, &run.run_id, "ws-run-end", true), Some(true));
        let result = ActorResult { identity: None, answer: String::new(), outcome, usage: None, context: None };
        sources.persist_result(&ctx, &scope, &run, &model, &result, None).unwrap();
        assert_eq!(browser::bound(&run.run_id), kept, "{} after its result", run.run_id);
        browser::forget(&run.run_id);
    }
}

#[test]
fn the_effect_owner_answers_as_the_incumbent_answers_an_unowned_request() {
    let temp = tempfile::tempdir().unwrap();
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    // A tool no family owns (a Supabase tool is answered whenever FN-2's
    // runner exists in the process, as the incumbent's router does).
    let call = request("native.tool.call", json!({"tool":"no_such_tool","arguments":{}}));
    let refused = ShellEffects::default().execute(&ctx, &scope, &call).err().unwrap();
    assert_eq!(refused.code, "native_dynamic_tool_unavailable");
    assert_eq!(refused.message, UNOWNED_TOOL_CALL);
    let other = ShellEffects::default().execute(&ctx, &scope, &request("fs.write_file", json!({}))).err().unwrap();
    assert_eq!(other.code, "native_effect_capability_unowned");
}

#[test]
fn a_worker_cannot_discover_or_invoke_coordinator_operations() {
    let temp = tempfile::tempdir().unwrap();
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let effects = ShellEffects::default();
    for (tool, arguments) in [
        ("missions_discover", json!({})),
        ("missions_invoke", json!({"name":"missions_list_agents","arguments":{}})),
    ] {
        let call = request("native.tool.call", json!({"tool":tool,"arguments":arguments}));
        let refused = effects.execute(&ctx, &scope, &call).err().expect("worker has no Missions tools");
        assert_eq!(refused.code, "native_dynamic_tool_unavailable");
    }
}

fn native_plans(temp: &Path, codex: Arc<Store>, claude: Arc<Store>) -> NativePlans {
    let helper = temp.join("codevalanche-agent-process-host");
    std::fs::write(&helper, b"fixture helper").unwrap();
    NativePlans::new(helper, client_version(), Arc::new(sources(codex, claude)))
}

#[test]
fn a_codex_turn_is_planned_from_these_sources() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let codex = Arc::new(Store::default());
    let plans = native_plans(&workspace, codex.clone(), Arc::default());
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));
    let model = Reservation::new("codex", "openai", "gpt-5.5");
    let NativeActorPlan::Codex(fresh) = plans.prepare(&ctx, &scope, &model, &request("external_agent.run", json!({"prompt":"Hello"}))).unwrap() else {
        panic!("codex plan")
    };
    let actors::codex::ThreadAction::Start(start) = &fresh.thread else { panic!("fresh thread") };
    assert_eq!(start["model"], "gpt-5.5");
    assert_eq!(start["modelProvider"], "openai");
    assert_eq!(start["ephemeral"], false);
    assert_eq!(start["dynamicTools"][0]["name"], "codevalanche_page_publish");
    assert_eq!(fresh.turn["input"][0]["text"], "Hello");
    assert_eq!(fresh.turn["effort"], "high");
    assert_eq!(fresh.startup.api_key.as_deref(), Some("sk-fixture-openai"));
    assert_eq!(fresh.known_secrets, vec!["sk-fixture-openai"]);
    assert_eq!(fresh.initialize["clientInfo"]["version"], client_version());

    *codex.continuity.lock().unwrap() = Some(Continuity::CodexResume { thread_id: "thread-7".into() });
    let model = Reservation::new("codex", "codex", "gpt-5.5");
    let NativeActorPlan::Codex(resumed) = plans.prepare(&ctx, &scope, &model, &request("external_agent.run", json!({"prompt":"Again"}))).unwrap() else {
        panic!("codex plan")
    };
    let actors::codex::ThreadAction::Resume(resume) = &resumed.thread else { panic!("resumed thread") };
    assert_eq!(resume["threadId"], "thread-7");
    assert!(resume.get("modelProvider").is_none() && resumed.startup.api_key.is_none());
}

#[test]
fn a_claude_turn_is_planned_from_these_sources() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let claude = Arc::new(Store::default());
    *claude.continuity.lock().unwrap() = Some(Continuity::ClaudeStart { session_id: "e6402432-1044-4bd1-8de7-54f842e56492".into() });
    let plans = native_plans(&workspace, Arc::default(), claude);
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));
    let model = Reservation::new("claude-code", "anthropic-cli", "claude-opus-4-8");
    let NativeActorPlan::Claude(plan) = plans.prepare(&ctx, &scope, &model, &request("external_agent.run", json!({"prompt":"Hello"}))).unwrap() else {
        panic!("claude plan")
    };
    assert_eq!(plan.launch_options["model"], "claude-opus-4-8");
    assert_eq!(plan.launch_options["sessionId"], "e6402432-1044-4bd1-8de7-54f842e56492");
    assert_eq!(plan.launch_options["resume"], false);
    assert_eq!(plan.launch_options["repositorySettingsTrusted"], false);
    assert_eq!(plan.launch_options["reasoningEffort"], "high");
    assert!(plan.launch_options.get("mcpConfigPath").is_none() && plan.mcp.is_none() && plan.parked.is_none());
    assert_eq!(plan.initial_input["message"]["content"], "Hello");
    // A full continuation never runs on the empty, incomplete history.
    let full = request("external_agent.run", json!({"prompt":"Continue"}));
    let mut full = full;
    full.policy_context = json!({"requireFullConversationContext":true});
    assert_eq!(plans.prepare(&ctx, &scope, &model, &full).err().unwrap().code, "continuation_context_incomplete");
}

#[test]
fn the_runtime_composes_with_these_owners_and_not_without_them() {
    let temp = tempfile::tempdir().unwrap();
    let owners = |journal: &str| {
        let mut owners = complete_owners(temp.path(), &temp.path().join(journal));
        owners.plans = Some(plans(&BTreeMap::new()));
        owners.effects = Some(Arc::new(ShellEffects::default()));
        owners
    };
    let mut without_plans = owners("journal-a");
    without_plans.plans = None;
    assert_eq!(without_plans.missing(), vec!["plans"]);
    assert!(compose_runtime(without_plans).is_none());
    let mut without_effects = owners("journal-b");
    without_effects.effects = None;
    assert_eq!(without_effects.missing(), vec!["effects"]);
    assert!(compose_runtime(without_effects).is_none());
    assert!(!temp.path().join("journal-a").exists() && !temp.path().join("journal-b").exists());
    assert!(compose_runtime(owners("journal")).is_some());
}

#[test]
fn the_codex_client_version_is_the_app_package_version() {
    let package: Value =
        serde_json::from_str(&std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../package.json")).unwrap()).unwrap();
    assert_eq!(package["version"], client_version());
}

fn api_reservation(harness: &str, driver: &str, model: &str, home: &Path) -> Reservation {
    let mut reservation = Reservation::new(harness, driver, model);
    reservation.environment.insert("CODEX_HOME".into(), home.to_string_lossy().into_owned());
    reservation
}

#[test]
fn codex_api_key_threads_round_trip_through_the_shared_store() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    let store = CodexThreads {
        env: plan_stores::codex_threads::StoreEnv::native(BTreeMap::from([(
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),
            profile.to_string_lossy().into_owned(),
        )])),
    };
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let model = api_reservation("codex", "openai", "gpt-5.5", &profile.join("codex-home"));
    assert!(matches!(store.read(&ctx, &scope, &model).unwrap(), Continuity::Fresh));
    store
        .record(&ctx, &scope, &model, &NativeIdentity::Codex { thread_id: "thread-42".into(), turn_id: "t".into() })
        .unwrap();
    assert!(profile.join("codex-threads.json").is_file());
    assert!(matches!(store.read(&ctx, &scope, &model).unwrap(), Continuity::CodexResume { thread_id } if thread_id == "thread-42"));
    // A replaced key is not a new conversation (item 28: no credential fingerprint).
    let mut rotated = api_reservation("codex", "openai", "gpt-5.5", &profile.join("codex-home"));
    rotated.environment.insert("OPENAI_API_KEY".into(), "sk-other".into());
    assert!(matches!(store.read(&ctx, &scope, &rotated).unwrap(), Continuity::CodexResume { thread_id } if thread_id == "thread-42"));
    // The account route binds to its auth file's identity: none, refused.
    let account_home = profile.join("account-home");
    std::fs::create_dir_all(&account_home).unwrap();
    let account = api_reservation("codex", "codex", "gpt-5.5", &account_home);
    assert_eq!(store.read(&ctx, &scope, &account).err().unwrap().code, "codex_runtime_identity_auth_absent");
    let auth = account_home.join("auth.json");
    std::fs::write(&auth, super::super::agents_owners_codex_identity::tests::auth(4_000_000_000)).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&auth, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    let terminal = temp.path().join("personal").join(".codex");
    std::fs::create_dir_all(&terminal).unwrap();
    let legacy = plan_stores::codex_threads::ThreadIdentity {
        codex_home: terminal.to_string_lossy().into_owned(),
        ..store.identity(&account).unwrap()
    };
    plan_stores::codex_threads::upsert(&store.env, &scope.workspace_id, &scope.conversation_id, "legacy", Some(&legacy), None)
        .unwrap().unwrap();
    assert!(matches!(store.read(&ctx, &scope, &account).unwrap(), Continuity::Fresh));
    let outside = api_reservation("codex", "codex", "gpt-5.5", &terminal);
    assert_eq!(store.read(&ctx, &scope, &outside).err().unwrap().code, "native_codex_home_unavailable");
    store
        .record(&ctx, &scope, &account, &NativeIdentity::Codex { thread_id: "thread-acct".into(), turn_id: "t".into() })
        .unwrap();
    let old = plan_stores::codex_threads::read(&store.env, &scope.workspace_id, &scope.conversation_id,
        Some(&legacy), plan_stores::codex_threads::ReadOptions::native_run(&legacy)).unwrap().unwrap();
    assert_eq!(old.thread_id, "legacy");
    assert!(matches!(store.read(&ctx, &scope, &account).unwrap(), Continuity::CodexResume { thread_id } if thread_id == "thread-acct"));
}

#[test]
fn claude_api_key_sessions_round_trip_through_the_shared_store() {
    let temp = tempfile::tempdir().unwrap();
    let store = ClaudeSessions::new(temp.path().join("claude-threads.json"), Default::default());
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let model = Reservation::new("claude-code", "anthropic", "claude-opus-4-8");
    let Continuity::ClaudeStart { session_id } = store.read(&ctx, &scope, &model).unwrap() else {
        panic!("a new conversation starts a session")
    };
    store.record(&ctx, &scope, &model, &NativeIdentity::Claude { session_id: session_id.clone() }).unwrap();
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&store.path).unwrap()).unwrap();
    assert_eq!(written["records"][0]["sessionId"], session_id.as_str());
    assert_eq!(written["records"][0]["modelId"], "claude-opus-4-8");
    assert!(matches!(store.read(&ctx, &scope, &model).unwrap(), Continuity::ClaudeResume { session_id: resumed } if resumed == session_id));
    let account = Reservation::new("claude-code", "anthropic-cli", "claude-opus-4-8");
    // The account route binds through FN-2's owner, which these values do not prepare.
    assert_eq!(store.read(&ctx, &scope, &account).err().unwrap().code, "native_owner_unavailable");
}

/// The account route through the session store: the record carries the
/// account scope, so a refreshed login resumes it and another account does not.
#[cfg(unix)]
#[test]
fn claude_account_sessions_resume_across_a_refreshed_login_only_for_the_same_account() {
    use crate::native_composition::agents_owners_claude_identity::tests::{person, Machine, SIGNED_IN};
    use codevalanche_agent_runtime::runtime::plan_stores::codex_threads::connection_id;
    let machine = Machine::new(SIGNED_IN);
    let reservation = |connection: String| {
        let mut reservation = Reservation::new("claude-code", "anthropic-cli", "claude-opus-4-8");
        reservation.facts.choice.connection_id = connection;
        reservation.environment = machine.env.clone();
        reservation
    };
    let mut values = machine.env.clone();
    values.insert("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), machine.root.join("profile").to_string_lossy().into_owned());
    values.insert("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(), "claude-account-sessions".into());
    let store = ClaudeSessions::new(machine.root.join("claude-threads.json"), values);
    let (ctx, scope) = (ctx(&machine.root), scope(&machine.root));
    let account = reservation(person());
    let Continuity::ClaudeStart { session_id } = store.read(&ctx, &scope, &account).unwrap() else {
        panic!("a new conversation starts a session")
    };
    store.record(&ctx, &scope, &account, &NativeIdentity::Claude { session_id: session_id.clone() }).unwrap();
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&store.path).unwrap()).unwrap();
    assert_eq!(written["records"][0]["accountScope"]["accountRef"], "person@example.com");
    assert_eq!(written["records"][0]["accountScope"]["configDir"], machine.root.join("home/.claude").to_str().unwrap());
    let resumed = |model: &Reservation| matches!(store.read(&ctx, &scope, model).unwrap(), Continuity::ClaudeResume { session_id: s } if s == session_id);
    assert!(resumed(&account));
    // The CLI refreshed its login: a new credential fingerprint, the same account.
    let replaced = machine.root.join("home/.claude/replaced");
    std::fs::write(&replaced, r#"{"claudeAiOauth":{"accessToken":"fixture-refreshed"}}"#).unwrap();
    std::fs::rename(&replaced, machine.credential()).unwrap();
    assert!(resumed(&account));
    // Another account signed in on the same home never continues this session.
    machine.status(&SIGNED_IN.replace("Person@Example.com", "other@example.com"));
    let other = reservation(connection_id("anthropic-cli", Some("other@example.com")));
    assert!(matches!(store.read(&ctx, &scope, &other).unwrap(), Continuity::ClaudeStart { .. }));
}

/// A gateway reservation as `provider_routes::launch` leaves it: the generated
/// home and the vendor's grant in the launch environment.
/// A models-owner context with no network and no custody: a gateway run asks neither.
pub(in crate::native_composition) fn ai_context(profile: &Path) -> codevalanche_ai_connections::Context {
    use codevalanche_ai_connections::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
    struct Offline;
    impl HttpTransport for Offline {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            Err(TransportError::Upstream)
        }
    }
    struct NoCustody;
    impl SecretCustody for NoCustody {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            Err("unavailable".into())
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            Err("unavailable".into())
        }
    }
    codevalanche_ai_connections::Context::new(profile.to_path_buf(), BTreeMap::new(), 0, Arc::new(Offline), Arc::new(NoCustody)).unwrap()
}

fn gateway_reservation(harness: &str, driver: &str, model: &str, profile: &Path) -> Reservation {
    try_gateway_reservation(harness, driver, model, profile).unwrap()
}

fn try_gateway_reservation(harness: &str, driver: &str, model: &str, profile: &Path) -> AgentResult<Reservation> {
    let mut raw = BTreeMap::new();
    raw.insert("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned());
    let gateway = gateways::gateway(driver).unwrap();
    raw.insert(gateway.credential_env_key.to_owned(), "vendor-key-fixture".to_owned());
    let choice = ModelChoice { connection_id: codevalanche_ai_connections::connections_runtime::legacy_alias(driver).expect("a vendor driver has its legacy id"), driver_id: driver.into(), model_id: model.into(), harness_id: harness.into() };
    let environment = provider_routes::launch::environment(
        provider_routes::launch::route_of(harness, driver).unwrap(),
        &provider_routes::launch::LaunchInput { ctx: &ai_context(profile), raw_env: &raw, choice: &choice, workspace_id: "ws", conversation_id: "conversation", run_id: "run", request: &serde_json::Value::Null, projects: None, starter: std::sync::Arc::new(provider_routes::engine::AdoptOnly), cancelled: &|| false, connections: std::sync::Arc::new(codevalanche_ai_connections::connections_runtime::RuntimeAuthority::new()), notice: None, cache_authority: None },
    )?
    .0;
    let mut reservation = Reservation::new(harness, driver, model);
    reservation.environment = environment;
    Ok(reservation)
}

#[test]
fn gateway_transport_facts_carry_the_vendor_wire_id_and_no_login() {
    let temp = tempfile::tempdir().unwrap();
    let sources = sources(Arc::default(), Arc::default());
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let TransportFacts::Codex(grok) = sources.transport(&ctx, &scope, &gateway_reservation("codex", "grok", "grok-4", temp.path())).unwrap() else {
        panic!("a codex gateway")
    };
    // The vendor key is in the generated home's environment; nothing logs in.
    assert_eq!((grok.api_key_environment, grok.model_provider), (None, None));
    assert_eq!(grok.wire_model, "grok-4");
    let TransportFacts::Claude(deepseek) = sources
        .transport(&ctx, &scope, &gateway_reservation("claude-code", "deepseek", "deepseek-reasoner", temp.path()))
        .unwrap()
    else {
        panic!("a claude gateway")
    };
    // The vendor renames this id, and says so; gateways take no `--effort`.
    assert_eq!(deepseek.wire_model, "deepseek-flash");
    assert!(!deepseek.accepts_effort);
    let ambiguous = Reservation::new("claude-code", "zai", "  ");
    let refused = sources.transport(&ctx, &scope, &ambiguous).err().unwrap();
    assert_eq!((refused.code.as_str(), refused.message.as_str()), ("ambiguous_model", "ambiguous_model"));
}

#[test]
fn gateway_secrets_are_the_vendor_key_only() {
    let temp = tempfile::tempdir().unwrap();
    let sources = sources(Arc::default(), Arc::default());
    let ctx = ctx(temp.path());
    for (harness, driver) in [("codex", "grok"), ("claude-code", "zai")] {
        assert_eq!(
            sources.known_secrets(&ctx, &gateway_reservation(harness, driver, "m", temp.path())).unwrap(),
            vec!["vendor-key-fixture"],
            "{driver}"
        );
    }
}

#[test]
fn codex_gateway_threads_are_scoped_to_the_vendor_home() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    let store = CodexThreads {
        env: plan_stores::codex_threads::StoreEnv::native(BTreeMap::from([(
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),
            profile.to_string_lossy().into_owned(),
        )])),
    };
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let model = gateway_reservation("codex", "grok", "grok-4", &profile);
    assert!(matches!(store.read(&ctx, &scope, &model).unwrap(), Continuity::Fresh));
    store.record(&ctx, &scope, &model, &NativeIdentity::Codex { thread_id: "thread-grok".into(), turn_id: "t".into() }).unwrap();
    assert!(matches!(store.read(&ctx, &scope, &model).unwrap(), Continuity::CodexResume { thread_id } if thread_id == "thread-grok"));
    // The stored binding names the vendor and the generated home, not the key.
    let written = std::fs::read_to_string(profile.join("codex-threads.json")).unwrap();
    assert!(written.contains("\"grok\"") && written.contains("codexHomeId"), "{written}");
    assert!(!written.contains("vendor-key-fixture"));
    // Another vendor on the same harness has its own home, so it never resumes this thread.
    let other = gateway_reservation("codex", "meta", "grok-4", &profile);
    assert!(matches!(store.read(&ctx, &scope, &other).unwrap(), Continuity::Fresh));
}

#[test]
fn claude_gateway_sessions_are_bound_to_the_vendor_endpoint_and_key_digest() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    let store = ClaudeSessions::new(profile.join("claude-threads.json"), Default::default());
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let model = gateway_reservation("claude-code", "deepseek", "deepseek-chat", &profile);
    let Continuity::ClaudeStart { session_id } = store.read(&ctx, &scope, &model).unwrap() else {
        panic!("a new conversation starts a session")
    };
    store.record(&ctx, &scope, &model, &NativeIdentity::Claude { session_id: session_id.clone() }).unwrap();
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&store.path).unwrap()).unwrap();
    // Recorded under the vendor's wire id and the gateway fingerprint.
    assert_eq!(written["records"][0]["modelId"], "deepseek-flash");
    assert_eq!(
        written["records"][0]["credentialFingerprint"],
        claude_home::gateway_fingerprint("deepseek", "https://api.deepseek.com/anthropic", "vendor-key-fixture")
    );
    assert!(matches!(store.read(&ctx, &scope, &model).unwrap(), Continuity::ClaudeResume { session_id: resumed } if resumed == session_id));
    // Another vendor, or another key, is another credential scope.
    let mut rotated = gateway_reservation("claude-code", "deepseek", "deepseek-chat", &profile);
    rotated.environment.insert("ANTHROPIC_API_KEY".into(), "rotated".into());
    assert!(matches!(store.read(&ctx, &scope, &rotated).unwrap(), Continuity::ClaudeStart { .. }));
    let other = gateway_reservation("claude-code", "zai", "deepseek-chat", &profile);
    assert!(matches!(store.read(&ctx, &scope, &other).unwrap(), Continuity::ClaudeStart { .. }));
}

#[test]
fn local_server_facts_carry_the_servers_own_model_and_no_key() {
    let temp = tempfile::tempdir().unwrap();
    let sources = sources(Arc::default(), Arc::default());
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    // An id no catalog renames, and that may even be called "auto".
    let TransportFacts::Claude(claude) = sources.transport(&ctx, &scope, &Reservation::new("claude-code", "lmstudio", "Auto")).unwrap() else {
        panic!("a claude local server")
    };
    assert_eq!(claude.wire_model, "Auto");
    assert!(!claude.accepts_effort);
    let TransportFacts::Codex(codex) = sources.transport(&ctx, &scope, &Reservation::new("codex", "openai-compatible-local", "qwen2.5-coder:7b")).unwrap() else {
        panic!("a codex local server")
    };
    assert_eq!((codex.api_key_environment, codex.model_provider), (None, None));
    assert_eq!(codex.wire_model, "qwen2.5-coder:7b");
    // No key to withhold from the transcript: the placeholder is not a secret.
    for (harness, driver) in [("claude-code", "lmstudio"), ("codex", "lmstudio")] {
        assert!(sources.known_secrets(&ctx, &Reservation::new(harness, driver, "m")).unwrap().is_empty());
    }
    let refused = sources.transport(&ctx, &scope, &Reservation::new("claude-code", "lmstudio", "")).err().unwrap();
    assert_eq!((refused.code.as_str(), refused.message.as_str()), ("ambiguous_model", "ambiguous_model"));
    assert_eq!(sources.transport(&ctx, &scope, &Reservation::new("codex", "lmstudio", "")).err().unwrap().code, "codex_cli_exact_binding_required");
}

#[test]
fn local_server_sessions_are_bound_to_the_driver_and_its_endpoint() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    let store = ClaudeSessions::new(profile.join("claude-threads.json"), Default::default());
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let reservation = |driver: &str, base: &str| {
        let mut model = Reservation::new("claude-code", driver, "qwen2.5-coder:7b");
        model.environment.insert("ANTHROPIC_BASE_URL".into(), base.into());
        model
    };
    let model = reservation("lmstudio", "http://127.0.0.1:1234");
    let Continuity::ClaudeStart { session_id } = store.read(&ctx, &scope, &model).unwrap() else {
        panic!("a new conversation starts a session")
    };
    store.record(&ctx, &scope, &model, &NativeIdentity::Claude { session_id: session_id.clone() }).unwrap();
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&store.path).unwrap()).unwrap();
    assert_eq!(written["records"][0]["modelId"], "qwen2.5-coder:7b");
    assert_eq!(
        written["records"][0]["credentialFingerprint"],
        claude_home::local_server_fingerprint("lmstudio", &profile.to_string_lossy(), "http://127.0.0.1:1234")
    );
    assert!(matches!(store.read(&ctx, &scope, &model).unwrap(), Continuity::ClaudeResume { session_id: resumed } if resumed == session_id));
    // Another endpoint, or another driver, is another server: a new session.
    for other in [reservation("lmstudio", "http://127.0.0.1:9999"), reservation("openai-compatible-local", "http://127.0.0.1:1234")] {
        assert!(matches!(store.read(&ctx, &scope, &other).unwrap(), Continuity::ClaudeStart { .. }));
    }
}

/// L2's registry plan read through FN-2's real owner, for the L5a routes.
struct PluginRegistryOwner(Arc<codevalanche_ai_connections::domain::AiConnections>, codevalanche_ai_connections::Context);
impl super::super::agents_owners_plugins::PluginRegistry for PluginRegistryOwner {
    fn launch_plan(&self, harness: &str, workspace_id: &str, root: Option<&str>, home_keys: Option<&std::collections::BTreeSet<String>>, private_channel: bool) -> Result<Option<Value>, String> {
        super::super::agents_owners_plugins::fn2_launch_plan(&self.0, &self.1, harness, workspace_id, root, home_keys, private_channel).map(Some)
    }
}

/// L2 on the L5a routes: a gateway or local-server launch carries the person's
/// plugins like an account launch does (Claude `--mcp-config` and the per-run
/// plugin state, Codex thread config and the per-run plugin state).
#[test]
fn gateway_and_local_server_launches_carry_the_plugin_facts() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let registry = json!({"format":"codevalanche.plugin-registry/1","entries":[
        {"id":"mcp:user:docs","kind":"mcp","name":"Docs","origin":"user","enabled":true,
         "mcp":{"type":"stdio","command":"/opt/fixture/mcp","args":["--serve"],"env":{}}},
    ]});
    std::fs::write(profile.join("plugins-registry.json"), serde_json::to_vec(&registry).unwrap()).unwrap();
    let home = temp.path().join("home");
    let (owner, context) = super::super::agents_owners_ai::tests::synthetic(&profile, BTreeMap::from([("HOME".to_owned(), home.to_string_lossy().into_owned())]));
    let mut with = sources(Arc::default(), Arc::default());
    with.plugins = Some(super::super::agents_owners_plugins::PluginSources {
        registry: Arc::new(PluginRegistryOwner(owner, context)),
        user_data: Some(profile.clone()),
        broker: None,
    });
    let without = sources(Arc::default(), Arc::default());
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let claude = |harness_sources: &ShellPlanSources, driver: &str, model: &str| {
        let TransportFacts::Claude(facts) = harness_sources.transport(&ctx, &scope, &Reservation::new("claude-code", driver, model)).unwrap() else {
            panic!("a claude route")
        };
        facts
    };
    for (driver, model) in [("lmstudio", "local-model"), ("openai-compatible-local", "local-model")] {
        let facts = claude(&with, driver, model);
        assert_eq!(facts.extra_args.first().map(String::as_str), Some("--mcp-config"), "{driver}: {:?}", facts.extra_args);
        assert!(facts.plugin.is_some(), "{driver}");
        assert!(!facts.accepts_effort, "{driver}");
        let bare = claude(&without, driver, model);
        assert!(bare.extra_args.is_empty() && bare.plugin.is_none(), "{driver}: no registry source adds nothing");
    }
    let gateway = claude(&with, "deepseek", "deepseek-reasoner");
    assert_eq!(gateway.extra_args.first().map(String::as_str), Some("--mcp-config"), "{:?}", gateway.extra_args);
    assert!(gateway.plugin.is_some());
    assert_eq!(gateway.wire_model, "deepseek-flash", "the vendor's wire id is unchanged");
    let codex = |harness_sources: &ShellPlanSources, driver: &str, model: &str| {
        let TransportFacts::Codex(facts) = harness_sources.transport(&ctx, &scope, &Reservation::new("codex", driver, model)).unwrap() else {
            panic!("a codex route")
        };
        facts
    };
    for (driver, model) in [("grok", "grok-4"), ("lmstudio", "local-model"), ("openai-compatible-local", "local-model")] {
        let facts = codex(&with, driver, model);
        let config = facts.thread_config.as_object().unwrap_or_else(|| panic!("{driver}: {:?}", facts.thread_config));
        assert!(config.keys().any(|key| key.contains("Docs")), "{driver}: the registry's server is thread config: {config:?}");
        assert!(facts.plugin.is_some(), "{driver}");
        assert_eq!((facts.api_key_environment.as_deref(), facts.model_provider.as_deref()), (None, None), "{driver}");
        let bare = codex(&without, driver, model);
        assert!(bare.plugin.is_none() && bare.app_server_args.is_empty(), "{driver}");
        assert_eq!(bare.thread_config, json!({}), "{driver}");
    }
}

#[test]
fn managed_engine_facts_carry_the_served_tag_and_the_engine_window() {
    let temp = tempfile::tempdir().unwrap();
    let mut sources = sources(Arc::default(), Arc::default());
    // The declared window comes from the profile's owner; here, a fixed answer for this id.
    sources.engine_window = Arc::new(|selected| (selected == "creator-local:qwen3:8b").then_some(40960));
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let mut model = Reservation::new("claude-code", "creator-local", "qwen3:8b");
    model.context = Some(codevalanche_agent_runtime::ports::LocalEngineContext { effective_window_tokens: Some(8192), max_window_tokens: Some(32_768), model_label: "Qwen3 8B".into() });
    let TransportFacts::Claude(claude) = sources.transport(&ctx, &scope, &model).unwrap() else {
        panic!("a claude managed-engine run")
    };
    assert_eq!(claude.wire_model, "qwen3:8b");
    assert!(!claude.accepts_effort);
    assert_eq!(claude.collector_facts["localEngine"], serde_json::json!({"effectiveWindowTokens": 8192, "maxWindowTokens": 32_768}));
    // The engine's grant is the run's key: it never reaches the transcript.
    model.environment.insert("ANTHROPIC_API_KEY".into(), "synthetic-engine-grant".into());
    assert_eq!(sources.known_secrets(&ctx, &model).unwrap(), vec!["synthetic-engine-grant".to_owned()]);
    let refused = sources.transport(&ctx, &scope, &Reservation::new("claude-code", "creator-local", " ")).err().unwrap();
    assert_eq!(refused.code, "local_harness_engine_only");
}

#[test]
fn managed_engine_sessions_are_bound_to_the_engine_endpoint() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    let store = ClaudeSessions::new(profile.join("claude-threads.json"), Default::default());
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let reservation = |base: &str| {
        let mut model = Reservation::new("claude-code", "creator-local", "qwen3:8b");
        model.environment.insert("ANTHROPIC_BASE_URL".into(), base.into());
        model
    };
    let model = reservation("http://127.0.0.1:11540");
    let Continuity::ClaudeStart { session_id } = store.read(&ctx, &scope, &model).unwrap() else {
        panic!("a new conversation starts a session")
    };
    store.record(&ctx, &scope, &model, &NativeIdentity::Claude { session_id: session_id.clone() }).unwrap();
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&store.path).unwrap()).unwrap();
    assert_eq!(written["records"][0]["modelId"], "qwen3:8b");
    assert_eq!(written["records"][0]["credentialFingerprint"], claude_home::local_engine_fingerprint(&profile.to_string_lossy(), "http://127.0.0.1:11540"));
    assert!(matches!(store.read(&ctx, &scope, &model).unwrap(), Continuity::ClaudeResume { session_id: resumed } if resumed == session_id));
    // Another engine port is another engine: a new session.
    assert!(matches!(store.read(&ctx, &scope, &reservation("http://127.0.0.1:11541")).unwrap(), Continuity::ClaudeStart { .. }));
}

fn deepseek_reservation(model: &str, grant: bool, profile: &Path) -> Reservation {
    let mut reservation = Reservation::new("deepseek-harness", "creator-local", model);
    reservation.environment.insert("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), profile.to_string_lossy().into_owned());
    reservation.environment.insert("PATH".into(), "/usr/bin".into());
    if grant {
        reservation.environment.insert("DSH_MODEL_BASE_URL".into(), "http://127.0.0.1:11540/v1".into());
        reservation.environment.insert("DSH_MODEL_API_KEY".into(), "engine-grant-fixture".into());
    }
    reservation
}

#[test]
fn a_deepseek_turn_is_planned_in_process_from_the_engine_grant() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let plans = native_plans(&workspace, Arc::default(), Arc::default());
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));
    let model = deepseek_reservation("creator-local:qwen3.8:27b", true, &workspace);
    let mut run = request("external_agent.run", json!({"prompt":"Hello"}));
    run.policy_context = json!({"permissionMode":"edit"});
    let NativeActorPlan::Deepseek(plan) = plans.prepare(&ctx, &scope, &model, &run).unwrap() else {
        panic!("deepseek plan")
    };
    let env = plan.plan.child_environment();
    assert_eq!(env["DSH_MODEL_ID"], "qwen3.8:27b");
    assert_eq!(env["DSH_MODEL_BASE_URL"], "http://127.0.0.1:11540/v1");
    assert_eq!(env["DSH_PERMISSION_MODE"], "workspace-write");
    assert_eq!(env["DSH_SESSIONS_ROOT"], workspace.join("dsh-sessions").to_string_lossy());
    // The safe environment: the desktop's own names never reach the harness;
    // the person's own variables stay (Node's owner law).
    assert!(!env.contains_key("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    assert_eq!(env["OPENAI_API_KEY"], "sk-fixture-openai");
    assert_eq!(plan.requests.iter().map(|(m, _)| m.as_str()).collect::<Vec<_>>(), ["initialize", "session/new", "session/prompt"]);
    assert_eq!(plan.requests[2].1["prompt"][0]["text"], "Hello");
    // 27 Nov 2026: the app's tools come as the ACP agents' stdio server; with
    // no bridge executable beside this test there is none, and none is named.
    assert!(plan.mcp.is_none());
    assert_eq!(plan.requests[1].1["mcpServers"], json!([]));
    assert_eq!(sources(Arc::default(), Arc::default()).known_secrets(&ctx, &model).unwrap(), vec!["engine-grant-fixture"]);

    // Node's admission refusals, in Node's order.
    let foreign = deepseek_reservation("anthropic:claude-opus-4-8", true, &workspace);
    assert_eq!(plans.prepare(&ctx, &scope, &foreign, &run).err().unwrap().code, "local_harness_engine_only");
    let ungranted = deepseek_reservation("creator-local:qwen3.8:27b", false, &workspace);
    let refused = plans.prepare(&ctx, &scope, &ungranted, &run).err().unwrap();
    assert_eq!(refused.code, "local_engine_unavailable");
    assert_eq!(refused.message, "Codevalanche Local AI Engine is not running, so the DeepSeek Harness cannot execute this local model.");
}

/// An ACP connection the admission accepted, as FN-2's reservation carries it.
struct AcpReservation {
    inner: Reservation,
    admitted: Option<codevalanche_agent_runtime::acp_connections::admission::Admitted>,
}
impl ModelReservation for AcpReservation {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.inner.launch_material(args)
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn acp(&self) -> Option<&codevalanche_agent_runtime::acp_connections::admission::Admitted> {
        self.admitted.as_ref()
    }
}
fn acp_reservation(workspace: &Path, with: bool) -> AcpReservation {
    use codevalanche_agent_runtime::acp_connections::admission::{Admitted, SessionScope};
    let connection = "cvconn_00000000-0000-4000-8000-000000000001";
    let admitted = Admitted {
        connection_id: connection.into(),
        agent_id: "manual:agent".into(),
        revision: 1,
        user_data: workspace.into(),
        command: PathBuf::from("/opt/agent"),
        args: vec![],
        held: vec![],
        environment: BTreeMap::from([("AGENT_API_KEY".to_owned(), "synthetic-agent-secret".to_owned()), ("PLAIN".to_owned(), "visible".to_owned())]),
        cwd: workspace.into(),
        grok_own_key: false,
        credential_provider_id: None,
        authenticated_method_id: None,
        probe_auth_methods: vec![],
        probe_accepts_images: true,
        model_id: None,
        effort: None,
        mode_id: None,
        cursor: false,
        session: Some(SessionScope {
            workspace_id: "ws".into(),
            conversation_id: "conversation".into(),
            workspace_root: workspace.into(),
            connection_id: connection.into(),
            actor_kind: "local_user".into(),
            actor_id: "local-user".into(),
            account_id: None,
        }),
    };
    AcpReservation { inner: Reservation::new("acp", "acp", "codevalanche-harness-default"), admitted: with.then_some(admitted) }
}

#[test]
fn an_acp_turn_is_planned_from_the_admitted_connection_and_resumes_its_session() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let plans = native_plans(&workspace, Arc::default(), Arc::default());
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));
    let run = request("external_agent.run", json!({"prompt":"Hello"}));
    let model = acp_reservation(&workspace, true);
    let NativeActorPlan::AcpConnection(fresh) = plans.prepare(&ctx, &scope, &model, &run).unwrap() else { panic!("acp plan") };
    assert_eq!(fresh.prompt, "Hello");
    assert_eq!(fresh.run_id, "run-1");
    assert_eq!(fresh.client_version, client_version());
    assert!(fresh.resume.is_none());
    // The conversation's record, once written, is what the next run resumes.
    let prepared = model.admitted.as_ref().unwrap().session.as_ref().unwrap().prepare(&workspace).unwrap();
    codevalanche_agent_runtime::acp_connections::session::write_session(&prepared.home, &prepared.binding, "agent-session-7").unwrap();
    let NativeActorPlan::AcpConnection(resumed) = plans.prepare(&ctx, &scope, &model, &run).unwrap() else { panic!("acp plan") };
    assert_eq!(resumed.resume.as_deref(), Some("agent-session-7"));
    // Only the credential-shaped variables are redacted.
    assert_eq!(sources(Arc::default(), Arc::default()).known_secrets(&ctx, &model).unwrap(), vec!["synthetic-agent-secret"]);
    // A reservation FN-2 did not admit as a connection carries nothing to run.
    let bare = acp_reservation(&workspace, false);
    assert_eq!(plans.prepare(&ctx, &scope, &bare, &run).err().unwrap().code, "acp_connection_unavailable");
}

/// A ZCode run the admission accepted, as FN-2's reservation carries it.
struct ZCodeReservation {
    inner: Reservation,
    admitted: Option<codevalanche_agent_runtime::zcode::admission::Admitted>,
}
impl ModelReservation for ZCodeReservation {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.inner.launch_material(args)
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn zcode(&self) -> Option<&codevalanche_agent_runtime::zcode::admission::Admitted> {
        self.admitted.as_ref()
    }
}
fn zcode_reservation(workspace: &Path, model: &'static str, session: Option<&str>, with: bool) -> ZCodeReservation {
    use codevalanche_agent_runtime::zcode::{admission::Admitted, install::Installation};
    let admitted = Admitted {
        run_id: "run-1".into(),
        workspace_id: "ws".into(),
        conversation_id: "conversation".into(),
        connection_id: "cvconn-zcode".into(),
        cwd: workspace.into(),
        user_data: workspace.into(),
        installation: Installation {
            ready: true,
            bundle_path: workspace.join("zcode.cjs"),
            provider_config_path: workspace.join("config.json"),
            builtin_provider_config_path: workspace.join("zcode-builtin.json"),
            version: "0.16.9".into(),
            from_bundle: true,
            runtime: None,
            reason: None,
        },
        key: "synthetic-zcode-key".into(),
        model_id: model.to_owned(),
        extra: None,
        reasoning_level: Ok("disabled"),
        mode: None,
        home: workspace.join("home"),
        binding: "b".repeat(64),
        session_id: session.map(str::to_owned),
        environment: BTreeMap::new(),
    };
    ZCodeReservation { inner: Reservation::new("zcode", "zai-plan", "glm-5.2"), admitted: with.then_some(admitted) }
}

#[test]
fn a_zcode_turn_is_planned_from_the_admitted_run_and_budgets_its_own_window() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let plans = native_plans(&workspace, Arc::default(), Arc::default());
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));
    let run = request("external_agent.run", json!({"prompt":"Hello"}));
    let model = zcode_reservation(&workspace, "GLM-5.2", None, true);
    let NativeActorPlan::ZCode(fresh) = plans.prepare(&ctx, &scope, &model, &run).unwrap() else { panic!("zcode plan") };
    assert_eq!((fresh.prompt.as_str(), fresh.run_id.as_str()), ("Hello", "run-1"));
    assert_eq!(fresh.admitted.model_id, "GLM-5.2");
    // The session ZCode itself stored for this conversation is the one resumed.
    let resumed = zcode_reservation(&workspace, "GLM-5-Turbo", Some("sess_stored_0001"), true);
    let NativeActorPlan::ZCode(resumed) = plans.prepare(&ctx, &scope, &resumed, &run).unwrap() else { panic!("zcode plan") };
    assert_eq!(resumed.admitted.session_id.as_deref(), Some("sess_stored_0001"));
    // The key is withheld from every transcript line.
    assert_eq!(sources(Arc::default(), Arc::default()).known_secrets(&ctx, &model).unwrap(), vec!["synthetic-zcode-key"]);
    // A reservation FN-2 did not admit carries nothing to run.
    let bare = zcode_reservation(&workspace, "GLM-5.2", None, false);
    assert_eq!(plans.prepare(&ctx, &scope, &bare, &run).err().unwrap().code, "zcode_native_unavailable");
    // A run started for no one to answer shows no card (`execute`, not `executeStreaming`).
    assert!(fresh.can_ask);
    let mut headless = request("external_agent.run", json!({"prompt":"Hello"}));
    headless.policy_context["canAskUser"] = json!(false);
    let NativeActorPlan::ZCode(headless) = plans.prepare(&ctx, &scope, &model, &headless).unwrap() else { panic!("zcode plan") };
    assert!(!headless.can_ask);
    // ZCode's own windows, not the generic one.
    use codevalanche_agent_runtime::zcode::contract::context_window;
    assert_eq!((context_window("GLM-5.2"), context_window("GLM-5-Turbo"), context_window("other")), (Some(1_000_000), Some(200_000), None));
}

/// A Pi run the admission accepted, as FN-2's reservation carries it.
struct PiReservation {
    inner: Reservation,
    admitted: Option<codevalanche_agent_runtime::pi::admission::Admitted>,
}
impl ModelReservation for PiReservation {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.inner.launch_material(args)
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn pi(&self) -> Option<&codevalanche_agent_runtime::pi::admission::Admitted> {
        self.admitted.as_ref()
    }
}
fn pi_reservation(workspace: &Path, stored: Option<&str>, with: bool) -> PiReservation {
    use codevalanche_agent_runtime::{acp_connections::admission::SessionScope, pi::admission::Admitted};
    let home = workspace.join("home");
    let admitted = Admitted {
        run_id: "run-1".into(),
        connection_id: "cvconn-pi".into(),
        revision: 1,
        user_data: workspace.into(),
        home: home.clone(),
        command: "/usr/bin/node".into(),
        args: vec!["pi-cli.mjs".into()],
        held: vec![],
        environment: BTreeMap::new(),
        cwd: workspace.into(),
        native_provider_id: "openai".into(),
        model_id: Some("m1".into()),
        secrets: vec!["synthetic-pi-key".into()],
        session: SessionScope {
            workspace_id: "ws".into(),
            conversation_id: "conversation".into(),
            workspace_root: workspace.into(),
            connection_id: "cvconn-pi".into(),
            actor_kind: "local_user".into(),
            actor_id: "user".into(),
            account_id: None,
        },
        stored_session: stored.map(|id| (id.to_owned(), home.join("pi/sessions/s1.jsonl").to_string_lossy().into_owned())),
        session_binding: "b".repeat(64),
        session_home: home.join("session"),
    };
    PiReservation { inner: Reservation::new("pi", "pi", "m1"), admitted: with.then_some(admitted) }
}

#[test]
fn a_pi_turn_is_planned_from_the_admitted_run_and_resumes_its_own_session() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let plans = native_plans(&workspace, Arc::default(), Arc::default());
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));
    let run = request("external_agent.run", json!({"prompt":"Hello"}));
    let model = pi_reservation(&workspace, None, true);
    let NativeActorPlan::Pi(fresh) = plans.prepare(&ctx, &scope, &model, &run).unwrap() else { panic!("pi plan") };
    assert_eq!((fresh.prompt.as_str(), fresh.run_id.as_str()), ("Hello", "run-1"));
    assert_eq!(fresh.admitted.model_id.as_deref(), Some("m1"));
    // The session Pi stored for this conversation is the one resumed.
    let stored = pi_reservation(&workspace, Some("sess_stored_0001"), true);
    let NativeActorPlan::Pi(resumed) = plans.prepare(&ctx, &scope, &stored, &run).unwrap() else { panic!("pi plan") };
    assert_eq!(resumed.admitted.stored_session.as_ref().map(|s| s.0.as_str()), Some("sess_stored_0001"));
    // The leased key is withheld from every transcript line.
    assert_eq!(sources(Arc::default(), Arc::default()).known_secrets(&ctx, &model).unwrap(), vec!["synthetic-pi-key"]);
    // A reservation FN-2 did not admit carries nothing to run.
    let bare = pi_reservation(&workspace, None, false);
    assert_eq!(plans.prepare(&ctx, &scope, &bare, &run).err().unwrap().code, "pi_connection_unavailable");
}

/// A Muse run the admission accepted, as FN-2's reservation carries it.
struct MuseReservation {
    inner: Reservation,
    admitted: Option<codevalanche_agent_runtime::muse::admission::Admitted>,
}
impl ModelReservation for MuseReservation {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.inner.launch_material(args)
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn muse(&self) -> Option<&codevalanche_agent_runtime::muse::admission::Admitted> {
        self.admitted.as_ref()
    }
}
fn muse_reservation(workspace: &Path, stored: Option<&str>, with: bool) -> MuseReservation {
    use codevalanche_agent_runtime::{acp_connections::admission::SessionScope, muse::admission::Admitted};
    let home = workspace.join("home");
    let admitted = Admitted {
        run_id: "run-1".into(),
        connection_id: "cvconn-muse".into(),
        revision: 1,
        user_data: workspace.into(),
        home: home.clone(),
        command: "/opt/muse/muse".into(),
        args: vec![],
        environment: BTreeMap::new(),
        cwd: workspace.into(),
        model: Some("m1".into()),
        secrets: vec!["synthetic-muse-key".into()],
        session: SessionScope {
            workspace_id: "ws".into(),
            conversation_id: "conversation".into(),
            workspace_root: workspace.into(),
            connection_id: "cvconn-muse".into(),
            actor_kind: "local_user".into(),
            actor_id: "user".into(),
            account_id: None,
        },
        stored_session: stored.map(str::to_owned),
        session_binding: "b".repeat(64),
        session_home: home.join("session"),
    };
    MuseReservation { inner: Reservation::new("muse", "muse", "m1"), admitted: with.then_some(admitted) }
}

#[test]
fn a_muse_turn_is_planned_from_the_admitted_run_and_resumes_its_own_session() {
    assert_eq!(route("muse", "muse").unwrap(), Route::Muse);
    assert_eq!(route("claude-code", "muse").unwrap_err().code, "native_plan_route_unported");
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let plans = native_plans(&workspace, Arc::default(), Arc::default());
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));
    let run = request("external_agent.run", json!({"prompt":"Hello"}));
    let model = muse_reservation(&workspace, None, true);
    let NativeActorPlan::Muse(fresh) = plans.prepare(&ctx, &scope, &model, &run).unwrap() else { panic!("muse plan") };
    assert_eq!((fresh.prompt.as_str(), fresh.run_id.as_str()), ("Hello", "run-1"));
    assert_eq!(fresh.admitted.model.as_deref(), Some("m1"));
    // The session Muse stored for this conversation is the one resumed.
    let stored = muse_reservation(&workspace, Some("sess_stored_0001"), true);
    let NativeActorPlan::Muse(resumed) = plans.prepare(&ctx, &scope, &stored, &run).unwrap() else { panic!("muse plan") };
    assert_eq!(resumed.admitted.stored_session.as_deref(), Some("sess_stored_0001"));
    // The leased key is withheld from every transcript line.
    assert_eq!(sources(Arc::default(), Arc::default()).known_secrets(&ctx, &model).unwrap(), vec!["synthetic-muse-key"]);
    // A reservation FN-2 did not admit carries nothing to run.
    let bare = muse_reservation(&workspace, None, false);
    assert_eq!(plans.prepare(&ctx, &scope, &bare, &run).err().unwrap().code, "muse_connection_unavailable");
}

/// L5f: a Codex run over the managed engine, as its reservation hands it over.
fn codex_engine_reservation(home: &Path) -> Reservation {
    let mut model = Reservation::new("codex", "creator-local", "qwen3:8b");
    model.environment = BTreeMap::from([
        ("CODEVALANCHE_LOCAL_ENGINE_API_KEY".to_owned(), "synthetic-engine-grant".to_owned()),
        ("CODEX_HOME".to_owned(), home.to_string_lossy().into_owned()),
    ]);
    model.round = Some(codevalanche_agent_runtime::ports::CodexRound {
        thread_config: json!({"model_provider": "codevalanche_local_engine", "model_providers.codevalanche_local_engine.http_headers": {
            "X-Codevalanche-Round-Contract": "v1", "X-Codevalanche-Round-Acquisition-Id": "0f0e0d0c-0b0a-4908-8706-050403020100",
            "X-Codevalanche-Round-Lease-Token": "synthetic-lease-token"}}),
        secrets: vec!["synthetic-lease-token".into()],
    });
    model
}

#[test]
fn a_managed_engine_codex_turn_carries_the_rounds_thread_config() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let codex = Arc::new(Store::default());
    let plans = native_plans(&workspace, codex.clone(), Arc::default());
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));
    let model = codex_engine_reservation(&workspace.join("codex-local-homes").join("scope"));
    let sources = sources(Arc::default(), Arc::default());
    let TransportFacts::Codex(facts) = sources.transport(&ctx, &scope, &model).unwrap() else { panic!("a codex managed-engine run") };
    assert_eq!(facts.wire_model, "qwen3:8b");
    assert!(facts.model_provider.is_none() && facts.api_key_environment.is_none());
    assert_eq!(facts.thread_config, model.round.as_ref().unwrap().thread_config);
    // The engine's grant and the round's lease token never reach the transcript.
    assert_eq!(sources.known_secrets(&ctx, &model).unwrap(), vec!["synthetic-engine-grant".to_owned(), "synthetic-lease-token".to_owned()]);
    // Start and resume both carry the round's headers as native thread config.
    let NativeActorPlan::Codex(fresh) = plans.prepare(&ctx, &scope, &model, &request("external_agent.run", json!({"prompt":"Hello"}))).unwrap() else {
        panic!("codex plan")
    };
    let actors::codex::ThreadAction::Start(start) = &fresh.thread else { panic!("fresh thread") };
    assert_eq!(start["model"], "qwen3:8b");
    assert!(start.get("modelProvider").is_none());
    // Both thread actions add the chat plan tool to the round's exact config.
    let mut expected = model.round.as_ref().unwrap().thread_config.clone();
    expected["tools.update_plan.enabled"] = json!(true);
    assert_eq!(start["config"], expected);
    assert!(fresh.startup.api_key.is_none());
    assert_eq!(fresh.known_secrets, vec!["synthetic-engine-grant", "synthetic-lease-token"]);
    *codex.continuity.lock().unwrap() = Some(Continuity::CodexResume { thread_id: "thread-9".into() });
    let NativeActorPlan::Codex(resumed) = plans.prepare(&ctx, &scope, &model, &request("external_agent.run", json!({"prompt":"Again"}))).unwrap() else {
        panic!("codex plan")
    };
    let actors::codex::ThreadAction::Resume(resume) = &resumed.thread else { panic!("resumed thread") };
    assert_eq!(resume["config"], expected);
    // A held round without its thread config refuses (never a legacy run).
    let mut bare = codex_engine_reservation(&workspace);
    bare.round = None;
    assert_eq!(sources.transport(&ctx, &scope, &bare).err().unwrap().code, "local_round_request_authority_required");
    let refused = sources.transport(&ctx, &scope, &Reservation::new("codex", "creator-local", " ")).err().unwrap();
    assert_eq!((refused.code.as_str(), refused.message.as_str()), ("local_harness_engine_only", provider_routes::engine::engine_only_message(false)));
}

#[test]
fn managed_engine_codex_threads_are_scoped_to_the_generated_home() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    let store = CodexThreads {
        env: plan_stores::codex_threads::StoreEnv::native(BTreeMap::from([(
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),
            profile.to_string_lossy().into_owned(),
        )])),
    };
    let (ctx, scope) = (ctx(temp.path()), scope(temp.path()));
    let home = profile.join("codex-local-homes").join("a".repeat(64));
    std::fs::create_dir_all(&home).unwrap();
    let model = codex_engine_reservation(&home);
    assert!(matches!(store.read(&ctx, &scope, &model).unwrap(), Continuity::Fresh));
    store.record(&ctx, &scope, &model, &NativeIdentity::Codex { thread_id: "thread-local".into(), turn_id: "t".into() }).unwrap();
    assert!(matches!(store.read(&ctx, &scope, &model).unwrap(), Continuity::CodexResume { thread_id } if thread_id == "thread-local"));
    // `deriveCodevalancheDesktopCodexLocalRuntimeIdentity`: the managed driver,
    // the served tag and the home's own scope; no grant, no lease.
    let written = std::fs::read_to_string(profile.join("codex-threads.json")).unwrap();
    let record: serde_json::Value = serde_json::from_str(&written).unwrap();
    let binding = &record["records"][0]["binding"];
    assert_eq!((binding["driverId"].as_str(), binding["modelId"].as_str()), (Some("creator-local"), Some("qwen3:8b")), "{written}");
    // The scope is kept digested, never as the home's name.
    assert!(binding["credentialFingerprint"].is_string() && !written.contains(&"a".repeat(64)), "{written}");
    assert!(!written.contains("synthetic-engine-grant") && !written.contains("synthetic-lease-token"));
    // Another generated home (another engine or conversation scope): a new thread.
    let other_home = profile.join("codex-local-homes").join("b".repeat(64));
    std::fs::create_dir_all(&other_home).unwrap();
    assert!(matches!(store.read(&ctx, &scope, &codex_engine_reservation(&other_home)).unwrap(), Continuity::Fresh));
}

/// An OpenCode run the admission accepted, as FN-2's reservation carries it.
struct OpenCodeReservation {
    inner: Reservation,
    admitted: Option<codevalanche_agent_runtime::opencode::admission::Admitted>,
}
impl ModelReservation for OpenCodeReservation {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.inner.launch_material(args)
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn opencode(&self) -> Option<&codevalanche_agent_runtime::opencode::admission::Admitted> {
        self.admitted.as_ref()
    }
}
fn opencode_reservation(workspace: &Path, stored: Option<&str>, with: bool) -> OpenCodeReservation {
    use codevalanche_agent_runtime::{acp_connections::admission::SessionScope, opencode::admission::Admitted};
    let home = workspace.join("home");
    let admitted = Admitted {
        run_id: "run-1".into(),
        connection_id: "cvconn-opencode".into(),
        revision: 1,
        user_data: workspace.into(),
        home: home.clone(),
        command: "/opt/opencode/opencode".into(),
        args: vec![],
        environment: BTreeMap::new(),
        cwd: workspace.into(),
        native_provider_id: "openai".into(),
        installation_version: "1.19.3".into(),
        server_password: "synthetic-server-password".into(),
        model_id: Some("m1".into()),
        effort: None,
        secrets: vec!["synthetic-opencode-key".into()],
        session: SessionScope {
            workspace_id: "ws".into(),
            conversation_id: "conversation".into(),
            workspace_root: workspace.into(),
            connection_id: "cvconn-opencode".into(),
            actor_kind: "local_user".into(),
            actor_id: "user".into(),
            account_id: None,
        },
        stored_session: stored.map(str::to_owned),
        session_binding: "b".repeat(64),
        session_home: home.join("session"),
    };
    OpenCodeReservation { inner: Reservation::new("opencode", "opencode", "m1"), admitted: with.then_some(admitted) }
}

#[test]
fn an_opencode_turn_is_planned_from_the_admitted_run_and_resumes_its_own_session() {
    assert_eq!(route("opencode", "opencode").unwrap(), Route::OpenCode);
    assert_eq!(route("claude-code", "opencode").unwrap_err().code, "native_plan_route_unported");
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let plans = native_plans(&workspace, Arc::default(), Arc::default());
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));
    let run = request("external_agent.run", json!({"prompt":"Hello"}));
    let model = opencode_reservation(&workspace, None, true);
    let NativeActorPlan::OpenCode(fresh) = plans.prepare(&ctx, &scope, &model, &run).unwrap() else { panic!("opencode plan") };
    assert_eq!((fresh.prompt.as_str(), fresh.run_id.as_str()), ("Hello", "run-1"));
    assert!(fresh.can_ask);
    assert_eq!(fresh.admitted.model_id.as_deref(), Some("m1"));
    // The session OpenCode stored for this conversation is the one resumed.
    let stored = opencode_reservation(&workspace, Some("ses_stored_0001"), true);
    let NativeActorPlan::OpenCode(resumed) = plans.prepare(&ctx, &scope, &stored, &run).unwrap() else { panic!("opencode plan") };
    assert_eq!(resumed.admitted.stored_session.as_deref(), Some("ses_stored_0001"));
    // The key is withheld from every transcript line.
    assert_eq!(sources(Arc::default(), Arc::default()).known_secrets(&ctx, &model).unwrap(), vec!["synthetic-opencode-key"]);
    // A run started for no one to answer shows no card.
    assert!(fresh.can_ask);
    let mut headless = request("external_agent.run", json!({"prompt":"Hello"}));
    headless.policy_context["canAskUser"] = json!(false);
    let NativeActorPlan::OpenCode(headless) = plans.prepare(&ctx, &scope, &model, &headless).unwrap() else { panic!("opencode plan") };
    assert!(!headless.can_ask);
    // A reservation FN-2 did not admit carries nothing to run.
    let bare = opencode_reservation(&workspace, None, false);
    assert_eq!(plans.prepare(&ctx, &scope, &bare, &run).err().unwrap().code, "opencode_connection_unavailable");
}
// The default-run plan cases (moved here to keep the plans file under its line cap).
#[path = "agents_owners_plans_default_tests.rs"]
mod default_tests;
#[path = "agents_owners_plans_start_material_tests.rs"]
mod start_material_tests;

#[test]
fn codex_plan_reads_one_environment_and_rechecks_authority_before_the_probe() {
    use super::super::{agents_owners_plugins as plugins, codex_sandbox::plan_home};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    struct Counted(Reservation, AtomicUsize, AtomicBool);
    impl ModelReservation for Counted {
        fn facts(&self) -> &ModelFacts { self.0.facts() }
        fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
            self.1.fetch_add(1, SeqCst);
            self.assert_current()?;
            self.0.launch_material(args)
        }
        fn assert_current(&self) -> AgentResult<()> {
            if self.2.load(SeqCst) { Err(refuse("revoked")) } else { Ok(()) }
        }
    }
    let temp = tempfile::tempdir().unwrap();
    let scope = scope(temp.path());
    let (owner, context) = super::super::agents_owners_ai::tests::synthetic(temp.path(), BTreeMap::new());
    let registry = plugins::PluginSources {
        registry: Arc::new(PluginRegistryOwner(owner, context)), user_data: Some(temp.path().into()), broker: None,
    };
    let mut model = Counted(Reservation::new("codex", "codex", "gpt-6.3-astra"), AtomicUsize::new(0), AtomicBool::new(false));
    for name in ["account", "generated"] {
        let home = temp.path().join(name);
        model.0.environment.insert("CODEX_HOME".into(), home.to_string_lossy().into_owned());
        let before = model.1.load(SeqCst);
        let (_, path) = plugins::codex(Some(&registry), &scope, &model).unwrap();
        assert_eq!(plan_home(&model, path.clone()), Some(home.clone()));
        model.2.store(true, SeqCst);
        assert_eq!(plan_home(&model, path), None);
        assert!(plugins::codex(Some(&registry), &scope, &model).is_err());
        assert_eq!(model.1.load(SeqCst), before + 2); // one success, one refused plan
        model.2.store(false, SeqCst);
        let (_, absent) = plugins::codex(None, &scope, &model).unwrap();
        assert!(absent.is_none());
        assert_eq!(plan_home(&model, absent), Some(home));
        assert_eq!(model.1.load(SeqCst), before + 3);
    }
    model.0.environment.remove("CODEX_HOME");
    model.0.environment.insert("HOME".into(), temp.path().to_string_lossy().into_owned());
    let (_, absent) = plugins::codex(Some(&registry), &scope, &model).unwrap();
    assert_eq!(plan_home(&model, absent), None);
}
