//! Resolving a gateway or local-server choice into the child environment its
//! harness is launched with (`claudeCliExternalAgentProvider.ts`,
//! `codexCliExternalAgentProvider.ts`), at the reservation.
use super::{
    claude_home,
    codex_home::{self, GatewayBinding, WireApi},
    codex_managed,
    engine::{self, EngineHold, EngineStarter},
    env::{self, Env},
    gateways::{self, Dialect, Gateway},
    managed::{self, ConnectionRun},
};
use crate::{error::AgentError, ports::ModelChoice, runtime::plan_stores::claude_sessions, AgentResult};
use codevalanche_ai_connections::{configured::guard::RunGuard, feed::run_source::NativeRunSource};
use std::path::{Path, PathBuf};

/// An external local server (`lmstudio`, `openai-compatible-local`) reached by
/// one of the two harnesses.
#[derive(Clone, Copy, Debug)]
pub struct Local {
    pub driver_id: &'static str,
    pub harness_id: &'static str,
}

#[derive(Clone, Copy, Debug)]
pub enum Route {
    /// A vendor's API-key endpoint (`deepseek`, `zai`, `moonshot`, `grok`, `meta`).
    Gateway(&'static Gateway),
    /// A loopback OpenAI-compatible server the person runs themselves.
    Local(Local),
    /// Codevalanche's own managed engine (`creator-local`), through Claude
    /// Code (L5b) or Codex (L5f).
    Engine,
}

fn refuse(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}

/// The route a choice names, or `None` for every route this owner does not
/// own (the account and OpenAI/Anthropic key routes keep their own paths).
pub fn route_of(harness_id: &str, driver_id: &str) -> Option<Route> {
    if driver_id == engine::DRIVER_ID {
        return matches!(harness_id, "claude-code" | "codex").then_some(Route::Engine);
    }
    if let Some(gateway) = gateways::gateway(driver_id) {
        return (gateway.harness_id == harness_id).then_some(Route::Gateway(gateway));
    }
    let driver_id = match driver_id {
        "lmstudio" => "lmstudio",
        "openai-compatible-local" => "openai-compatible-local",
        _ => return None,
    };
    let harness_id = match harness_id {
        "claude-code" => "claude-code",
        "codex" => "codex",
        _ => return None,
    };
    Some(Route::Local(Local { driver_id, harness_id }))
}

/// What the run is for: the exact choice and conversation the home belongs to.
pub struct LaunchInput<'a> {
    /// The models owner's context: a local server is asked for its inventory.
    pub ctx: &'a codevalanche_ai_connections::Context,
    /// The sidecar environment the run was admitted under.
    pub raw_env: &'a Env,
    pub choice: &'a ModelChoice,
    pub workspace_id: &'a str,
    pub conversation_id: &'a str,
    /// The run the reservation is for (the managed engine's round id).
    pub run_id: &'a str,
    /// The run's credential-free provider request (its `input` carries the Projects marker, if any).
    pub request: &'a serde_json::Value,
    /// The Projects owner's vouching for that marker; none installed means none vouched.
    pub projects: Option<&'a engine::projects::Verifier>,
    /// Starts the managed engine for a run; the lock read after it decides.
    pub starter: std::sync::Arc<dyn EngineStarter>,
    /// The run's Stop while it is being admitted (Node: the run's abort signal).
    pub cancelled: &'a dyn Fn() -> bool,
    /// The process's managed-connection authority: where a `cvconn_` lease is captured.
    pub connections: std::sync::Arc<codevalanche_ai_connections::connections_runtime::RuntimeAuthority>,
    /// Told one line of the run's own stdout (with its newline) while the model
    /// waits for another model's turn (`queued`) or loads (`loading`):
    /// `codevalanche.harness_waiting.v1`, on the Codex and Claude Code routes.
    pub notice: Option<&'a dyn Fn(&str)>,
    /// The signed-in identity a managed Codex run's prefix-cache affinity is
    /// bound to (`resolveCodexLocalCacheAuthority`); none: the v2 home.
    pub cache_authority: Option<&'a codex_managed::CacheAuthority>,
}

