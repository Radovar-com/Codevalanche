//! FN-3's plan sources and effect owner: what a native run's plan is built
//! from (`NativePlanSources`) and who answers its non-actor tool calls
//! (`NativeEffectOwner`). Each fact comes from its existing native owner (the
//! FN-2 reservation, the continuity stores Node shares on disk) or the method
//! refuses with a stable code; nothing is inferred from a label or invented.
//!
//! Ported (cited per method): the transport facts of the Codex subscription
//! and OpenAI API-key routes and of the Claude subscription and Anthropic
//! API-key routes, the five API-key gateways (L5a: Claude Code over DeepSeek,
//! Z.ai and Moonshot, Codex over xAI and Meta; their isolated homes and child
//! environment come from `provider_routes`, made at the reservation), the Claude `--replay-user-messages` vocabulary probe, the
//! incumbent's secret list, and session continuity through the Codex thread
//! and Claude session stores Node shares on disk (`plan_stores`, byte-exact
//! with Node) on the two API-key routes, the handoff history
//! (`readAcceptedHistory`) and the Claude and Codex fork lineage
//! (`agents_owners_history`).
//! The account routes bind their records as Node does: the Codex account
//! route to its auth file's identity (`agents_owners_codex_identity`), the
//! Claude account route to the verified account's scope
//! (`agents_owners_claude_identity`).
//! The earlier runs' attachments a handoff selects are re-authorized and
//! materialized by `agents_owners_history::historical_materials` (CVX006).
//! Not yet ported, refused or empty by design (never a success):
//! - the local routes, ACP and DeepSeek transports (Gemini CLI is
//!   planned, `agents_owners_gemini`);
//! - Codevalanche's own tools other than the browser and the preview
//!   (`agents_tools`): Computer Use, peers, wake-ups and Supabase are not
//!   offered;
//! - a worktree environment for the run (`agents_owners_folders`), the
//!   per-run folder trust question for a folder with no persisted answer
//!   (the incumbent's no-question answer: ignore), parked Claude work,
//!   attachments outside the accepted-material producer.
use codevalanche_agent_runtime::{
    actors::{self, ActorResult, NativeIdentity},
    ports::{ModelChoice, ModelReservation},
    runtime::{
        native_plans::{
            ClaudeFacts, CodexFacts, Continuity, ConversationFacts, HistoricalMaterials, McpPrimitives,
            NativeAttachment, NativePlanSources, TransportFacts,
        },
        fork_announcement, generated_images, plan_stores, NativeEffectOwner, NativeEffectResult, NativeToolRequest, RunScope,
    },
    AgentContext, AgentError, AgentResult,
};
use super::agents_tools::{self, Offer, ToolEnv};
use codevalanche_agent_runtime::provider_routes::{self, claude_home, gateways};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

fn refuse(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}

/// One native continuity store (Codex threads, Claude sessions): the session
/// a conversation resumes under this exact model binding, and the identity a
/// run observed. The store owns its file format and identity binding.
pub trait ContinuityStore: Send + Sync {
    fn read(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<Continuity>;
    /// Idempotent: the same identity may be reported by an early observation
    /// and again by the terminal result.
    fn record(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn ModelReservation,
        identity: &NativeIdentity,
    ) -> AgentResult<()>;
}

/// The two harness routes this owner plans, from the exact FN-2 binding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Route {
    /// `codex` driver: the person's ChatGPT account (`subscription`).
    CodexAccount,
    /// `openai` driver: the OpenAI API key (`openai_api_key`).
    CodexApiKey,
    /// `anthropic-cli` driver: the person's Claude account (`subscription`).
    ClaudeAccount,
    /// `anthropic` driver: the Anthropic API key (`anthropic_api_key`).
    ClaudeApiKey,
    /// `gemini-cli` harness, `gemini` driver: the CLI's own sign-in.
    Gemini,
    /// `claude-code` over a vendor's Anthropic-compatible endpoint (`deepseek`,
    /// `zai`, `moonshot`): `vendor_api_gateway`, the vendor's own key.
    ClaudeGateway,
    /// `codex` over a vendor's chat-completions endpoint (`grok`, `meta`).
    CodexGateway,
    /// `claude-code` over the person's own loopback server (`lmstudio`,
    /// `openai-compatible-local`): `local_server`, no key.
    ClaudeLocal,
    /// `codex` over the same servers, through a generated home.
    CodexLocal,
    /// L5b: `claude-code` over Codevalanche's managed engine (`creator-local`):
    /// `local_engine`, the engine's per-run grant, one round held per run.
    ClaudeEngine,
    /// `deepseek-harness` over the managed engine (`creator-local`): the
    /// in-process harness (L5c), no continuity, the engine grant from the
    /// reservation.
    Deepseek,
    /// `acp` harness, `acp` driver: a connection from `acp-connections.json`
    /// (generic registry agents and the dedicated Grok Build, Kimi Code,
    /// OpenCode ACP binaries), run from the person's own install (L5d).
    Acp,
    /// `zcode` harness, `zai-plan` driver: the person's own ZCode install and
    /// Coding Plan (L5g), launched on ZCode's own Electron or the person's node.
    ZCode,
    /// `pi` harness, `pi` driver: the person's own Pi (L5g), on their node, with
    /// the owned approval hook; its API key is leased by the connections owner.
    Pi,
    /// `muse` harness, `muse` driver: the person's own Muse install (L5i); its
    /// API key is leased by the connections owner.
    Muse,
    /// L5f: `codex` over the same engine, through a generated home; the held
    /// round's headers reach `thread/start` as native thread config.
    CodexEngine,
    /// `opencode` harness, `opencode` driver: the person's own OpenCode install
    /// (L5i), served on a loopback port; its sign-in needs no lease.
    OpenCode,
}
/// `codexCliRunAdmission.ts` / `claudeCliProviderFactory.ts`: the route is the
/// harness plus the exact driver; every other pair (local engines, ACP, the
/// DeepSeek harness) is not planned here.
pub fn route(harness_id: &str, driver_id: &str) -> AgentResult<Route> {
    match (harness_id, driver_id) {
        ("codex", "codex") => Ok(Route::CodexAccount),
        ("codex", "openai") => Ok(Route::CodexApiKey),
        ("claude-code", "anthropic-cli") => Ok(Route::ClaudeAccount),
        ("claude-code", "anthropic") => Ok(Route::ClaudeApiKey),
        (super::agents_owners_gemini::HARNESS_ID, super::agents_owners_gemini::DRIVER_ID) => Ok(Route::Gemini),
        (super::agents_owners_deepseek::HARNESS_ID, super::agents_owners_deepseek::DRIVER_ID) => Ok(Route::Deepseek),
        ("acp", "acp") => Ok(Route::Acp),
        ("zcode", "zai-plan") => Ok(Route::ZCode),
        ("pi", "pi") => Ok(Route::Pi),
        ("muse", "muse") => Ok(Route::Muse),
        ("opencode", "opencode") => Ok(Route::OpenCode),
        // L5a: the API-key gateway table (`codevalancheApiKeyHarnessGateways.ts`).
        _ => match provider_routes::launch::route_of(harness_id, driver_id) {
            Some(provider_routes::launch::Route::Gateway(gateway)) if gateway.harness_id == "codex" => Ok(Route::CodexGateway),
            Some(provider_routes::launch::Route::Gateway(_)) => Ok(Route::ClaudeGateway),
            Some(provider_routes::launch::Route::Local(local)) if local.harness_id == "codex" => Ok(Route::CodexLocal),
            Some(provider_routes::launch::Route::Local(_)) => Ok(Route::ClaudeLocal),
            Some(provider_routes::launch::Route::Engine) if harness_id == "codex" => Ok(Route::CodexEngine),
            Some(provider_routes::launch::Route::Engine) => Ok(Route::ClaudeEngine),
            None => Err(refuse("native_plan_route_unported")),
        },
    }
}

/// `normalizeClaudeCliModelId`: the model id itself; `auto` (any case) is an
/// ambiguous selection the incumbent refuses before dispatch.
pub fn claude_wire_model(model_id: &str) -> AgentResult<String> {
    if model_id.is_empty() || model_id.eq_ignore_ascii_case("auto") {
        return Err(AgentError::new(
            409,
            "ambiguous_model",
            "Claude CLI execution requires an exact model selection; Auto must be resolved before provider dispatch.",
        ));
    }
    Ok(model_id.into())
}