fn home_error(error: claude_home::HomeError) -> AgentError {
    AgentError::new(500, error.code, error.message)
}

/// The Claude thread store's folder: where Claude Code's own isolated session
/// homes live (`localContinuityRoot`).
pub fn claude_continuity_root(raw_env: &Env) -> Option<PathBuf> {
    let path = claude_sessions::resolve_store_path(
        &|name| raw_env.get(name).cloned(),
        claude_sessions::Platform::current(),
        &|| std::env::home_dir().map(|home| home.to_string_lossy().into_owned()).unwrap_or_default(),
    );
    Path::new(&path).parent().map(Path::to_path_buf)
}

fn key_of(gateway: &Gateway, raw_env: &Env) -> AgentResult<String> {
    let key = raw_env.get(gateway.credential_env_key).map(|value| codevalanche_ai_connections::trim_ecma(value)).unwrap_or("");
    if key.is_empty() {
        // Never a fall-back to the person's own OpenAI or Anthropic key.
        return Err(refuse(if gateway.harness_id == "codex" { "codex_cli_api_key_required" } else { "claude_cli_api_key_required" }));
    }
    Ok(key.to_owned())
}

/// The managed configuration of the source a run of `driver` is admitted under
/// (a local server or engine slot, an account), captured once for the run. A
/// source that does not allow new tasks refuses here with Node's code.
pub(super) fn source_guard(input: &LaunchInput<'_>, driver: &str) -> AgentResult<RunGuard> {
    let mut scoped = input.ctx.clone();
    scoped.env = input.raw_env.clone();
    let guard = RunGuard::capture(&scoped, driver, Some(&input.choice.connection_id));
    if !guard.can_dispatch_new_prompt() {
        return Err(AgentError::new(409, "managed_connection_new_run_unavailable", managed::NEW_RUN_UNAVAILABLE_MESSAGE));
    }
    Ok(guard)
}
/// The source a run over a managed native sign-in (`cvconn_...`, Codex or Claude
/// subscription) is bound to. The model choice must carry the `nativeSourceRef`
/// its observation published, and it must still name the account it was taken
/// under; Node refuses a missing or changed one before anything is spawned
/// (`claudeCliProviderFactory.ts`, `codexCliRunAdmission.ts`). Any other route
/// has no such binding.
///
/// `require` is whether a choice that carries no reference at all is refused
/// (Node: always). A choice that carries one is always held to it.
pub fn native_run_source(input: &LaunchInput<'_>, driver: &str, require: bool) -> AgentResult<Option<NativeRunSource>> {
    use codevalanche_ai_connections::feed::run_source as run;
    if !matches!(driver, "codex" | "anthropic-cli") || !input.choice.connection_id.starts_with("cvconn_") {
        return Ok(None);
    }
    let claude = driver == "anthropic-cli";
    let given = &input.request["policyContext"]["modelChoice"]["options"]["nativeSourceRef"];
    let changed = |code: &str| AgentError::new(409, code, managed::ACCOUNT_CHANGED_MESSAGE);
    if given.is_null() && !require {
        return Ok(None);
    }
    let Some(reference) = given.as_str().filter(|value| value.strip_prefix("ns1_").is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))) else {
        return Err(changed(if claude { run::CHANGED } else { "native_source_reference_required" }));
    };
    let mut scoped = input.ctx.clone();
    scoped.env = input.raw_env.clone();
    // Claude files every refusal as a changed account; Codex as an unavailable configuration.
    NativeRunSource::capture(&scoped, &input.choice.connection_id, driver, Some(reference)).map(Some).map_err(|_| {
        if claude {
            changed(run::CHANGED)
        } else {
            AgentError::new(409, "native_default_configuration_unavailable", managed::NEW_RUN_UNAVAILABLE_MESSAGE)
        }
    })
}
/// The driver whose managed configuration admits a run of this harness over a
/// native source (`credentialRoute === "subscription"` and the third-party CLIs).
pub(super) fn source_driver(harness_id: &str, driver_id: &str) -> Option<&'static str> {
    match (harness_id, driver_id) {
        ("codex", "codex") => Some("codex"),
        ("claude-code", "anthropic-cli") => Some("anthropic-cli"),
        ("gemini-cli", "gemini") => Some("gemini"),
        ("zcode", "zai-plan") => Some("zai-plan"),
        _ => None,
    }
}
fn guard(input: &LaunchInput<'_>, driver: &str) -> AgentResult<()> {
    source_guard(input, driver).map(|_| ())
}

/// The launch environment of a gateway run: an isolated per-conversation home
/// pointing the harness at the vendor's endpoint, the vendor's key as the only
/// key the app holds, and the person's own environment as their terminal has it.
pub fn gateway_environment(gateway: &'static Gateway, input: &LaunchInput<'_>) -> AgentResult<(Env, ConnectionRun)> {
    // Stale picks must not reach Codex with the retired Chat API. Only xAI
    // has an established Responses endpoint among these gateways.
    if gateway.dialect == Dialect::OpenAiChat && gateway.driver_id != "grok" {
        return Err(refuse("model_choice_not_offered"));
    }
    let claude = gateway.dialect == Dialect::AnthropicMessages;
    // The vendor's key is the connection's lease when a managed connection is
    // named; Claude names it only when it is a managed id or native published.
    let named = if claude { managed::claude_connection(&input.connections, &input.choice.connection_id) } else { Some(input.choice.connection_id.as_str()) };
    let bound = managed::bind(&input.connections, gateway.driver_id, named, input.raw_env).map_err(|code| managed::bind_error(&code, claude))?;
    let token = key_of(gateway, &bound.env)?;
    let connection_id = bound.lease.as_ref().map(|lease| lease.connection_id().to_owned());
    let credential_scope = bound.lease.as_ref().map(|lease| managed::codex_execution_fingerprint(lease, "vendor_api_gateway", gateway.base_url, &token));
    let run = ConnectionRun::new(input.connections.clone(), gateway.driver_id, bound.lease, claude);
    let raw_env = &bound.env;
    let model = gateways::wire_model_id(gateway, &input.choice.model_id);
    if model.is_empty() {
        return Err(AgentError::new(
            409,
            "ambiguous_model",
            "Execution requires an exact model selection; Auto must be resolved before provider dispatch.",
        ));
    }
    match gateway.dialect {
        Dialect::AnthropicMessages => {
            let root = claude_continuity_root(raw_env).ok_or_else(|| refuse("claude_local_session_root_required"))?;
            let home = claude_home::create_home(
                gateway.base_url,
                &token,
                &root,
                &claude_home::Continuity {
                    workspace_id: input.workspace_id,
                    conversation_id: input.conversation_id,
                    model_id: &model,
                    driver_id: Some(gateway.driver_id),
                    connection_id: connection_id.as_deref(),
                },
            )
            .map_err(home_error)?;
            let mut overlay = home.env.clone();
            overlay.extend(gateways::model_class_pins(&model).into_iter().map(|(name, value)| (name.to_owned(), value)));
            overlay.insert("CLAUDE_CODE_MAX_RETRIES".into(), gateways::MAX_RETRIES.to_string());
            Ok((env::claude_child(raw_env, &overlay), run))
        }
        Dialect::OpenAiChat => {
            let root = codex_root(raw_env)?;
            let binding = GatewayBinding { wire_api: WireApi::Responses, provider_label: gateway.vendor_label, api_key_env_key: gateway.credential_env_key };
            let home = codex_home::create_home(
                gateway.base_url,
                &token,
                &model,
                None,
                Some(&binding),
                &codex_home::Continuity {
                    root_dir: Path::new(&root),
                    workspace_id: input.workspace_id,
                    conversation_id: input.conversation_id,
                    driver_id: Some(gateway.driver_id),
                    connection_id: connection_id.as_deref(),
                    credential_scope: credential_scope.as_deref(),
                },
                0,
            )
            .map_err(home_error)?;
            Ok((env::codex_child(raw_env, &home.env, &home.home.to_string_lossy(), Some(gateway.credential_env_key), false), run))
        }
    }
}