/// `threadConfig = { ...plugin thread config, ...windowsSandboxConfig }`
/// (`codexCliExternalAgentProvider.ts:1002`): the later keys win.
fn merged_thread_config(permission: Option<&str>, plugins: Value, sandbox: Value) -> Value {
    let mut merged = plugins.as_object().cloned().unwrap_or_default();
    merged.extend(sandbox.as_object().cloned().unwrap_or_default());
    if permission == Some(":danger-full-access") { merged.remove("windows.sandbox"); }
    Value::Object(merged)
}
/// The managed engine's served tag (`creator-local:<tag>`), or Node's refusal.
fn engine_model(choice: &codevalanche_agent_runtime::ports::ModelChoice) -> AgentResult<String> {
    let claude = choice.harness_id != "codex";
    provider_routes::engine::served_model_tag(&format!("{}:{}", provider_routes::engine::DRIVER_ID, choice.model_id), claude)
        .ok_or_else(|| AgentError::new(409, "local_harness_engine_only", provider_routes::engine::engine_only_message(claude)))
}
/// The gateway row of a driver this route table admitted.
fn gateway_of(driver_id: &str) -> AgentResult<&'static gateways::Gateway> {
    gateways::gateway(driver_id).ok_or_else(|| refuse("native_plan_route_unported"))
}
/// The model of an external local server: the selection's own id, byte for
/// byte (no catalog renames it); an empty one is the ambiguous selection.
fn local_model(choice: &codevalanche_agent_runtime::ports::ModelChoice, claude: bool) -> AgentResult<String> {
    if !choice.model_id.is_empty() {
        return Ok(choice.model_id.clone());
    }
    Err(if claude {
        AgentError::new(409, "ambiguous_model", "Execution requires an exact model selection; Auto must be resolved before provider dispatch.")
    } else {
        refuse("codex_cli_exact_binding_required")
    })
}
/// `resolveCodevalancheApiKeyGatewayWireModelId`: the vendor's own id for the
/// selection; an empty one is the ambiguous selection the incumbent refuses.
fn gateway_model(choice: &codevalanche_agent_runtime::ports::ModelChoice) -> AgentResult<String> {
    let model = gateways::wire_model_id(gateway_of(&choice.driver_id)?, &choice.model_id);
    if model.is_empty() {
        return Err(AgentError::new(
            409,
            "ambiguous_model",
            "Execution requires an exact model selection; Auto must be resolved before provider dispatch.",
        ));
    }
    Ok(model)
}

#[path = "agents_owners_plans_claude.rs"]
mod claude_capabilities;
pub use claude_capabilities::help_offers_replay;

/// `readClaudeCliReplayUserMessagesSupport`: the selected executable's own
/// vocabulary, cached per path and stamp (size, mtime). An unavailable probe
/// answers false and is never cached as lack of support.
#[derive(Default)]
pub struct ReplaySupport {
    cache: Mutex<BTreeMap<PathBuf, (String, bool, bool)>>,
    exact_exclusion: Mutex<Option<(String, bool)>>,
}

/// A bounded CLI metadata probe with a 1 MiB buffer and
/// only the launch environment (no PATH search, no sign-in, no model call).
fn read_help(executable: &Path, args: &[String], cwd: &Path, env: &BTreeMap<String, String>, timeout: Duration) -> Option<String> {
    let mut command = std::process::Command::new(executable);
    command
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(env)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    // No console window: the app is a window program, and a console program it
    // starts without this flag opens a visible console (check of 1.1.57).
    let mut child = codevalanche_platform::spawn_background(&mut command).ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = (&mut stdout).take(1024 * 1024 + 1).read_to_end(&mut bytes);
        bytes
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let bytes = reader.join().ok()?;
    (status?.success() && bytes.len() <= 1024 * 1024).then(|| String::from_utf8_lossy(&bytes).into_owned())
}

/// `readCodevalancheClaudeProjectSettingsTrust({workspaceRoot, inheritFrom})`
/// over the profile's trust file (`codevalanche_projects::claude_trust`). The
/// run's checkout is its workspace root (no worktree environment is ported),
/// so both are that root. Without a question card (Node asks once per run
/// when the folder carries `.claude`/`.mcp.json` and has no answer), a folder
/// with no answer keeps its settings unread: the card's "Ignore" answer.
fn claude_project_settings_trusted(ctx: &AgentContext, scope: &RunScope) -> bool {
    claude_project_settings_with_config(ctx, scope, std::env::var("CLAUDE_CONFIG_DIR").ok().as_deref())
}

fn claude_project_settings_with_config(ctx: &AgentContext, scope: &RunScope, config: Option<&str>) -> bool {
    use codevalanche_projects::claude_trust::{cli_accepted, cli_state_file, read_state, TrustState};
    let root = scope.workspace_root.to_string_lossy();
    match read_state(&root, Some(&root), ctx.projects.profile_dir.to_str()) {
        TrustState::Trusted => true,
        // The person's own "no" in the app stays a no.
        TrustState::Declined => false,
        // n11695 (Maintainer, 16 Nov 2026: "as if I ran it from PowerShell"): a
        // folder the person already trusted in Claude Code itself loads its
        // settings (and their "don't ask again" rules) as the CLI does.
        TrustState::Unknown => cli_state_file(config, Some(&ctx.projects.home_dir))
            .is_some_and(|state| cli_accepted(&root, &state)),
    }
}