/// The launch environment of an external local server run: the server is asked
/// for its inventory and the protocol (`resolveCodevalancheLocalServerNativeLaunch`),
/// then the harness gets an isolated home pointing at it, and no key at all.
pub fn local_environment(local: Local, input: &LaunchInput<'_>) -> AgentResult<Env> {
    guard(input, local.driver_id)?;
    let model = input.choice.model_id.as_str();
    let claude = local.harness_id == "claude-code";
    if model.is_empty() {
        return Err(if claude {
            AgentError::new(
                409,
                "ambiguous_model",
                "Execution requires an exact model selection; Auto must be resolved before provider dispatch.",
            )
        } else {
            refuse("codex_cli_exact_binding_required")
        });
    }
    let admission = codevalanche_ai_connections::models::local_server_launch(
        input.ctx,
        local.driver_id,
        model,
        if claude { "messages" } else { "responses" },
    )
    .map_err(|refusal| AgentError::new(409, &refusal.code, &refusal.message))?;
    if claude {
        // `launch.baseUrl.replace(/\/v1\/?$/u, "")`: Claude Code adds `/v1` itself.
        let stripped = admission.base_url.strip_suffix('/').unwrap_or(&admission.base_url);
        let stripped = stripped.strip_suffix("/v1").map_or(admission.base_url.as_str(), |bare| bare);
        let root = claude_continuity_root(input.raw_env).ok_or_else(|| refuse("claude_local_session_root_required"))?;
        let home = claude_home::create_home(
            stripped,
            admission.token,
            &root,
            &claude_home::Continuity {
                workspace_id: input.workspace_id,
                conversation_id: input.conversation_id,
                model_id: model,
                driver_id: Some(local.driver_id),
                connection_id: None,
            },
        )
        .map_err(home_error)?;
        let mut overlay = home.env.clone();
        if let Some(window) = admission.effective_window(stripped) {
            apply_local_claude_window(&mut overlay, model, window);
            // External servers can load windows below the managed engine's
            // output floor. Leave room for the prompt on those models too.
            if window < 8192 {
                let cap = (window / 2).max(1).to_string();
                overlay.insert("CLAUDE_CODE_MAX_OUTPUT_TOKENS".into(), cap.clone());
                overlay.insert("CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS".into(), cap);
            }
        } else {
            overlay.extend(local_claude_model_pins(model));
        }
        return Ok(env::claude_child(input.raw_env, &overlay));
    }
    let root = codex_root(input.raw_env)?;
    let home = codex_home::create_home(
        &admission.base_url,
        admission.token,
        model,
        admission.effective_window(&admission.base_url),
        None,
        &codex_home::Continuity {
            root_dir: Path::new(&root),
            workspace_id: input.workspace_id,
            conversation_id: input.conversation_id,
            driver_id: Some(local.driver_id),
            connection_id: None,
            credential_scope: None,
        },
        codex_home::stream_idle_timeout_ms(&|name| input.raw_env.get(name).cloned()),
    )
    .map_err(home_error)?;
    Ok(env::codex_child(input.raw_env, &home.env, &home.home.to_string_lossy(), None, true))
}

/// `input.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR`: where generated Codex homes live.
pub(super) fn codex_root(raw_env: &Env) -> AgentResult<String> {
    raw_env
        .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
        .map(|value| codevalanche_ai_connections::trim_ecma(value).to_owned())
        .filter(|value| Path::new(value).is_absolute())
        .ok_or_else(|| refuse("codex_local_session_root_required"))
}

/// The managed engine's run (`local_engine`): the served tag, the engine
/// grant, the model loaded and ready, one round held for the run, then an
/// isolated home pointing at the engine and the loaded window. The Codex run's
/// terminal contract names the trusted Codex binary the run launches.
pub fn engine_environment(input: &LaunchInput<'_>) -> AgentResult<(Env, EngineHold)> {
    let trusted = (input.choice.harness_id == "codex")
        .then(|| codevalanche_ai_connections::qualification::resolve_trusted_codex(input.ctx).ok())
        .flatten()
        .map(|trusted| codex_managed::TrustedRuntime { version: trusted.version, sha256: trusted.sha256 });
    engine_environment_with(input, trusted.as_ref())
}

/// `engine_environment` with the trusted Codex runtime given (Claude Code: none).
pub fn engine_environment_with(input: &LaunchInput<'_>, trusted_codex: Option<&codex_managed::TrustedRuntime>) -> AgentResult<(Env, EngineHold)> {
    guard(input, engine::DRIVER_ID)?;
    let claude = input.choice.harness_id != "codex";
    let selected = format!("{}:{}", engine::DRIVER_ID, input.choice.model_id);
    let tag = engine::served_model_tag(&selected, claude)
        .ok_or_else(|| AgentError::new(409, "local_harness_engine_only", engine::engine_only_message(claude)))?;
    let grant = engine::grant(input.raw_env, input.starter.as_ref(), input.ctx.transport.as_ref(), claude).map_err(|(code, message)| AgentError::new(409, &code, &message))?;
    // With a round transport wired (always, natively), a model the runtime
    // cannot name cannot hold a round. Codex waits for and leases the served
    // tag itself and only words its notices with the runtime's label.
    let runtime = codevalanche_ai_connections::local_ai::runtime_model(input.ctx, &selected);
    let (runtime_tag, label) = match (claude, runtime) {
        (true, runtime) => runtime.ok_or_else(|| refuse("local_round_lease_binding_unavailable"))?,
        (false, runtime) => (tag.clone(), runtime.map_or_else(|| tag.clone(), |(_, label)| label)),
    };
    let transport = input.ctx.transport.clone();
    // One observation per engine and model, joined by every run that waits
    // for it; this run leaves alone when it is stopped.
    let surface = format!("{}::{}", grant.base, grant.engine_root.display());
    // Check of 1.1.58: the waiting and loading lines speak on every local
    // route (they were Codex only; a Claude Code run on Gemma waited silently).
    // The throttle is the observation's own.
    let source = if claude { "claude_cli" } else { "codex_cli" };
    let mut loading = super::harness_telemetry::LoadingNotice::new(&runtime_tag);
    let mut on_progress = |progress: &engine::acquire::Progress| {
        if let Some(notice) = input.notice {
            if let Some(elapsed) = loading.observe(progress.elapsed_ms, progress) {
                notice(&format!("{}\n", super::harness_telemetry::loading_envelope(source, Some(&label), elapsed)));
            } else if let Some(elapsed) = loading.observe_queued(progress.elapsed_ms, progress) {
                notice(&format!("{}\n", super::harness_telemetry::queued_envelope(source, Some(&label), elapsed)));
            }
        }
    };
    // Check of 1.1.58: one local turn at a time on the engine, in the order
    // they asked; the row says what this one waits for. Stop leaves the line.
    let turn = engine::turns::take_turn(&runtime_tag, input.cancelled, &mut |waiting, elapsed| {
        if let Some(notice) = input.notice {
            let line = match waiting {
                engine::turns::Waiting::SameModel => super::harness_telemetry::turn_envelope(source, Some(&label), elapsed),
                engine::turns::Waiting::OtherModel => super::harness_telemetry::queued_envelope(source, Some(&label), elapsed),
            };
            notice(&format!("{line}\n"));
        }
    })
    .ok_or_else(|| AgentError::new(409, "local_engine_model_wait_aborted", &format!("The run was cancelled while {label} waited for its turn.")))?;
    // Check of 1.1.58: an engine that died while this run waited for it
    // (sleep and resume, a driver reset) is started again once, and the model
    // with it, instead of ending the run as "not running".
    let mut grant = grant;
    let mut surface = surface;
    let mut restarted = false;
    let ready = loop {
        let ready = engine::acquire::acquire_observed(
            &surface,
            &engine::ReadyInput {
                model_id: &selected,
                model_tag: &runtime_tag,
                model_label: &label,
                replan_if_stale: true,
                timeout_ms: engine::READY_TIMEOUT_MS,
                poll_ms: engine::READY_POLL_MS,
            },
            |abandoned| {
                Box::new(engine::acquire::OwnedReady {
                    transport: transport.clone(),
                    base: grant.base.clone(),
                    engine_root: grant.engine_root.clone(),
                    env: input.raw_env.clone(),
                    ctx: input.ctx.clone(),
                    starter: input.starter.clone(),
                    started: std::time::Instant::now(),
                    abandoned,
                })
            },
            input.cancelled,
            &mut on_progress,
        );
        let gone = matches!(&ready, engine::Ready::Failed { code, .. } if code == "local_engine_unavailable");
        if !gone || restarted || (input.cancelled)() {
            break ready;
        }
        restarted = true;
        match engine::grant(input.raw_env, input.starter.as_ref(), input.ctx.transport.as_ref(), claude) {
            Ok(again) => {
                surface = format!("{}::{}", again.base, again.engine_root.display());
                grant = again;
            }
            Err(_) => break ready,
        }
    };
    let binding = match ready {
        engine::Ready::Failed { code, message } => return Err(AgentError::new(409, &code, &message)),
        engine::Ready::Ok { binding: Some(binding), .. } => binding,
        engine::Ready::Ok { binding: None, .. } => return Err(refuse("local_round_lease_binding_unavailable")),
    };
    // 1.1.79.2: the wait may have restarted the engine (the first start after
    // an update upgrades an old llama pack and restarts it to pick it up); a
    // restarted engine has a new token, so the run takes the current one.
    if let Some(token) = engine::client_token(transport.as_ref(), &grant.base, &grant.engine_root) {
        grant.token = token;
    }
    let rounds: std::sync::Arc<dyn engine::RoundTransport> = std::sync::Arc::new(engine::HttpRoundTransport {
        transport: transport.clone(),
        base: grant.base.clone(),
        engine_root: grant.engine_root.clone(),
        owner_pid: std::process::id(),
    });
    let round_id = engine::opaque_id(input.run_id);
    // One lease per Projects operation (`readCodevalancheProjectsLocalRoundAcquisitionId`).
    let acquisition_id = engine::projects::acquisition_id(Some(input.run_id), &input.request["input"], input.projects).unwrap_or_else(engine::new_acquisition_id);
    let lease = engine::retain(rounds, &runtime_tag, &round_id, &binding, &acquisition_id, input.cancelled)
        .map_err(|(code, _)| refuse(&code))?;
    let window = lease.binding.context_window_tokens;
    // `localEngineContextWindow`: the window the engine applied to the held
    // model, and the model's declared ceiling (the meter's, as the models route
    // publishes it).
    let context = crate::ports::LocalEngineContext {
        effective_window_tokens: Some(window).filter(|tokens| *tokens > 0),
        max_window_tokens: codevalanche_ai_connections::local_ai::model_window(input.ctx, &runtime_tag).and_then(|found| found["maxTokens"].as_u64()).filter(|tokens| *tokens > 0),
        model_label: label.clone(),
    };
    if !claude {
        let authority = codex_managed::RoundAuthority {
            acquisition_id: lease.acquisition_id.clone(),
            lease_token: lease.token().unwrap_or_default().to_owned(),
            round_id: round_id.clone(),
            model_tag: runtime_tag.clone(),
            binding: lease.binding.clone(),
        };
        let terminal = codex_managed::qualify_terminal(trusted_codex);
        // What the run trace records at spawn: whether the honest-ending
        // contract is on and, if it is not, why (`local_terminal_contract`).
        // The ready wait returned a binding, so the instance is bound.
        let traced = input.run_id.trim();
        crate::runtime::run_trace::trace(if traced.is_empty() { "codex-run-unknown" } else { traced }, "local_terminal_contract", codex_managed::describe_terminal(trusted_codex, true));
        // The catalog must describe the leased model, never a similarly
        // named download, a different quantization or an external endpoint.
        let sees_images = codevalanche_ai_connections::local_ai::installed_models(input.ctx)
            .iter().any(|m| m.model_id == selected && m.tag == runtime_tag && m.sees_images);
        let home = codex_managed::create_managed_home(&codex_managed::ManagedInput {
            sees_images,
            base: &grant.base,
            token: &grant.token,
            model_tag: &tag,
            window: Some(window),
            instance_binding: Some(&binding),
            managed_run_id: Some(&round_id),
            round: Some(&authority),
            terminal: terminal.as_ref(),
            temp_root: None,
            continuity: Some(&codex_home::Continuity {
                root_dir: &input.ctx.user_data,
                workspace_id: input.workspace_id,
                conversation_id: input.conversation_id,
                driver_id: None,
                connection_id: None,
                credential_scope: None,
            }),
            cache_authority: input.cache_authority,
            idle_timeout_ms: codex_home::stream_idle_timeout_ms(&|name| input.raw_env.get(name).cloned()),
        })
        .map_err(home_error)?;
        codex_managed::check_round_thread_config(&authority, home.thread_config.as_ref()).map_err(refuse)?;
        let mut child = env::codex_child(input.raw_env, &home.env, &home.home.to_string_lossy(), None, true);
        codevalanche_ai_connections::accounts::codex_home::set_write_home(&mut child, &home.home).map_err(refuse)?;
        let mut hold = EngineHold::new(Some(lease), binding, runtime_tag, grant, transport, claude, true);
        hold.write_home = home.write_home;
        hold.turn = Some(turn);
        hold.context = Some(context);
        hold.round_id = Some(round_id.clone());
        hold.trace_run_id = Some(traced.to_owned()).filter(|id| !id.is_empty());
        hold.codex_round = home.thread_config.map(|thread_config| crate::ports::CodexRound { thread_config, secrets: vec![authority.lease_token.clone()] });
        return Ok((child, hold));
    }
    let root = claude_continuity_root(input.raw_env).ok_or_else(|| refuse("claude_local_session_root_required"))?;
    let home = claude_home::create_home(
        &grant.base,
        &grant.token,
        &root,
        &claude_home::Continuity {
            workspace_id: input.workspace_id,
            conversation_id: input.conversation_id,
            model_id: &tag,
            driver_id: None,
            connection_id: None,
        },
    )
    .map_err(home_error)?;
    let mut overlay = home.env.clone();
    apply_local_claude_window(&mut overlay, &tag, window);
    // Only the managed engine uses this smaller response budget.
    if window < 49_152 {
        overlay.insert("CLAUDE_CODE_MAX_OUTPUT_TOKENS".into(), "4096".into());
    }
    let round_headers = [
        format!("{}: v1", codex_managed::ROUND_CONTRACT_HEADER),
        format!(
            "{}: {}",
            codex_managed::ROUND_ACQUISITION_HEADER,
            lease.acquisition_id
        ),
        format!(
            "{}: {}",
            codex_managed::ROUND_TOKEN_HEADER,
            lease.token().unwrap_or_default()
        ),
        format!("{}: {}", codex_managed::INSTANCE_HEADER, binding.to_json()),
    ]
    .join("\n");
    overlay.insert("ANTHROPIC_CUSTOM_HEADERS".into(), round_headers);
    let child = env::claude_child(input.raw_env, &overlay);
    let mut hold = EngineHold::new(Some(lease), binding, runtime_tag, grant, transport, claude, false);
    hold.turn = Some(turn);
    hold.context = Some(context);
    Ok((child, hold))
}