/// The plan sources over the live owners this process has.
pub struct ShellPlanSources {
    pub codex: Option<Arc<dyn ContinuityStore>>,
    pub claude: Option<Arc<dyn ContinuityStore>>,
    pub gemini: Option<Arc<dyn ContinuityStore>>,
    /// The trusted Codex runtime's version (`admission.trustedRuntime.version`):
    /// FN-2's `resolve_trusted_codex`; `None` when it is not resolved.
    pub codex_runtime_version: Arc<dyn Fn() -> Option<String> + Send + Sync>,
    /// `resolveCodevalancheLocalEngineContextWindow(selected).maxTokens`.
    pub engine_window: Arc<dyn Fn(&str) -> Option<u64> + Send + Sync>,
    pub replay: ReplaySupport,
    /// `resolveHandoffWindow`'s sources for the destination model's window.
    pub window: codevalanche_agent_runtime::runtime::plan_stores::handoff_window::WindowSources,
    /// Reads the accepted history from FN-4 and the journal; off, the history
    /// is empty and incomplete (a source with no registered workspace).
    pub read_history: bool,
    /// The profile our own tools read their remote switches from.
    pub tools: ToolEnv,
    /// The person's plugins and connected services (`agents_owners_plugins`);
    /// `None` launches none, as the incumbent without a plugin reader.
    pub plugins: Option<super::agents_owners_plugins::PluginSources>,
}
impl ShellPlanSources {
    fn store(&self, model: &dyn ModelReservation) -> AgentResult<&Arc<dyn ContinuityStore>> {
        let facts = model.facts();
        let store = match route(&facts.choice.harness_id, &facts.choice.driver_id)? {
            Route::CodexAccount | Route::CodexApiKey | Route::CodexGateway | Route::CodexLocal | Route::CodexEngine => &self.codex,
            Route::ClaudeAccount | Route::ClaudeApiKey | Route::ClaudeGateway | Route::ClaudeLocal | Route::ClaudeEngine => &self.claude,
            Route::Gemini => &self.gemini,
            // `lifecycle.resume: "unsupported"`: nothing is read or recorded.
            Route::Deepseek => return Err(refuse("native_continuity_store_unavailable")),
            // The dedicated session record is read from the admitted connection.
            Route::Acp => return Err(refuse("native_continuity_store_unavailable")),
            // The session record lives in the task's own ZCode home (`zcode_continuity`).
            Route::ZCode => return Err(refuse("native_continuity_store_unavailable")),
            // The session record is read from the admitted connection's profile (`pi_continuity`).
            Route::Pi => return Err(refuse("native_continuity_store_unavailable")),
            // The session record is read from the admitted connection's profile (`muse_continuity`).
            Route::Muse => return Err(refuse("native_continuity_store_unavailable")),
            // The session record is read from the admitted connection's profile (`opencode_continuity`).
            Route::OpenCode => return Err(refuse("native_continuity_store_unavailable")),
        };
        store.as_ref().ok_or_else(|| refuse("native_continuity_store_unavailable"))
    }
    /// The continuity, then the accepted history Node's conversation handoff
    /// preparer reads for this run (`createCodevalancheConversationHandoffPreparer`).
    fn facts(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, run_id: Option<&str>) -> AgentResult<ConversationFacts> {
        // Start the workspace git baseline in the background as soon as planning
        // begins so it overlaps with session/history/transport/bridge setup instead
        // of blocking actor_launching for ~300ms. capture_for_run is idempotent, so
        // the later call during launch is a no-op and wait_before_first_write still
        // guarantees completion before any CLI write.
        if let Some(id) = run_id.filter(|id| !id.is_empty()) {
            super::agents_owners_write_safety::capture_for_run(id, &scope.workspace_root);
        }
        let facts = model.facts();
        let continuity = if facts.choice.is_native_default() {
            match route(&facts.choice.harness_id, &facts.choice.driver_id)? {
                Route::ClaudeAccount => Continuity::ClaudeStart { session_id: plan_stores::claude_sessions::new_session_id() },
                Route::CodexAccount => Continuity::Fresh,
                _ => return Err(refuse("native_default_route_unqualified")),
            }
        } else {
            match route(&facts.choice.harness_id, &facts.choice.driver_id)? {
                Route::Deepseek => Continuity::Fresh,
                Route::Acp => acp_continuity(model),
                Route::ZCode => zcode_continuity(model),
                Route::Pi => pi_continuity(model),
                Route::Muse => muse_continuity(model),
                Route::OpenCode => opencode_continuity(model),
                _ => self.store(model)?.read(ctx, scope, model)?,
            }
        };
        let step = |name: &str| if let Some(run_id) = run_id { codevalanche_agent_runtime::runtime::turn_start_trace::run_step(run_id, name) };
        step("plan.session_read");
        // #183 (`planCodevalancheNativeFork`): only a Claude Code or Codex turn
        // with no session of its own announces what its fork carried.
        let harness = match route(&facts.choice.harness_id, &facts.choice.driver_id)? {
            Route::CodexAccount | Route::CodexApiKey | Route::CodexGateway | Route::CodexLocal | Route::CodexEngine => Some("codex"),
            Route::ClaudeAccount | Route::ClaudeApiKey | Route::ClaudeGateway | Route::ClaudeLocal | Route::ClaudeEngine => Some("claude-code"),
            Route::Gemini | Route::Deepseek | Route::Acp | Route::ZCode | Route::Pi | Route::Muse | Route::OpenCode => None,
        };
        let fork = harness.filter(|_| self.read_history).and_then(|harness| {
            let has_session = matches!(continuity, Continuity::CodexResume { .. } | Continuity::ClaudeResume { .. });
            let launch = matches!(continuity, Continuity::CodexFork { .. } | Continuity::ClaudeFork { .. });
            fork_announcement::plan(harness, has_session, || super::agents_owners_history::fork_lineage(ctx, scope), launch)
        });
        let history = if self.read_history {
            super::agents_owners_history::history(ctx, scope, &facts.choice, run_id, &self.window)?
        } else {
            json!({"messages":[],"completeHistory":false})
        };
        step("plan.history_read");
        // A restored continuity record alone never grants transcript cleanup.
        // Only a new native start or an already attested resume can qualify.
        if let Some(run) = run_id.filter(|_| !facts.choice.is_native_default()) {
            use codevalanche_conversations::archive::cli_copies::ownership::{begin, Provider};
            let start = match (harness, &continuity) {
                (Some("claude-code"), Continuity::ClaudeStart { session_id }) =>
                    Some((Provider::Claude, Some(session_id.as_str()), false)),
                (Some("claude-code"), Continuity::ClaudeResume { session_id }) =>
                    Some((Provider::Claude, Some(session_id.as_str()), true)),
                (Some("codex"), Continuity::Fresh) => Some((Provider::Codex, None, false)),
                (Some("codex"), Continuity::CodexResume { thread_id }) =>
                    Some((Provider::Codex, Some(thread_id.as_str()), true)),
                _ => None,
            };
            if let Some((provider, expected, resume)) = start {
                let _ = begin(&ctx.projects, &scope.workspace_id, &scope.conversation_id, run,
                    &scope.workspace_root, provider, expected, resume);
            }
        }
        Ok(ConversationFacts {
            choice: facts.choice.clone(),
            credential_generation: facts.credential_generation.clone(),
            continuity,
            history,
            fork,
        })
    }
}
impl NativePlanSources for ShellPlanSources {
    fn claude_exact_agents_exclusion(&self, model: &dyn ModelReservation, root: &Path) -> bool {
        model.launch_material(&["--version".into()]).is_ok_and(|launch| {
            launch.cwd == root && self.replay.supports_exact_exclusion(&launch)
        })
    }
    /// The observed native identity goes to its continuity store, before the
    /// first prompt's answer when the actor reports it early (the incumbent
    /// persists a Codex thread before its first prompt and a Claude session
    /// when it binds). The delivery receipt has no native writer yet: a later
    /// handoff then re-offers those messages, it never loses them.
    fn persist_result(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        request: &NativeToolRequest,
        model: &dyn ModelReservation,
        result: &ActorResult,
        _: Option<&Value>,
    ) -> AgentResult<()> {
        // `computerUseRunLifecycle.end` (`run_cancelled` when stopped) and the Browser host with its Preview tabs end with the run.
        if !matches!(result.outcome, actors::ActorOutcome::Observed) {
            super::agents_tools_computer::run_ended(&request.run_id, matches!(result.outcome, actors::ActorOutcome::Stopped));
            super::agents_tools_browser::forget(&request.run_id);
        }
        // Missions v2: the tokens a coordinator or agent turn reported.
        super::missions::record_usage(scope, &request.run_id, request.input["selectedModelId"].as_str(), result.usage.as_ref());
        // Coordinator projects: the Coordinator watches the project's other conversations.
        let end = match &result.outcome {
            actors::ActorOutcome::Completed => Some(codevalanche_missions::watch::TurnEnd::Finished),
            actors::ActorOutcome::Stopped => Some(codevalanche_missions::watch::TurnEnd::Stopped),
            actors::ActorOutcome::Failed(code) => Some(codevalanche_missions::watch::TurnEnd::Failed(code.clone())),
            actors::ActorOutcome::Observed => None,
        };
        if let Some(end) = end {
            super::missions_watch::turn_settled(ctx, scope, &request.run_id, end, &result.answer);
        }
        // A run that names no model keeps no continuity record (`agent_default`): the next
        // turn starts the CLI's own default afresh, and the conversation's history is
        // what a handoff delivers to it.
        if model.facts().choice.is_native_default() {
            return Ok(());
        }
        match &result.identity {
            Some(identity @ (NativeIdentity::Codex { .. } | NativeIdentity::Claude { .. } | NativeIdentity::Gemini { .. })) => {
                self.store(model)?.record(ctx, scope, model, identity)?;
                if matches!(result.outcome, actors::ActorOutcome::Completed) {
                    use codevalanche_conversations::archive::cli_copies::ownership::{complete, Provider};
                    let transcript = match identity {
                        NativeIdentity::Claude { session_id } => Some((Provider::Claude, session_id)),
                        NativeIdentity::Codex { thread_id, .. } => Some((Provider::Codex, thread_id)),
                        _ => None,
                    };
                    if let Some((provider, id)) = transcript {
                        let _ = complete(&ctx.projects, &scope.workspace_id, &scope.conversation_id,
                            &request.run_id, provider, id);
                    }
                }
                Ok(())
            }
            // The DeepSeek Harness keeps no session across runs (Node's provider
            // writes none); its session id stays in the run's own journal.
            Some(NativeIdentity::Deepseek { .. }) => Ok(()),
            // The actor wrote the conversation's session record itself, as Node's
            // session preparation does right after `session/new`.
            Some(NativeIdentity::Acp { .. }) => Ok(()),
            Some(_) => Err(refuse("native_plan_route_unported")),
            None => Ok(()),
        }
    }
    /// `redactExternalAgentProviderText(text, apiKey ? [apiKey] : undefined)`:
    /// the route's own API key; account routes add none.
    fn known_secrets(&self, _: &AgentContext, model: &dyn ModelReservation) -> AgentResult<Vec<String>> {
        let facts = model.facts();
        let name = match route(&facts.choice.harness_id, &facts.choice.driver_id)? {
            Route::CodexApiKey => "OPENAI_API_KEY",
            Route::ClaudeApiKey => "ANTHROPIC_API_KEY",
            // The vendor's key only: Claude carries it as the run's grant.
            Route::ClaudeGateway => "ANTHROPIC_API_KEY",
            // The engine's per-run grant travels as the Anthropic key.
            Route::ClaudeEngine => "ANTHROPIC_API_KEY",
            Route::CodexGateway => gateway_of(&facts.choice.driver_id)?.credential_env_key,
            // `roundOperation.secrets`: the held round's lease token, beside the
            // engine's per-run grant the generated home names.
            Route::CodexEngine => {
                let mut secrets = launch_key(model, provider_routes::codex_home::LOCAL_ENGINE_API_KEY_ENV).into_iter().collect::<Vec<_>>();
                secrets.extend(model.codex_round().ok_or_else(|| refuse("local_round_request_authority_required"))?.secrets);
                return Ok(secrets);
            }
            // The placeholder a loopback server is given is no secret.
            Route::CodexAccount | Route::ClaudeAccount | Route::ClaudeLocal | Route::CodexLocal => return Ok(vec![]),
            Route::Gemini => return super::agents_owners_gemini::known_secrets(model),
            // The engine grant the harness carries (`DSH_MODEL_API_KEY`).
            Route::Deepseek => super::agents_owners_deepseek::TOKEN_ENV,
            // `Object.entries(env).filter(name =~ KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)`.
            Route::Acp => return Ok(acp_secrets(model)),
            // The Coding Plan key the run writes into its own home.
            Route::ZCode => return Ok(model.zcode().map(|admitted| vec![admitted.key.clone()]).unwrap_or_default()),
            // The leased key and any other credential-shaped value in the run's environment.
            Route::Pi => return Ok(model.pi().map(|admitted| admitted.secrets.clone()).unwrap_or_default()),
            Route::Muse => return Ok(model.muse().map(|admitted| admitted.secrets.clone()).unwrap_or_default()),
            // The server's password, and any credential-shaped value in the run's environment.
            Route::OpenCode => return Ok(model.opencode().map(|admitted| admitted.secrets.clone()).unwrap_or_default()),
        };
        let launch = model.launch_material(&[])?;
        Ok(launch
            .environment
            .get(name)
            .filter(|value| !value.trim().is_empty())
            .cloned()
            .into_iter()
            .collect())
    }
    /// CVX006 over the bound journal (`agents_owners_history`); without the
    /// durable history no resolver is bound: nothing delivered, nothing covered.
    fn historical_attachments(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, run_id: &str, selected: &[Value]) -> AgentResult<HistoricalMaterials> {
        if !self.read_history {
            return Ok(HistoricalMaterials::resolver_unavailable(selected));
        }
        Ok(super::agents_owners_history::historical_materials(ctx, scope, &model.facts().choice, run_id, selected))
    }
    fn transport(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<TransportFacts> {
        self.transport_with_permission(ctx, scope, model, None)
    }
    fn transport_with_permission(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, permission: Option<&str>) -> AgentResult<TransportFacts> {
        let facts = model.facts();
        let model_id = facts.choice.model_id.clone();
        if crate::playlist_mode::mission_fixture_active()
            && crate::playlist_mode::mission_ai::matches_choice(&facts.choice)
        {
            let mut tools = agents_tools::codex_dynamic_tools(Offer::resolve(&self.tools, scope, Some(&facts.choice)), false);
            tools.retain(|tool| tool["name"].as_str().is_some_and(crate::playlist_mode::mission_ai::tool_allowed));
            return Ok(TransportFacts::Codex(CodexFacts {
                api_key_environment: None, runtime_version: None, wire_model: model_id,
                model_provider: None, thread_config: json!({}), dynamic_tools: tools,
                app_server_args: Vec::new(), plugin: None,
            }));
        }
        let codex_sandbox = |home, generated| super::codex_sandbox::run_thread_config(
            permission, || super::codex_sandbox::plan_home(model, home), generated, &scope.workspace_root,
        );
        let offer = || Offer::resolve(&self.tools, scope, Some(&facts.choice));
        let codex_tools = || agents_tools::codex_run_tools(offer(), self.tools.progressive(), false);
        // L2: the registry's --plugin-dir, --settings and --mcp-config must use
        // the same per-project trust decision that the launch passes to Claude.
        let claude_project = || {
            let trusted = claude_project_settings_trusted(ctx, scope);
            let plugins = super::agents_owners_plugins::claude(self.plugins.as_ref(), scope, trusted);
            (trusted, plugins)
        };
        let claude = |(trusted, plugins): (bool, super::agents_owners_plugins::ClaudePlugins), wire_model, accepts_effort| {
            ClaudeFacts {
                wire_model,
                accepts_effort,
                replay_user_messages: self.replay.supported(model),
                repository_settings_trusted: trusted,
                extra_args: plugins.extra_args,
                pre_allowed_tools: agents_tools::claude_pre_allowed(&self.tools, scope, &facts.choice),
                restricted_voice_instructions: None,
                collector_facts: json!({}),
                plugin: plugins.run,
            }
        };
        Ok(match route(&facts.choice.harness_id, &facts.choice.driver_id)? {
            // `codexCliExternalAgentProvider.ts:1103`: `modelProvider: "openai"`
            // and the key's environment only on the API-key route.
            route @ (Route::CodexAccount | Route::CodexApiKey) => {
                let api_key = route == Route::CodexApiKey;
                // thread/start accepts a deferred namespace on the pinned CLI.
                // Unknown/older versions and third-party Responses providers
                // receive ordinary function definitions for discovery/invocation.
                let runtime_version = (self.codex_runtime_version)();
                let native_namespace = runtime_version.as_deref()
                    .and_then(|version| crate::commands::authorities::cli_update::compare_versions(version, "0.156.1"))
                    .is_some_and(|order| !order.is_lt());
                // L2: the registry's servers as thread config, secrets through the broker.
                let (plugins, home) = super::agents_owners_plugins::codex(self.plugins.as_ref(), scope, model)?;
                let dynamic_tools = agents_tools::account_offer(
                    offer(), self.tools.progressive(), native_namespace, &model_id,
                    runtime_version.as_deref().filter(|_| !api_key),
                );
                TransportFacts::Codex(CodexFacts {
                    api_key_environment: api_key.then(|| "OPENAI_API_KEY".into()),
                    runtime_version,
                    wire_model: model_id,
                    model_provider: api_key.then(|| "openai".into()),
                    // `{ ...plugin thread config, ...windowsSandboxConfig }`: the elevated
                    // Windows sandbox (FN-7 L7a, `{}` off Windows) wins on a shared key.
                    thread_config: merged_thread_config(
                        permission,
                        plugins.thread_config,
                        codex_sandbox(home, api_key),
                    ),
                    // `listCodexCliOfferedDynamicTools` over the hosts this run has.
                    dynamic_tools,
                    app_server_args: plugins.app_server_args,
                    plugin: plugins.run,
                })
            }
            // `codexCliRunAdmission.ts:174`: the vendor's own wire id. The vendor
            // key travels in the generated home's environment, so there is no
            // login and no `modelProvider` (the config names it).
            Route::CodexGateway => {
                // L2: the registry's servers as thread config; overrides apply only
                // to servers the generated home itself defines (D3).
                let (plugins, home) = super::agents_owners_plugins::codex(self.plugins.as_ref(), scope, model)?;
                TransportFacts::Codex(CodexFacts {
                    api_key_environment: None,
                    runtime_version: (self.codex_runtime_version)(),
                    wire_model: gateway_model(&facts.choice)?,
                    model_provider: None,
                    thread_config: merged_thread_config(
                        permission,
                        plugins.thread_config,
                        // The generated home is this route's own (`generatedHome`).
                        codex_sandbox(home, true),
                    ),
                    dynamic_tools: codex_tools(),
                    app_server_args: plugins.app_server_args,
                    plugin: plugins.run,
                })
            }
            // `codexCliExternalAgentProvider.ts:859`: the server's own model id,
            // byte for byte; the generated home names the server.
            Route::CodexLocal => {
                let (plugins, home) = super::agents_owners_plugins::codex(self.plugins.as_ref(), scope, model)?;
                TransportFacts::Codex(CodexFacts {
                    api_key_environment: None,
                    runtime_version: (self.codex_runtime_version)(),
                    wire_model: local_model(&facts.choice, false)?,
                    model_provider: None,
                    thread_config: merged_thread_config(
                        permission,
                        plugins.thread_config,
                        // The generated home is this route's own (`generatedHome`).
                        codex_sandbox(home, true),
                    ),
                    dynamic_tools: codex_tools(),
                    app_server_args: plugins.app_server_args,
                    plugin: plugins.run,
                })
            }
            // `codexCliExternalAgentProvider.ts:893,1002`: the served tag as the
            // launch model, no `modelProvider` parameter, and the held round's
            // native thread config (`model_provider` and the provider's
            // per-operation headers) as `config` on start, resume and fork. A
            // held round without it refuses (`claimManagedRoundForCodexHome`).
            Route::CodexEngine => {
                // The served tag is checked first (L5f): a selection the engine
                // cannot serve refuses as engine-only before any round is read.
                let wire_model = engine_model(&facts.choice)?;
                let round = model.codex_round().ok_or_else(|| refuse("local_round_request_authority_required"))?;
                let (plugins, _) = super::agents_owners_plugins::codex(self.plugins.as_ref(), scope, model)?;
                TransportFacts::Codex(CodexFacts {
                    api_key_environment: None,
                    runtime_version: (self.codex_runtime_version)(),
                    wire_model,
                    model_provider: None,
                    // The person's plugins, then the round's keys (they win).
                    thread_config: merged_thread_config(permission, plugins.thread_config, round.thread_config),
                    dynamic_tools: codex_tools(),
                    app_server_args: plugins.app_server_args,
                    plugin: plugins.run,
                })
            }
            // `claudeCliProviderFactory.ts:174`: the selection's own model id,
            // and no `--effort` (`skipReasoningValidation`).
            Route::ClaudeLocal => {
                let wire_model = local_model(&facts.choice, true)?;
                TransportFacts::Claude(claude(claude_project(), wire_model, false))
            }
            // `claudeCliProviderFactory.ts:163`: the served tag, byte for byte
            // (`normalizeCodevalancheServedLocalHarnessModelTag`), no `--effort`;
            // the collector reads the window the round was admitted under
            // (`localEngine`, costed as the local engine).
            Route::ClaudeEngine => {
                let mut native = claude(claude_project(), engine_model(&facts.choice)?, false);
                // L5h: the window the round was admitted under; without it, the
                // run's own launch variable and the profile's declared window (L5e).
                native.collector_facts = {
                    let window = model.local_engine_context();
                    let effective = match window.as_ref().and_then(|window| window.effective_window_tokens) {
                        Some(tokens) => Some(tokens),
                        None => model.launch_material(&[])?.environment.get("CLAUDE_CODE_MAX_CONTEXT_TOKENS").and_then(|n| n.parse::<u64>().ok()),
                    };
                    let max = window.as_ref().and_then(|window| window.max_window_tokens)
                        .or_else(|| (self.engine_window)(&format!("{}:{}", provider_routes::engine::DRIVER_ID, facts.choice.model_id)));
                    json!({"localEngine": {"effectiveWindowTokens": effective, "maxWindowTokens": max}})
                };
                TransportFacts::Claude(native)
            }
            // `claudeCliProviderFactory.ts:169`: the vendor's wire id; gateways
            // take no `--effort` (`skipReasoningValidation`).
            Route::ClaudeGateway => {
                let wire_model = gateway_model(&facts.choice)?;
                TransportFacts::Claude(claude(claude_project(), wire_model, false))
            }
            // `claudeCliExternalAgentProvider.ts:641`: both Anthropic routes take
            // --effort. F1 (`:550`): the folder's own Claude settings load only
            // when the person's persisted answer for it (or, without one, for
            // the project it came from) is "trusted"; any doubt is "no".
            Route::ClaudeAccount | Route::ClaudeApiKey => {
                // A run that names no model passes none (`--model` is left out) and takes no effort.
                let wire_model = if facts.choice.is_native_default() { String::new() } else { claude_wire_model(&model_id)? };
                TransportFacts::Claude(claude(claude_project(), wire_model, !facts.choice.is_native_default()))
            }
            // `deepseekHarnessExternalAgentProvider.ts`: the in-process harness
            // over the engine grant (`agents_owners_deepseek`).
            Route::Deepseek => TransportFacts::Deepseek(super::agents_owners_deepseek::launch_input(model)?),
            // `acpExternalAgentProvider.ts`: the connection the reservation admitted.
            Route::Acp => TransportFacts::AcpConnection(Box::new(codevalanche_agent_runtime::runtime::native_plans::AcpConnectionFacts {
                admitted: model.acp().cloned().ok_or_else(|| refuse("acp_connection_unavailable"))?,
                client_version: env!("CARGO_PKG_VERSION").into(),
                plugin_servers: super::agents_owners_plugins::acp(self.plugins.as_ref(), scope),
            })),
            // `zcodeCliExternalAgentProvider.ts`: the run the reservation admitted.
            Route::ZCode => {
                let admitted = model.zcode().cloned().ok_or_else(|| refuse("zcode_native_unavailable"))?;
                let window_tokens = codevalanche_agent_runtime::zcode::contract::context_window(admitted.model_id).ok_or_else(|| refuse("zcode_native_model_unsupported"))?;
                TransportFacts::ZCode(Box::new(codevalanche_agent_runtime::runtime::native_plans::ZCodeFacts { admitted, window_tokens }))
            }
            // `piExternalAgentProvider.ts`: the run the reservation admitted.
            Route::Pi => TransportFacts::Pi(Box::new(codevalanche_agent_runtime::runtime::native_plans::PiFacts {
                admitted: model.pi().cloned().ok_or_else(|| refuse("pi_connection_unavailable"))?,
            })),
            // `museExternalAgentProvider.ts`: the run the reservation admitted.
            Route::Muse => TransportFacts::Muse(Box::new(codevalanche_agent_runtime::runtime::native_plans::MuseFacts {
                admitted: model.muse().cloned().ok_or_else(|| refuse("muse_connection_unavailable"))?,
            })),
            // `opencodeExternalAgentProvider.ts`: the run the reservation admitted.
            Route::OpenCode => TransportFacts::OpenCode(Box::new(codevalanche_agent_runtime::runtime::native_plans::OpenCodeFacts {
                admitted: model.opencode().cloned().ok_or_else(|| refuse("opencode_connection_unavailable"))?,
            })),
            // `geminiCliExternalAgentProvider.ts`: the bare `--model` id; files and
            // pictures go as `@<path>` mentions (`native_plans_gemini_files.rs`).
            Route::Gemini => {
                super::agents_owners_gemini::require_executable(model)?;
                TransportFacts::Gemini(codevalanche_agent_runtime::runtime::native_plans::GeminiFacts {
                    wire_model: super::agents_owners_gemini::wire_model(&model_id)?,
                    file_mentions: true,
                })
            }
        })
    }
    fn conversation(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<ConversationFacts> {
        self.facts(ctx, scope, model, None)
    }
    fn conversation_for_run(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, run_id: &str) -> AgentResult<ConversationFacts> {
        self.facts(ctx, scope, model, Some(run_id))
    }
    /// The execution context's additional folders (`agents_owners_folders`);
    /// without the registry (no bound stores) a requested folder is refused.
    fn additional_directories(&self, ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest) -> AgentResult<Vec<PathBuf>> {
        if !self.read_history {
            let folders = &request.input["executionContext"]["additionalFolderPaths"];
            if folders.as_array().is_some_and(|folders| !folders.is_empty()) {
                return Err(refuse("native_additional_folders_unavailable"));
            }
            return Ok(vec![]);
        }
        super::agents_owners_folders::additional_directories(ctx, scope, request)
    }
    fn attachments(&self, _: &AgentContext, _: &RunScope, ids: &[String]) -> AgentResult<Vec<NativeAttachment>> {
        if ids.is_empty() {
            return Ok(vec![]);
        }
        Err(refuse("attachment_materialization_unavailable"))
    }
    /// #200: a Codex-generated picture is kept once in the app's data folder,
    /// by the hash of its bytes, and the item carries its reference
    /// (`runtime::generated_images`). Without the stores bound, nothing is kept.
    fn image_store(&self, ctx: &AgentContext, _: &RunScope, _: &str) -> AgentResult<actors::codex::ImageStoreFactory> {
        if !self.read_history {
            return Ok(Box::new(|| {
                Box::new(|_: &str| codevalanche_codex_adapter::ImageStoreResult::Refused("codex_image_store_unavailable".into()))
            }));
        }
        let root = generated_images::root(ctx.projects.profile_dir.to_str());
        Ok(Box::new(move || {
            Box::new(move |base64: &str| match generated_images::store(base64, root.as_deref()) {
                Ok(reference) => codevalanche_codex_adapter::ImageStoreResult::Kept(reference),
                Err(reason) => codevalanche_codex_adapter::ImageStoreResult::Refused(reason.into()),
            })
        }))
    }
    /// The run's MCP bridge for our own tools (`agents_tools::mcp`).
    fn mcp(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, request: &NativeToolRequest) -> AgentResult<Option<McpPrimitives>> {
        Ok(agents_tools::mcp(&self.tools, ctx, scope, &request.run_id, &model.facts().choice, model.acp().map(|a| a.probe_accepts_images)))
    }
    /// The Gemini CLI's overlay server: peer and wake only (`agents_tools::gemini_mcp`).
    fn gemini_mcp(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, request: &NativeToolRequest) -> AgentResult<Option<McpPrimitives>> {
        Ok(agents_tools::gemini_mcp(&self.tools, ctx, scope, &request.run_id, &model.facts().choice))
    }
    /// The installed Gemini CLI's own system defaults (`agents_tools_peer`).
    fn gemini_defaults(&self, scope: &RunScope) -> Result<Value, ()> {
        let (settings, defaults) = &self.tools.gemini_settings;
        super::agents_tools_peer::gemini_defaults(settings.as_deref(), defaults.as_deref(), &scope.workspace_root)
    }
    /// #171: the process's parked-work ledger (`agents_upkeep`), when composed.
    fn parked(&self, _: &AgentContext, scope: &RunScope, request: &NativeToolRequest) -> AgentResult<Option<actors::parked::ParkedContext>> {
        Ok(actors::parked::process_ledger().map(|ledger| actors::parked::ParkedContext {
            ledger,
            run_id: request.run_id.clone(),
            workspace_id: Some(scope.workspace_id.clone()),
            conversation_id: Some(scope.conversation_id.clone()),
        }))
    }
    /// #140: FN-4's chat attachment ledger (`agents_owners_preparers`).
    fn pasted_text_reader<'a>(&'a self, ctx: &'a AgentContext, scope: &'a RunScope) -> Option<Box<dyn codevalanche_agent_runtime::runtime::native_preparers::PastedTextReader + 'a>> {
        self.read_history.then(|| Box::new(super::agents_owners_preparers::ShellPastedText::new(ctx, scope)) as Box<_>)
    }
    /// The side chat note's reader over FN-4 (`agents_owners_preparers`).
    fn read_side_chat(&self, ctx: &AgentContext, workspace_id: &str, conversation_id: &str) -> Result<codevalanche_agent_runtime::runtime::native_preparers::SideChatRead, ()> {
        if !self.read_history {
            return Err(());
        }
        super::agents_owners_preparers::read_side_chat(ctx, workspace_id, conversation_id)
    }
    /// Missions v2: the coordinator's playbook (`missions::prepare`).
    fn prepare_turn(&self, ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest) -> Option<Value> {
        super::missions::prepare(ctx, scope, request)
    }
}