fn apply_local_claude_window(overlay: &mut Env, tag: &str, window: u64) {
    overlay.insert("CLAUDE_CODE_MAX_CONTEXT_TOKENS".into(), window.to_string());
    overlay.insert("CLAUDE_CODE_AUTO_COMPACT_WINDOW".into(), window.to_string());
    overlay.insert(
        "CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS".into(),
        (window / 6).clamp(4096, 25_000).to_string(),
    );
    overlay.extend(local_claude_model_overlay(tag, window));
}

/// 6 Dec 2026 (1.1.79.2, Neon): Claude Code on the local engine named only the
/// main model, so its own small/fast calls (titles, summaries) and subagents
/// asked for its default Anthropic ids, which the engine does not serve; and it
/// asked for a 32000-token answer whatever the window. Every model class and
/// subagents now name the loaded model, and the answer cap is a quarter of the
/// window (4K at least, 32K at most), so the prompt keeps the rest.
pub(crate) fn local_claude_model_overlay(tag: &str, window: u64) -> Vec<(String, String)> {
    let mut overlay = local_claude_model_pins(tag);
    overlay.push(("CLAUDE_CODE_MAX_OUTPUT_TOKENS".into(), (window / 4).clamp(4096, 32_000).to_string()));
    overlay
}

// External servers need the same model pins even without a known window.
// Their own output budgets remain independent of the managed engine.
fn local_claude_model_pins(tag: &str) -> Vec<(String, String)> {
    let mut overlay: Vec<(String, String)> = gateways::model_class_pins(tag).into_iter().map(|(name, value)| (name.to_owned(), value)).collect();
    if !overlay.is_empty() {
        overlay.push(("CLAUDE_CODE_SUBAGENT_MODEL".into(), codevalanche_ai_connections::trim_ecma(tag).to_owned()));
    }
    overlay
}