/// The Codex router's answer to a request no host owns
/// (`codexCliServerRequestRouter.ts`), for `item/tool/call`.
pub const UNOWNED_TOOL_CALL: &str = "Codevalanche cannot relay the native Codex CLI request item/tool/call to the user yet; the harness owns this decision. Set an approval policy in your own Codex config to run unattended.";

/// The session the conversation resumes on the admitted ACP connection
/// (`prepareCodevalancheDedicatedSession`); any doubt is a fresh session, and the
/// actor re-reads the record when the agent can load it.
fn acp_continuity(model: &dyn ModelReservation) -> Continuity {
    let Some(admitted) = model.acp() else { return Continuity::Fresh };
    match admitted.session.as_ref().and_then(|scope| scope.prepare(&admitted.user_data).ok()).and_then(|prepared| prepared.session_id) {
        Some(session_id) => Continuity::AcpResume { session_id },
        None => Continuity::Fresh,
    }
}
/// The conversation's ZCode session, stored in the task's own home when the
/// reservation was admitted (`prepareCodevalancheZCodeSession`).
fn zcode_continuity(model: &dyn ModelReservation) -> Continuity {
    match model.zcode().and_then(|admitted| admitted.session_id.clone()) {
        Some(session_id) => Continuity::AcpResume { session_id },
        None => Continuity::Fresh,
    }
}
/// The conversation's Pi session, recorded in the task's own session namespace
/// when the reservation was admitted (`prepareCodevalancheDedicatedSession`).
fn pi_continuity(model: &dyn ModelReservation) -> Continuity {
    match model.pi().and_then(|admitted| admitted.stored_session.clone()) {
        Some((session_id, _)) => Continuity::AcpResume { session_id },
        None => Continuity::Fresh,
    }
}
/// The conversation's Muse session, recorded in the task's own session namespace
/// when the reservation was admitted (`prepareCodevalancheDedicatedSession`).
fn muse_continuity(model: &dyn ModelReservation) -> Continuity {
    match model.muse().and_then(|admitted| admitted.stored_session.clone()) {
        Some(session_id) => Continuity::AcpResume { session_id },
        None => Continuity::Fresh,
    }
}
/// The conversation's OpenCode session, recorded in the task's own session namespace
/// when the reservation was admitted (`prepareCodevalancheDedicatedSession`).
fn opencode_continuity(model: &dyn ModelReservation) -> Continuity {
    match model.opencode().and_then(|admitted| admitted.stored_session.clone()) {
        Some(session_id) => Continuity::AcpResume { session_id },
        None => Continuity::Fresh,
    }
}
/// The values of the child's credential-shaped variables (the redaction list).
fn acp_secrets(model: &dyn ModelReservation) -> Vec<String> {
    let Some(admitted) = model.acp() else { return vec![] };
    let pattern = regex::Regex::new(r"(?i)KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL").expect("static pattern");
    admitted.environment.iter().filter(|(name, value)| pattern.is_match(name) && !value.is_empty()).map(|(_, value)| value.clone()).collect()
}