#[cfg(test)]
mod local_claude_overlay_tests {
    #[test]
    fn claude_code_on_the_local_engine_names_the_loaded_model_everywhere_and_caps_its_answer() {
        let overlay: std::collections::BTreeMap<_, _> = super::local_claude_model_overlay("ggml-org.qwen4-35b-a3b-gguf:q4_k_m", 65_536).into_iter().collect();
        for name in ["ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"] {
            assert_eq!(overlay[name], "ggml-org.qwen4-35b-a3b-gguf:q4_k_m", "{name}");
        }
        assert_eq!(overlay["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "16384");
        let small: std::collections::BTreeMap<_, _> = super::local_claude_model_overlay("m", 8192).into_iter().collect();
        assert_eq!(small["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "4096");
        let large: std::collections::BTreeMap<_, _> = super::local_claude_model_overlay("m", 1_048_576).into_iter().collect();
        assert_eq!(large["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "32000");
    }
}

fn source_run(input: &LaunchInput<'_>, driver: &str, claude: bool, source: RunGuard) -> ConnectionRun {
    ConnectionRun::of_source(input.connections.clone(), driver, claude, source)
}

/// What a launch hands the reservation: the child environment, the managed
/// engine's hold, and the managed-connection run (lease or ambient key).
pub struct Launched {
    pub env: Env,
    pub engine: Option<EngineHold>,
    pub connection: Option<ConnectionRun>,
}

/// The environment for a route this owner owns, and what a managed-engine run
/// holds until its reservation ends.
pub fn environment(route: Route, input: &LaunchInput<'_>) -> AgentResult<(Env, Option<EngineHold>)> {
    launch(Some(route), input).map(|launched| (launched.env, launched.engine))
}

/// Every route's launch: a gateway, a local server, the managed engine, or (no
/// route) the Anthropic and OpenAI API-key routes, which bind a managed
/// connection's lease into the environment `input.raw_env` already holds.
pub fn launch(route: Option<Route>, input: &LaunchInput<'_>) -> AgentResult<Launched> {
    match route {
        Some(Route::Gateway(gateway)) => gateway_environment(gateway, input).map(|(env, run)| Launched { env, engine: None, connection: Some(run) }),
        Some(Route::Local(local)) => {
            let source = source_guard(input, local.driver_id)?;
            local_environment(local, input).map(|env| Launched { env, engine: None, connection: Some(source_run(input, local.driver_id, local.harness_id == "claude-code", source)) })
        }
        Some(Route::Engine) => {
            let source = source_guard(input, engine::DRIVER_ID)?;
            engine_environment(input).map(|(env, hold)| Launched { env, engine: Some(hold), connection: Some(source_run(input, engine::DRIVER_ID, true, source)) })
        }
        None => managed::api_key_launch(input).map(|(env, connection)| Launched { env, engine: None, connection }),
    }
}