/// The effect owner. A desktop run's only capability is `external_agent.run`
/// (an actor, never an effect); a `native.tool.call` is a Codex
/// `item/tool/call` for one of our own tools, answered by `agents_tools` as
/// the incumbent's router does, or refused as a request no host owns.
#[derive(Default)]
pub struct ShellEffects {
    pub tools: ToolEnv,
}
impl NativeEffectOwner for ShellEffects {
    fn execute_actor_call(&self, ctx: &AgentContext, scope: &RunScope, cwd: &Path, choice: &ModelChoice, request: &NativeToolRequest) -> AgentResult<NativeEffectResult> {
        self.execute_call(ctx, scope, request, Some((cwd, choice)))
    }
    fn execute(&self, ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest) -> AgentResult<NativeEffectResult> {
        self.execute_call(ctx, scope, request, None)
    }
}
impl ShellEffects {
    fn execute_call(&self, ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest, actor: Option<(&Path, &ModelChoice)>) -> AgentResult<NativeEffectResult> {
        if request.capability_id == "native.tool.call" {
            if crate::playlist_mode::mission_fixture_active()
                && !request.input["tool"].as_str().is_some_and(crate::playlist_mode::mission_ai::tool_allowed)
            {
                return Err(refuse("playlist_mission_tool_refused"));
            }
            return agents_tools::execute_codex(&self.tools, ctx, scope, request, actor);
        }
        Err(refuse("native_effect_capability_unowned"))
    }
}

/// The selected API key from the reservation's own launch environment.
fn launch_key(model: &dyn ModelReservation, name: &str) -> AgentResult<String> {
    model
        .launch_material(&[])?
        .environment
        .get(name)
        .filter(|value| !value.trim().is_empty())
        .cloned()
        .ok_or_else(|| refuse("native_api_key_required"))
}
/// A route whose records have no native credential scope (any route but the
/// two API-key and two account routes). Refused rather than bound to another
/// value: a different scope would not match Node's records and would silently
/// start a new conversation.
fn account_scope_unavailable() -> AgentError {
    refuse("native_continuity_credential_scope_unavailable")
}

/// `resolveClaudeCliExecutionCredentialFingerprint` for a managed run: the
/// session binds the execution (store epoch, credential, policy), not the key.
fn wrapped(model: &dyn ModelReservation, fingerprint: String) -> String {
    match model.managed_run() {
        Some(run) => run.wrap_claude_fingerprint(fingerprint),
        None => fingerprint,
    }
}

/// The Codex thread store Node shares on disk (`codex-threads.json`).
pub struct CodexThreads {
    pub env: plan_stores::codex_threads::StoreEnv,
}
impl CodexThreads {
    /// `deriveCodevalancheDesktopCodexApiKeyRuntimeIdentity`: driver `openai`,
    /// no account, the key's scope, the run's model and its CODEX_HOME.
    fn identity(&self, model: &dyn ModelReservation) -> AgentResult<plan_stores::codex_threads::ThreadIdentity> {
        let facts = model.facts();
        if crate::playlist_mode::mission_fixture_active()
            && crate::playlist_mode::mission_ai::matches_choice(&facts.choice)
        {
            return Ok(plan_stores::codex_threads::ThreadIdentity {
                account: plan_stores::codex_threads::AccountIdentity {
                    driver_id: "codex".into(), account_ref: None,
                    credential_scope: crate::playlist_mode::mission_ai::IDENTITY.into(),
                },
                model_id: facts.choice.model_id.clone(),
                codex_home: model.launch_material(&[])?.environment["PLAYLIST_MISSION_ROOT"].clone(),
                connection_id: Some(facts.choice.connection_id.clone()),
            });
        }
        let launch = model.launch_material(&[])?;
        let home = launch.environment.get("CODEX_HOME")
            .filter(|home| Path::new(home).is_absolute())
            .cloned()
            .ok_or_else(|| refuse("native_codex_home_unavailable"))?;
        let root = self.env.vars.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
            .ok_or_else(|| refuse("native_codex_home_unavailable"))?;
        codevalanche_ai_connections::accounts::codex_home::validate_write_home(Path::new(root), Path::new(&home))
            .map_err(refuse)?;
        match route(&facts.choice.harness_id, &facts.choice.driver_id)? {
            Route::CodexApiKey => {}
            // `deriveCodevalancheDesktopCodexLocalRuntimeIdentity`: the vendor
            // driver, no account, the generated home's own scope, the vendor's
            // model id and that home.
            kind @ (Route::CodexGateway | Route::CodexLocal | Route::CodexEngine) => {
                let scope = Path::new(&home)
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .ok_or_else(|| refuse("native_codex_home_unavailable"))?;
                return Ok(plan_stores::codex_threads::ThreadIdentity {
                    account: plan_stores::codex_threads::AccountIdentity {
                        driver_id: facts.choice.driver_id.clone(),
                        account_ref: None,
                        credential_scope: scope,
                    },
                    model_id: match kind {
                        Route::CodexLocal => local_model(&facts.choice, false)?,
                        // The served tag (`modelId: input.modelTag`).
                        Route::CodexEngine => engine_model(&facts.choice)?,
                        _ => gateway_model(&facts.choice)?,
                    },
                    codex_home: home,
                    // A managed vendor key's thread belongs to its connection.
                    connection_id: model.managed_run().and_then(|run| run.lease()).map(|lease| lease.connection_id().to_owned()),
                });
            }
            // `prepareCodexCliSubscriptionRunIdentity`: the home the run's
            // CLI uses (`resolveCodevalancheDesktopCodexHome`), then the
            // account's identity read from its auth file.
            Route::CodexAccount => {
                return super::agents_owners_codex_identity::subscription_identity(&home, &facts.choice.model_id, super::agents_owners_codex_identity::now_ms());
            }
            _ => return Err(account_scope_unavailable()),
        }
        let key = launch_key(model, "OPENAI_API_KEY")?;
        // A managed key's scope binds its execution, not the key alone
        // (`resolveCodevalancheCodexApiKeyHomeBinding`).
        let lease = model.managed_run().and_then(|run| run.lease());
        Ok(plan_stores::codex_threads::ThreadIdentity {
            account: plan_stores::codex_threads::AccountIdentity {
                driver_id: "openai".into(),
                account_ref: None,
                credential_scope: lease.map_or_else(|| plan_stores::codex_threads::api_key_credential_scope(&key), |lease| provider_routes::managed::codex_api_key_scope(lease, &key)),
            },
            model_id: facts.choice.model_id.clone(),
            codex_home: home,
            connection_id: lease.map(|lease| lease.connection_id().to_owned()),
        })
    }
}
impl ContinuityStore for CodexThreads {
    fn read(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<Continuity> {
        let identity = self.identity(model)?;
        let options = plan_stores::codex_threads::ReadOptions::native_run(&identity);
        let stored = plan_stores::codex_threads::read(&self.env, &scope.workspace_id, &scope.conversation_id, Some(&identity), options)?;
        if let Some(record) = stored {
            return Ok(Continuity::CodexResume { thread_id: record.thread_id });
        }
        // Home-scoped lookup leaves records from a different home intact.
        // A task with no local thread uses the existing fresh history path.
        let fork = super::agents_owners_history::codex_fork(ctx, scope, |source| {
            Ok(plan_stores::codex_threads::read(&self.env, &scope.workspace_id, source, Some(&identity), options)?.map(|record| record.thread_id))
        });
        Ok(match fork {
            Some((thread_id, last_turn_id)) => Continuity::CodexFork { thread_id, last_turn_id },
            None => Continuity::Fresh,
        })
    }
    fn record(&self, _: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, identity: &NativeIdentity) -> AgentResult<()> {
        let NativeIdentity::Codex { thread_id, .. } = identity else {
            return Err(refuse("native_plan_route_unported"));
        };
        let claimed = self.identity(model)?;
        plan_stores::codex_threads::upsert(&self.env, &scope.workspace_id, &scope.conversation_id, thread_id, Some(&claimed), None)?
            .map(|_| ())
            .ok_or_else(|| refuse("codex_cli_thread_store_write_failed"))
    }
}

/// The Claude session store Node shares on disk (`claude-threads.json`).
pub struct ClaudeSessions {
    pub path: PathBuf,
    /// The composition values FN-2's owner is prepared from (the account route).
    pub values: BTreeMap<String, String>,
    /// The account route's binding per conversation, made when the run reads
    /// its session and used again when it records it (Node keeps both in one
    /// call frame). A later run of the conversation replaces it.
    pub accounts: std::sync::Mutex<BTreeMap<(String, String), super::agents_owners_claude_identity::ClaudeAccount>>,
}
impl ClaudeSessions {
    pub fn new(path: PathBuf, values: BTreeMap<String, String>) -> Self {
        Self { path, values, accounts: Default::default() }
    }
    /// The API-key route's fingerprint: sha256 hex of ANTHROPIC_API_KEY, and
    /// the bare wire model the CLI runs. The account route binds its
    /// subscription account first (`resolveClaudeSubscriptionAccountBinding`).
    fn binding(&self, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<(String, String, Option<plan_stores::claude_sessions::AccountScope>)> {
        let facts = model.facts();
        // `resolveClaudeCliExecutionCredentialFingerprint`: a gateway session is
        // bound to the vendor, its endpoint and the key's digest, and recorded
        // under the vendor's own model id.
        if route(&facts.choice.harness_id, &facts.choice.driver_id)? == Route::ClaudeGateway {
            let gateway = gateway_of(&facts.choice.driver_id)?;
            let key = launch_key(model, "ANTHROPIC_API_KEY")?;
            return Ok((gateway_model(&facts.choice)?, wrapped(model, claude_home::gateway_fingerprint(gateway.driver_id, gateway.base_url, &key)), None));
        }
        // `resolveClaudeCliExecutionCredentialFingerprint` (`local_engine`): the
        // engine's endpoint under this profile's continuity root, recorded under
        // the served tag.
        if route(&facts.choice.harness_id, &facts.choice.driver_id)? == Route::ClaudeEngine {
            let root = self.path.parent().map(|root| root.to_string_lossy().into_owned()).ok_or_else(account_scope_unavailable)?;
            let base = model.launch_material(&[])?.environment.get("ANTHROPIC_BASE_URL").cloned().unwrap_or_default();
            return Ok((engine_model(&facts.choice)?, claude_home::local_engine_fingerprint(&root, &base), None));
        }
        // A local server's session is bound to the driver and its endpoint under
        // this profile's continuity root, and recorded under the server's own id.
        if route(&facts.choice.harness_id, &facts.choice.driver_id)? == Route::ClaudeLocal {
            let root = self.path.parent().map(|root| root.to_string_lossy().into_owned()).ok_or_else(account_scope_unavailable)?;
            let base = model.launch_material(&[])?.environment.get("ANTHROPIC_BASE_URL").cloned().unwrap_or_default();
            return Ok((local_model(&facts.choice, true)?, claude_home::local_server_fingerprint(&facts.choice.driver_id, &root, &base), None));
        }
        let wire_model = claude_wire_model(&facts.choice.model_id)?;
        if route(&facts.choice.harness_id, &facts.choice.driver_id)? == Route::ClaudeAccount {
            let map = self.values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
            let owner = crate::native_route_extensions::ai_connections::prepare(&map)
                .ok_or_else(|| refuse("native_owner_unavailable"))?;
            let environment = model.launch_material(&[])?.environment;
            let account = super::agents_owners_claude_identity::bind(owner.snapshot().context, environment)?;
            let bound = (account.credential_fingerprint.clone(), account.account_scope.clone());
            let mut accounts = self.accounts.lock().unwrap_or_else(|e| e.into_inner());
            accounts.insert((scope.workspace_id.clone(), scope.conversation_id.clone()), account);
            while accounts.len() > 256 {
                let first = accounts.keys().next().cloned().expect("non-empty");
                accounts.remove(&first);
            }
            return Ok((wire_model, bound.0, bound.1));
        }
        if route(&facts.choice.harness_id, &facts.choice.driver_id)? != Route::ClaudeApiKey {
            return Err(account_scope_unavailable());
        }
        use sha2::Digest;
        let key = launch_key(model, "ANTHROPIC_API_KEY")?;
        let fingerprint = sha2::Sha256::digest(key.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        Ok((wire_model, wrapped(model, fingerprint), None))
    }
    /// What the turn's session is recorded under: the API-key binding, or the
    /// account bound when the run read it, with the fingerprint verified again
    /// (`resolveClaudeFullPublicationCredentialFingerprint`). An account run
    /// whose binding is gone records nothing rather than another scope.
    fn publication(&self, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<(String, String, Option<plan_stores::claude_sessions::AccountScope>)> {
        let facts = model.facts();
        if route(&facts.choice.harness_id, &facts.choice.driver_id)? != Route::ClaudeAccount {
            return self.binding(scope, model);
        }
        let accounts = self.accounts.lock().unwrap_or_else(|e| e.into_inner());
        let account = accounts
            .get(&(scope.workspace_id.clone(), scope.conversation_id.clone()))
            .ok_or_else(account_scope_unavailable)?;
        Ok((claude_wire_model(&facts.choice.model_id)?, account.publication_fingerprint()?, account.account_scope.clone()))
    }
}
impl ContinuityStore for ClaudeSessions {
    fn read(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<Continuity> {
        use plan_stores::claude_sessions as store;
        let (model_id, credential_fingerprint, account_scope) = self.binding(scope, model)?;
        let query = |conversation_id: &str| store::ReadQuery {
            workspace_id: scope.workspace_id.clone(),
            conversation_id: conversation_id.into(),
            model_id: model_id.clone(),
            credential_fingerprint: credential_fingerprint.clone(),
            account_scope: account_scope.clone(),
            allow_model_change: true,
        };
        let stored = store::read(&self.path, &query(&scope.conversation_id))?;
        // A fork with no session of its own continues its source's session
        // (`planCodevalancheClaudeNativeFork`), read from the durable lineage
        // under the same binding, so a fork never crosses accounts.
        Ok(store::continuity(
            stored.as_ref(),
            || super::agents_owners_history::fork(ctx, scope),
            |source| store::read(&self.path, &query(source)),
            store::new_session_id,
        ))
    }
    fn record(&self, _: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, identity: &NativeIdentity) -> AgentResult<()> {
        let NativeIdentity::Claude { session_id } = identity else {
            return Err(refuse("native_plan_route_unported"));
        };
        let (model_id, credential_fingerprint, account_scope) = self.publication(scope, model)?;
        plan_stores::claude_sessions::upsert(
            &self.path,
            &plan_stores::claude_sessions::UpsertInput {
                workspace_id: scope.workspace_id.clone(),
                conversation_id: scope.conversation_id.clone(),
                model_id,
                credential_fingerprint,
                session_id: session_id.clone(),
                account_scope,
            },
            None,
        )
        .map(|_| ())
    }
}

/// The declared window of a Codevalanche-served model (catalog, installed
/// import, Browse install) read per plan from this profile's owner.
pub fn engine_window(values: &BTreeMap<String, String>) -> Arc<dyn Fn(&str) -> Option<u64> + Send + Sync> {
    let values = values.clone();
    Arc::new(move |selected| {
        let map = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let owner = crate::native_route_extensions::ai_connections::prepare(&map)?;
        codevalanche_ai_connections::local_ai::engine_max_window(&owner.snapshot().context, selected)
    })
}
/// FN-2's trusted Codex runtime version for this profile, read per plan from
/// the live AI connections owner (never cached across a runtime update).
pub fn trusted_codex_version(values: &BTreeMap<String, String>) -> Arc<dyn Fn() -> Option<String> + Send + Sync> {
    let values = values.clone();
    Arc::new(move || {
        let map = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let owner = crate::native_route_extensions::ai_connections::prepare(&map)?;
        codevalanche_ai_connections::qualification::resolve_trusted_codex(&owner.snapshot().context)
            .ok()
            .map(|trusted| trusted.version)
    })
}

/// The plan owner the runtime composes: `NativePlans` over these sources.
pub fn plans(values: &BTreeMap<String, String>) -> Arc<codevalanche_agent_runtime::runtime::native_plans::NativePlans> {
    // The Browser settings the browser tools' site consent reads.
    super::agents_tools_browser::configure(values);
    // FN-7 L7a: the person's Codex the run half of the elevated sandbox asks.
    super::codex_sandbox::configure(values);
    Arc::new(codevalanche_agent_runtime::runtime::native_plans::NativePlans::new(
        helper_path(),
        client_version(),
        Arc::new(ShellPlanSources {
            codex: Some(Arc::new(CodexThreads {
                env: plan_stores::codex_threads::StoreEnv::native(values.clone()),
            })),
            claude: Some(Arc::new(ClaudeSessions::new(
                PathBuf::from(plan_stores::claude_sessions::resolve_store_path(
                    &|name| values.get(name).cloned(),
                    plan_stores::claude_sessions::Platform::current(),
                    &|| std::env::home_dir().map(|home| home.to_string_lossy().into_owned()).unwrap_or_default(),
                )),
                values.clone(),
            ))),
            gemini: Some(Arc::new(super::agents_owners_gemini::GeminiSessions::from_values(values))),
            codex_runtime_version: trusted_codex_version(values),
            engine_window: engine_window(values),
            replay: ReplaySupport::default(),
            window: super::agents_owners_history::window_sources(values),
            read_history: true,
            tools: ToolEnv::from_values(values),
            plugins: Some(super::agents_owners_plugins::PluginSources::from_values(values)),
        }),
    ))
}

/// The client version Codex is told (`readCodevalancheClientVersion`: the
/// app's package version, which the shell's own version mirrors).
pub fn client_version() -> String {
    env!("CARGO_PKG_VERSION").into()
}

/// The trusted process helper the run actors launch through: shipped beside
/// the app executable. A missing helper keeps every plan refused
/// (`native_process_helper_unavailable`), never a bare CLI launch.
pub fn helper_path() -> PathBuf {
    let name = codevalanche_platform::executable!("codevalanche-agent-process-host");
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join(name)))
        .unwrap_or_default()
}

#[cfg(test)]
#[path = "agents_owners_plans_tests.rs"]
mod tests;
