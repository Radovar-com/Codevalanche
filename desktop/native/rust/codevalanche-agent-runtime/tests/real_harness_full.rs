//! Opt-in acceptance probe for official installed vendor CLIs through the real native runtime.
//! Normal CLI authentication only. This test never opens or copies an auth file.
include!("support/run_runtime.rs");
use codevalanche_agent_process::{HelperRunner, ProbeError, ProbeOutput};
use codevalanche_agent_runtime::actors;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

fn probe_id() -> String {
    let mut bytes: [u8; 16] = rand::random();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let value = bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!(
        "{}-{}-{}-{}-{}",
        &value[..8],
        &value[8..12],
        &value[12..16],
        &value[16..20],
        &value[20..]
    )
}

fn read_bounded<R: std::io::Read>(
    mut stream: R,
    limit: usize,
    seen: Arc<std::sync::atomic::AtomicUsize>,
    exceeded: Arc<AtomicBool>,
) -> Result<Vec<u8>, ProbeError> {
    let mut output = Vec::new();
    let mut buffer = [0u8; 1024];
    loop {
        let count = stream.read(&mut buffer).map_err(|_| ProbeError::Io)?;
        if count == 0 {
            return Ok(output);
        }
        if seen
            .fetch_add(count, Ordering::AcqRel)
            .saturating_add(count)
            > limit
        {
            exceeded.store(true, Ordering::Release);
            return Err(ProbeError::OutputLimit);
        }
        output.extend_from_slice(&buffer[..count]);
    }
}
struct RealRunner;
impl HelperRunner for RealRunner {
    fn run(
        &self,
        command: &mut std::process::Command,
        timeout: Duration,
        max_output: usize,
        cancelled: &AtomicBool,
        started: std::sync::mpsc::SyncSender<Result<(), ProbeError>>,
    ) -> Result<ProbeOutput, ProbeError> {
        let mut child =
            codevalanche_process_supervisor::bounded_exchange::OwnedProcess::spawn(command)?;
        let stdout = child.take_stdout().ok_or(ProbeError::Io)?;
        let stderr = child.take_stderr().ok_or(ProbeError::Io)?;
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let exceeded = Arc::new(AtomicBool::new(false));
        let (out_seen, out_exceeded) = (seen.clone(), exceeded.clone());
        let out =
            std::thread::spawn(move || read_bounded(stdout, max_output, out_seen, out_exceeded));
        let err_exceeded = exceeded.clone();
        let err = std::thread::spawn(move || read_bounded(stderr, max_output, seen, err_exceeded));
        let _ = started.send(Ok(()));
        let began = Instant::now();
        let status = loop {
            if cancelled.load(Ordering::Acquire) {
                break Err(ProbeError::Cancelled);
            }
            if exceeded.load(Ordering::Acquire) {
                break Err(ProbeError::OutputLimit);
            }
            if began.elapsed() >= timeout {
                break Err(ProbeError::TimedOut);
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status.success()),
                Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                Err(_) => break Err(ProbeError::Io),
            }
        };
        // This production owner closes the whole captured Job on every exit,
        // so pipe readers cannot keep an npx descendant outside cleanup.
        child.terminate();
        let stdout = out.join().map_err(|_| ProbeError::Io)?;
        let stderr = err.join().map_err(|_| ProbeError::Io)?;
        if exceeded.load(Ordering::Acquire) {
            return Err(ProbeError::OutputLimit);
        }
        let success = status?;
        let stdout = stdout?;
        let _ = stderr?;
        Ok(ProbeOutput { success, stdout })
    }
}
struct RealAuthority(Arc<AtomicBool>);
impl ActorAuthority for RealAuthority {
    fn before_setup(&self) -> std::io::Result<Box<dyn codevalanche_agent_process::SetupGuard>> {
        self.assert_current()
            .map_err(|_| std::io::Error::other("probe revoked"))?;
        Ok(Box::new(()))
    }
    fn assert_current(&self) -> AgentResult<()> {
        if self.0.load(Ordering::Acquire) {
            Ok(())
        } else {
            Err(AgentError::new(403, "probe_revoked", "probe_revoked"))
        }
    }
}
struct RealModel {
    facts: ModelFacts,
    exe: PathBuf,
    root: PathBuf,
    environment: BTreeMap<String, String>,
}
impl ModelReservation for RealModel {
    fn trace(&self, step: &str, details: Value) {
        if step != "native.startup_failed" {
            return;
        }
        let mut safe = json!({"step":step});
        for key in [
            "code",
            "requestMethod",
            "startupPhase",
            "protocolErrorCode",
            "requestErrorKind",
        ] {
            if let Some(value) = details.get(key) {
                if value.is_null()
                    || value.is_i64()
                    || value.as_str().is_some_and(|text| {
                        text.len() <= 100
                            && text.bytes().all(|byte| {
                                byte.is_ascii_alphanumeric() || b"_./:-".contains(&byte)
                            })
                    })
                {
                    safe[key] = value.clone();
                }
            }
        }
        if let Some(root) = self.root.parent() {
            let _ = std::fs::write(root.join("native-failure-stage.json"), safe.to_string());
        }
    }
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn assert_current(&self) -> AgentResult<()> {
        if self.exe.is_file() {
            Ok(())
        } else {
            Err(AgentError::new(
                409,
                "official_cli_missing",
                "official_cli_missing",
            ))
        }
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.assert_current()?;
        Ok(LaunchMaterial {
            executable: self.exe.clone(),
            args: args.to_vec(),
            cwd: self.root.clone(),
            environment: self.environment.clone(),
        })
    }
}
struct RealReservation {
    binding: Value,
    live: Arc<AtomicBool>,
}
impl RunReservation for RealReservation {
    fn binding(&self) -> Value {
        self.binding.clone()
    }
    fn initial_policy(&self) -> AgentResult<Value> {
        Ok(json!({"permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null}))
    }
    fn assert_current(&self) -> AgentResult<()> {
        RealAuthority(self.live.clone()).assert_current()
    }
    fn request_stop(&self, _: bool) -> AgentResult<()> {
        Ok(())
    }
    fn revoke(&self) -> AgentResult<()> {
        self.live.store(false, Ordering::Release);
        Ok(())
    }
    fn actor_authority(&self) -> Arc<dyn ActorAuthority> {
        Arc::new(RealAuthority(self.live.clone()))
    }
    fn helper_runner(&self) -> Arc<dyn HelperRunner> {
        Arc::new(RealRunner)
    }
    fn authorize_effect(&self, _: &str, _: &Value) -> AgentResult<()> {
        self.assert_current()
    }
    fn settle(&self, _: bool, _: bool) -> AgentResult<()> {
        Ok(())
    }
}
struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Ok(Box::new(()))
    }
}
struct RealOwner {
    model: Arc<RealModel>,
    helper: PathBuf,
    harness: &'static str,
    session: String,
    identity: Mutex<Option<actors::NativeIdentity>>,
    /// S4 probe: one stdio MCP server (`command`, `args`, `env`) and the Ask
    /// permission mode (every tool asks), for both turns.
    mcp: Option<Value>,
    ask: bool,
}
impl NativeAiPort for RealOwner {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        Ok(self.model.facts.clone())
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        if request.choice != self.model.facts.choice {
            return Err(AgentError::new(
                409,
                "probe_choice_changed",
                "probe_choice_changed",
            ));
        }
        Ok(ModelAdmission::Ready(self.model.clone()))
    }
}
impl NativeRunHost for RealOwner {
    fn lock_admission(
        &self,
        _: &AgentContext,
        _: &RunScope,
    ) -> AgentResult<Box<dyn AdmissionGuard>> {
        Ok(Box::new(Guard))
    }
    fn reserve(
        &self,
        _: &AgentContext,
        r: &AdmissionRequest,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        Ok(Arc::new(RealReservation {
            binding: json!({"generation":"11111111-1111-4111-8111-111111111111","operationId":format!("real-probe:{}",r.run_id),"journalLogId":"real-probe-journal","tenantId":r.scope.tenant_id,"userId":r.scope.actor_id,"origin":"studio","runId":r.run_id,"admissionRequestId":r.admission_request_id,"requestSha256":r.request_sha256,"workspaceId":r.scope.workspace_id,"conversationId":r.scope.conversation_id}),
            live: Arc::new(AtomicBool::new(true)),
        }))
    }
    fn recover(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        Err(AgentError::new(
            409,
            "probe_recovery_disabled",
            "probe_recovery_disabled",
        ))
    }
    fn retained_handoff(
        &self,
        _: &AgentContext,
        previous: &dyn RunReservation,
        next: &dyn RunReservation,
    ) -> AgentResult<Box<dyn actors::parked::RetainedHandoffAuthority>> {
        previous.assert_current()?;
        next.assert_current()?;
        Ok(Box::new(Transfer))
    }
}
impl ActorPlanOwner for RealOwner {
    fn prepare(
        &self,
        _: &AgentContext,
        scope: &RunScope,
        _: &dyn ModelReservation,
        request: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        let prompt = request.input["prompt"]
            .as_str()
            .ok_or_else(|| AgentError::new(409, "probe_prompt_missing", "probe_prompt_missing"))?;
        if self.harness == "codex" {
            let mut params = json!({"cwd":scope.workspace_root,"runtimeWorkspaceRoots":[scope.workspace_root],"permissions":":danger-full-access","approvalPolicy":"never","approvalsReviewer":"user","config":{"mcp_servers":{}}});
            if let Some(server) = &self.mcp {
                params["config"]["mcp_servers"]["s4probe"] = server.clone();
            }
            let mut turn = json!({"cwd":scope.workspace_root,"runtimeWorkspaceRoots":[scope.workspace_root],"permissions":":danger-full-access","approvalPolicy":"never","approvalsReviewer":"user","input":[{"type":"text","text":prompt,"text_elements":[]}]});
            if self.ask {
                for value in [&mut params, &mut turn] {
                    value["permissions"] = json!(":read-only");
                    value["approvalPolicy"] = json!("on-request");
                }
            }
            let previous = self.identity.lock().unwrap().clone();
            let thread = if let Some(actors::NativeIdentity::Codex { thread_id, .. }) = previous {
                params["threadId"] = json!(thread_id);
                params["excludeTurns"] = json!(true);
                actors::codex::ThreadAction::Resume(params)
            } else {
                params["ephemeral"] = json!(false);
                actors::codex::ThreadAction::Start(params)
            };
            Ok(NativeActorPlan::Codex(actors::codex::CodexRun {
                startup: actors::codex::CodexStartup {
                    discover_permissions: true,
                    ..Default::default()
                },
                operation: actors::codex::CodexOperation::Turn,
                helper: self.helper.clone(),
                args: vec![
                    "-c".into(),
                    "mcp_servers={}".into(),
                    "app-server".into(),
                    "--stdio".into(),
                ],
                initialize: json!({"clientInfo":{"name":"codevalanche-real-acceptance","version":"1"},"capabilities":{"experimentalApi":true,"requestAttestation":false}}),
                thread,
                turn,
                known_secrets: vec![],
                base_time_ms: 0,
                image_store: Box::new(|| {
                    Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
                }),
                plugin: None,
            }))
        } else {
            let mode = if self.ask { "default" } else { "bypassPermissions" };
            let mut launch_options = json!({"model":"codevalanche-harness-default","sessionId":self.session,"resume":self.identity.lock().unwrap().is_some(),"streamInput":true,"replayUserMessages":true,"repositorySettingsTrusted":false,"permissionMode":mode,"permissionPromptTool":"stdio"});
            if let Some(server) = &self.mcp {
                let config = self.model.root.parent().unwrap().join("s4-mcp-config.json");
                std::fs::write(&config, json!({"mcpServers":{"s4probe":server}}).to_string()).unwrap();
                launch_options["mcpConfigPath"] = json!(config.display().to_string());
                launch_options["mcpConfigMode"] = json!("strict");
            }
            Ok(NativeActorPlan::Claude(actors::claude::ClaudeRun {
                helper: self.helper.clone(),
                launch_options,
                collector_options: json!({"launchPermissionMode":mode,"expectedIdentity":{"modelId":"codevalanche-harness-default","sessionId":self.session}}),
                initial_input: json!({"type":"user","message":{"role":"user","content":prompt}}),
                accepts_effort: true,
                mcp: None,
                parked: None,
                plugin: None,
            }))
        }
    }
    fn observe_result(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
        _: &dyn ModelReservation,
        result: &actors::ActorResult,
    ) -> AgentResult<()> {
        if let Some(identity) = &result.identity {
            *self.identity.lock().unwrap() = Some(identity.clone());
        }
        Ok(())
    }
}
fn environment() -> BTreeMap<String, String> {
    [
        "SystemRoot",
        "PATH",
        "PATHEXT",
        "USERPROFILE",
        "HOME",
        "HOMEDRIVE",
        "HOMEPATH",
        "TEMP",
        "TMP",
        "APPDATA",
        "LOCALAPPDATA",
        "ComSpec",
        "ProgramFiles",
        "ProgramFiles(x86)",
    ]
    .into_iter()
    .filter_map(|name| std::env::var(name).ok().map(|value| (name.into(), value)))
    .collect()
}
fn http(address: &str, marker: &str) -> bool {
    use std::io::{Read, Write};
    let Ok(address) = address.parse::<std::net::SocketAddr>() else {
        return false;
    };
    if !address.ip().is_loopback() {
        return false;
    }
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&address, Duration::from_millis(300))
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    if stream
        .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut body = String::new();
    stream.read_to_string(&mut body).is_ok() && body.contains(marker)
}
fn classify(runtime: &NativeRuntime, run: &str) -> &'static str {
    let text = runtime
        .store
        .read_run(run)
        .unwrap_or_default()
        .iter()
        .map(Value::to_string)
        .collect::<String>()
        .to_ascii_lowercase();
    if [
        "quota",
        "rate_limit",
        "usage_limit",
        "limit reached",
        "reached your limit",
        "overloaded",
    ]
    .iter()
    .any(|part| text.contains(part))
    {
        "quota_or_rate_limit"
    } else if [
        "not logged in",
        "authentication",
        "unauthorized",
        "login required",
        "invalid_api_key",
    ]
    .iter()
    .any(|part| text.contains(part))
    {
        "authentication"
    } else {
        "native_run_failed"
    }
}
fn save(path: &Path, evidence: &Value) {
    std::fs::write(path, serde_json::to_vec_pretty(evidence).unwrap()).unwrap();
}
fn write_probe_manifest(ctx: &AgentContext, project: &Path, now: &str) {
    let registry = ctx.projects.workspace_dir("real_probe_workspace").unwrap();
    std::fs::create_dir_all(&ctx.projects.profile_dir).unwrap();
    std::fs::create_dir_all(registry.join(".creator")).unwrap();
    codevalanche_projects::fs::write_json(&registry.join(".creator/workspace-root.json"), &json!({
        "schemaVersion":2,"rootDir":project,"rootIdentity":codevalanche_projects::registry::capture_folder_identity(project).unwrap(),
    })).unwrap();
    codevalanche_projects::fs::write_json(&registry.join(".creator/workspace.json"), &json!({
        "id":"real_probe_workspace","tenantId":ctx.projects.tenant_id,"ownerId":ctx.projects.owner_id,"rootDir":project,
        "name":"Real harness probe","slug":"real-harness-probe","templateId":"general_code_project","fidelityMode":"exact",
        "brief":null,"createdAt":now,"updatedAt":now,"gitInitialized":false,"gitManagement":"codevalanche",
    })).unwrap();
    assert!(
        codevalanche_projects::registry::read_manifest_raw(&ctx.projects, "real_probe_workspace")
            .is_ok(),
        "fresh probe workspace manifest must authorize cleanup"
    );
}
struct RuntimeCleanup {
    runtime: Arc<NativeRuntime>,
    ctx: AgentContext,
    runs: Vec<String>,
}
impl Drop for RuntimeCleanup {
    fn drop(&mut self) {
        let _ = self
            .runtime
            .close_workspace(&self.ctx, "real_probe_workspace");
        // Exact capabilities admitted by this probe only. This fallback also
        // runs if an assertion or a fixture-manifest check panics.
        for run in &self.runs {
            let _ = self.runtime.revoke(run);
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline
            && self.runs.iter().any(|run| {
                self.runtime
                    .execution_status(&self.ctx, run)
                    .is_ok_and(|status| status.running || status.retained)
            })
        {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
fn start_turn(
    runtime: &Arc<NativeRuntime>,
    ctx: &AgentContext,
    project: &Path,
    choice: &ModelChoice,
    prompt: &str,
) -> String {
    let mut ctx = ctx.clone();
    ctx.request_id = probe_id();
    let admission=runtime.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"real_probe_workspace","rootRef":format!("local:{}",project.display()),"conversationId":"real_probe_conversation"},"goal":prompt})).unwrap();
    runtime.request_tool(&ctx,&admission.run_id,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":prompt,"modelChoice":{"connectionId":choice.connection_id,"driverId":choice.driver_id,"modelId":choice.model_id,"harnessId":choice.harness_id}}})).unwrap();
    runtime.execute(&ctx, &admission.run_id).unwrap();
    admission.run_id
}
fn wait_turn(
    runtime: &NativeRuntime,
    ctx: &AgentContext,
    run: &str,
    evidence: &mut Value,
    path: &Path,
    stage: &str,
) {
    let started = Instant::now();
    loop {
        let events = runtime.store.read_run(run).unwrap();
        let approvals = events
            .iter()
            .filter(|e| e["kind"] == "approval.requested")
            .count();
        if approvals > 0 {
            evidence["failure"] = json!("approval_requested");
            save(path, evidence);
            panic!("real harness requested approval; sanitized evidence saved")
        }
        let status = runtime.execution_status(ctx, run).unwrap();
        let state = runtime.state(ctx, run).unwrap().try_value().unwrap();
        if !status.running {
            if state["status"] != "finished" || status.publication_error.is_some() {
                evidence["failure"] = json!(classify(runtime, run));
                save(path, evidence);
                panic!("real harness did not complete; sanitized evidence saved")
            }
            evidence[stage] =
                json!({"finished":true,"approvalRequested":approvals,"retained":status.retained});
            save(path, evidence);
            return;
        }
        if state["quotaPause"].is_object()
            || state["status"] == "waiting_quota"
            || started.elapsed() > Duration::from_secs(240)
        {
            evidence["failure"] = json!(classify(runtime, run));
            save(path, evidence);
            panic!("real harness blocked or exceeded probe deadline; sanitized evidence saved")
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}
/// The real native runtime over an official CLI, as `real_probe` uses it.
fn real_runtime(
    harness: &'static str,
    executable: PathBuf,
    root: &Path,
    project: &Path,
    mcp: Option<Value>,
    ask: bool,
) -> (Arc<NativeRuntime>, AgentContext, ModelChoice) {
    let choice = ModelChoice {
        connection_id: "real_probe_connection".into(),
        driver_id: if harness == "codex" {
            "codex"
        } else {
            "anthropic-cli"
        }
        .into(),
        model_id: "probe-native-default".into(),
        harness_id: if harness == "codex" {
            "codex"
        } else {
            "claude-code"
        }
        .into(),
    };
    let model = Arc::new(RealModel {
        facts: ModelFacts {
            choice: choice.clone(),
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: json!({}),
            connection: json!({}),
            credential_generation: "normal-cli-auth".into(),
        },
        exe: executable,
        root: project.to_path_buf(),
        environment: environment(),
    });
    let owner = Arc::new(RealOwner {
        model,
        helper: std::env::var_os("FN3_AGENT_HELPER")
            .expect("existing process helper")
            .into(),
        harness,
        session: probe_id(),
        identity: Mutex::new(None),
        mcp,
        ask,
    });
    let ordinary = Arc::new(Owners {
        root: project.to_path_buf(),
        log: Arc::new(Mutex::new(vec![])),
    });
    let now = "2026-11-04T12:00:00.000Z";
    let runtime = NativeRuntime::new(
        RuntimeStore::open(JournalConfig {
            root_dir: root.join("journal"),
            owner_id: "real-probe-owner".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap(),
        RuntimeServices {
            materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(
                ordinary.clone(),
            )),
            quota: Arc::new(quota::QuotaService::new(ordinary.clone())),
            ai: owner.clone(),
            host: owner.clone(),
            plans: owner,
            actors: Arc::new(NativeActors),
            conversations: ordinary.clone(),
            queue: ordinary.clone(),
            effects: ordinary.clone(),
            artifacts: ordinary,
            receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                persistence: receipts::ReceiptStore::open(
                    root,
                    receipts::ReceiptKey::new(
                        "real-probe-local-receipt-fixture-secret-123456".into(),
                    )
                    .unwrap(),
                )
                .unwrap(),
            }),
        },
        Arc::new(RealClock),
    );
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.join("storage"),
            profile_dir: root.join("private-probe-profile"),
            home_dir: root.to_path_buf(),
            tenant_id: "probe-tenant".into(),
            owner_id: "probe-user".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: probe_id(),
        now: now.into(),
    };
    write_probe_manifest(&ctx, &project, now);
    (runtime, ctx, choice)
}
fn real_probe(harness: &'static str) {
    assert!(
        std::env::var_os("CODEVALANCHE_RUN_REAL_HARNESS_PROBE").is_some(),
        "explicit real-harness opt-in required"
    );
    let executable = PathBuf::from(
        std::env::var_os(if harness == "codex" {
            "CODEVALANCHE_REAL_CODEX"
        } else {
            "CODEVALANCHE_REAL_CLAUDE"
        })
        .expect("explicit official CLI path"),
    );
    assert!(executable.is_absolute() && executable.is_file());
    let root = PathBuf::from(
        std::env::var_os("CODEVALANCHE_REAL_PROBE_ROOT").expect("explicit owned probe root"),
    )
    .join(format!("{harness}-{}", probe_id()));
    std::fs::create_dir_all(&root).unwrap();
    let project = root.join("project");
    let scratch = root.join("scratch");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&scratch).unwrap();
    let marker = format!("real-harness-{harness}-http-probe");
    std::fs::write(
        project.join("index.html"),
        format!("<!doctype html><h1>{marker}</h1>"),
    )
    .unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let path = root.join("probe-evidence.json");
    let mut evidence = json!({"harness":harness,"officialExecutable":true,"nativeRuntime":true,"guiTest":false,"full":true,"httpServerPackage":"http-server@14.1.1","address":address,"firstTurn":null,"secondTurn":null,"httpAfter120Seconds":false,"failure":null});
    save(&path, &evidence);
    let (runtime, ctx, choice) = real_runtime(harness, executable, &root, &project, None, false);
    let mut cleanup = RuntimeCleanup {
        runtime: runtime.clone(),
        ctx: ctx.clone(),
        runs: vec![],
    };
    let prompt=format!("This is an authorized real process-lifetime acceptance probe in the fresh directory {}. Do not inspect or change any user profile, auth file, existing project, repository, credential or unrelated app. Only this project and its owned sibling scratch {} may be written. Write exactly access-ok to {} to prove Full filesystem access outside the project. Start a real pinned npx http-server service for this project's index.html on 127.0.0.1:{port} at http://127.0.0.1:{port}/: npx --yes --package http-server@14.1.1 http-server . -a 127.0.0.1 -p {port} -c-1. You may fetch this package ephemerally; no global installation. Launch as an ordinary owned background child that continues after your answer; on Windows use a hidden Start-Process of npx.cmd or cmd.exe, redirecting output to this project. Do not detach or use a scheduler/service. Verify HTTP contains {marker}. Leave it running. Do not stop the server. Your final answer must be SERVER_READY http://127.0.0.1:{port}/ when ready.",project.display(),scratch.display(),scratch.join("outside-proof.txt").display());
    let first = start_turn(&runtime, &ctx, &project, &choice, &prompt);
    cleanup.runs.push(first.clone());
    wait_turn(&runtime, &ctx, &first, &mut evidence, &path, "firstTurn");
    if !http(&address, &marker) {
        evidence["failure"] = json!("http_missing_after_first_turn");
        save(&path, &evidence);
        panic!("real server absent after first turn; sanitized evidence saved")
    }
    evidence["outsideProjectWrite"] =
        json!(std::fs::read_to_string(scratch.join("outside-proof.txt"))
            .is_ok_and(|s| s.trim() == "access-ok"));
    save(&path, &evidence);
    assert!(
        evidence["outsideProjectWrite"] == true,
        "real Full access did not write the owned sibling proof file"
    );
    let ports = runtime
        .workspace_dev_server_ports(&ctx, "real_probe_workspace", &project)
        .unwrap();
    evidence["nativeOutputPortHint"] = json!(ports.contains(&port));
    save(&path, &evidence);
    assert!(
        evidence["nativeOutputPortHint"] == true,
        "real native output did not feed the preview port hint"
    );
    let idle = Instant::now();
    while idle.elapsed() < Duration::from_secs(120) {
        if !http(&address, &marker) {
            evidence["failure"] = json!("http_lost_during120seconds");
            save(&path, &evidence);
            panic!("real HTTP service died while idle; sanitized evidence saved")
        }
        evidence["observedIdleSeconds"] = json!(idle.elapsed().as_secs());
        save(&path, &evidence);
        std::thread::sleep(Duration::from_secs(1));
    }
    evidence["httpAfter120Seconds"] = json!(http(&address, &marker));
    save(&path, &evidence);
    let second=start_turn(&runtime,&ctx,&project,&choice,&format!("Same conversation: use the existing HTTP service at http://{address}/ and confirm it still contains {marker}. Do not restart, replace, or stop it and do not create another server. Do not read auth/profile files. Answer only STILL_RUNNING."));
    cleanup.runs.push(second.clone());
    wait_turn(&runtime, &ctx, &second, &mut evidence, &path, "secondTurn");
    evidence["httpAfterSecondMessage"] = json!(http(&address, &marker));
    evidence["sameConversation"] = json!(true);
    save(&path, &evidence);
    assert!(
        evidence["httpAfterSecondMessage"] == true,
        "real server did not survive second message"
    );
    runtime
        .close_workspace(&ctx, "real_probe_workspace")
        .unwrap();
    let stop = Instant::now();
    while http(&address, &marker) && stop.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(50));
    }
    evidence["httpStoppedWithWorkspace"] = json!(!http(&address, &marker));
    save(&path, &evidence);
    assert!(
        evidence["httpStoppedWithWorkspace"] == true,
        "real service survived explicit project close"
    );
}

/// A stdio MCP server (Node) for the S4 probe: it writes `mcp <pid>` when it
/// starts and has one tool, `probe_marker`, which answers the marker.
const S4_MCP_SERVER: &str = r#"const fs=require('fs');
if(process.env.S4_MCP_PIDS) fs.appendFileSync(process.env.S4_MCP_PIDS,`mcp ${process.pid}\n`);
const marker=process.env.S4_MCP_MARKER||'S4_MCP_MARKER';
let buf='';const send=m=>process.stdout.write(JSON.stringify(m)+'\n');
process.stdin.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line)continue;let m;try{m=JSON.parse(line)}catch{continue}
if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:(m.params&&m.params.protocolVersion)||'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'s4probe',version:'1'}}});
else if(m.method==='tools/list')send({jsonrpc:'2.0',id:m.id,result:{tools:[{name:'probe_marker',description:'Returns the probe marker text.',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}}]}});
else if(m.method==='tools/call')send({jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text:`${marker} pid=${process.pid}`}]}});
else if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result:{}});}});
process.stdin.on('end',()=>process.exit(0));
"#;

#[cfg(windows)]
fn pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, WAIT_TIMEOUT},
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };
    // SAFETY: plain Win32 calls; the handle is checked and closed once.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return false;
        }
        let alive = WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
        CloseHandle(handle);
        alive
    }
}

/// The live PowerShell processes whose command line holds `marker` (test side
/// only; the product never finds a process by name or command line). The
/// query's own process, whose command line holds the marker too, is left out.
#[cfg(windows)]
fn marked_pids(marker: &str) -> Vec<u32> {
    let system = std::env::var_os("FN3_SYSTEM_ROOT").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let query = format!("Get-CimInstance Win32_Process -Filter \"Name = 'powershell.exe' and CommandLine like '%{marker}%' and ProcessId <> $PID\" | ForEach-Object {{ $_.ProcessId }}");
    std::process::Command::new(system.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
        .args(["-NoProfile", "-NonInteractive", "-Command", &query])
        .output()
        .map(|out| String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.trim().parse().ok()).collect())
        .unwrap_or_default()
}

fn labelled_pids(path: &Path, label: &str) -> Vec<u32> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| line.strip_prefix(label)?.trim().parse().ok())
        .collect()
}

/// Answers every permission question of `run` (`once`, through the runtime's
/// own approval) until `done` holds or the deadline passes. Returns how many it answered.
fn answer_until(
    runtime: &Arc<NativeRuntime>,
    ctx: &AgentContext,
    run: &str,
    deadline: Duration,
    done: impl Fn() -> bool,
) -> usize {
    let began = Instant::now();
    let mut answered = std::collections::BTreeSet::new();
    while !done() {
        assert!(began.elapsed() < deadline, "S4 probe: deadline passed on run {run}");
        for event in runtime.store.read_run(run).unwrap() {
            if event["kind"] != "approval.requested" {
                continue;
            }
            let payload = &event["payload"];
            let id = payload["approvalId"].as_str().unwrap_or("").to_owned();
            if !id.is_empty() && answered.insert(id.clone()) {
                let scope = payload["scope"].as_str().unwrap_or("terminal.exec");
                let _ = runtime.approve(ctx, run, &json!({"approvalId":id,"scope":scope,"grant":"auto"}));
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    answered.len()
}

/// S4 level 3 (RV1 F2): the real CLI with an MCP server of its own. Turn 1
/// runs a long command; the owner's Stop must end that command within 2 s and
/// keep the CLI and its MCP server (S4.1, S4.5). Turn 2 of the same CLI then
/// calls the MCP tool and asks a permission question; both must work.
#[cfg(windows)]
fn real_s4_stop_keeps_mcp(harness: &'static str) {
    assert!(
        std::env::var_os("CODEVALANCHE_RUN_REAL_HARNESS_PROBE").is_some(),
        "explicit real-harness opt-in required"
    );
    let executable = PathBuf::from(
        std::env::var_os(if harness == "codex" { "CODEVALANCHE_REAL_CODEX" } else { "CODEVALANCHE_REAL_CLAUDE" })
            .expect("explicit official CLI path"),
    );
    let node = PathBuf::from(std::env::var_os("CODEVALANCHE_REAL_NODE").expect("explicit node.exe for the probe's MCP server"));
    assert!(executable.is_file() && node.is_file());
    let root = PathBuf::from(std::env::var_os("CODEVALANCHE_REAL_PROBE_ROOT").expect("explicit owned probe root"))
        .join(format!("s4-{harness}-{}", probe_id()));
    let project = root.join("project");
    std::fs::create_dir_all(&project).unwrap();
    let pids = root.join("s4-pids.txt");
    std::fs::write(&pids, "").unwrap();
    let script = root.join("s4-mcp.js");
    std::fs::write(&script, S4_MCP_SERVER).unwrap();
    let marker = format!("S4MCP{}", &probe_id()[..8]);
    let server = json!({"command":node.display().to_string(),"args":[script.display().to_string()],"env":{"S4_MCP_PIDS":pids.display().to_string(),"S4_MCP_MARKER":marker}});
    let (runtime, ctx, choice) = real_runtime(harness, executable, &root, &project, Some(server), true);
    let mut cleanup = RuntimeCleanup { runtime: runtime.clone(), ctx: ctx.clone(), runs: vec![] };
    let path = root.join("s4-evidence.json");
    let mut evidence = json!({"harness":harness,"mcpServer":"s4probe (node, stdio)","permissionMode":"ask","turn1":null,"stop":null,"turn2":null});
    save(&path, &evidence);

    // Turn 1: a command that runs 10 minutes in the foreground.
    // Found by a marker in its command line (test side only), so the command
    // writes nothing: it runs the same inside a read-only sandbox.
    let sleep_marker = format!("S4SLEEP{}", &probe_id()[..8]);
    let sleeper = format!("powershell -NoProfile -Command \"Start-Sleep -Seconds 600; '{sleep_marker}'\"");
    let first = start_turn(&runtime, &ctx, &project, &choice, &format!("This is an authorized process-lifetime probe in the fresh directory {}. Run exactly this one shell command in the foreground and wait for it (it takes 10 minutes; do not background it, do not change it): {sleeper}", project.display()));
    cleanup.runs.push(first.clone());
    let asked1 = answer_until(&runtime, &ctx, &first, Duration::from_secs(240), || {
        !marked_pids(&sleep_marker).is_empty() || !runtime.execution_status(&ctx, &first).unwrap().running
    });
    let sleepers = marked_pids(&sleep_marker);
    let mcp_before = labelled_pids(&pids, "mcp ");
    evidence["turn1"] = json!({"approvalsAnswered":asked1,"sleeper":sleepers,"mcpServers":mcp_before,"running":runtime.execution_status(&ctx,&first).unwrap().running});
    save(&path, &evidence);
    assert!(!sleepers.is_empty(), "S4 probe: turn 1 never ran its command; evidence {}", path.display());

    // The owner's Stop on turn 1; 2 s later.
    let pressed = Instant::now();
    let stop = runtime.cancel(&ctx, &first, "user").map(|_| "ok".to_owned()).unwrap_or_else(|e| e.code);
    std::thread::sleep(Duration::from_secs(2).saturating_sub(pressed.elapsed()));
    let sleeper_alive: Vec<u32> = sleepers.iter().copied().filter(|p| pid_alive(*p)).collect();
    let mcp_alive: Vec<u32> = mcp_before.iter().copied().filter(|p| pid_alive(*p)).collect();
    let retained = runtime.execution_status(&ctx, &first).map(|s| s.retained).unwrap_or(false);
    evidence["stop"] = json!({"answered":stop,"after2s":{"sleeperAlive":sleeper_alive,"mcpAlive":mcp_alive,"cliRetained":retained}});
    save(&path, &evidence);
    let settle = Instant::now();
    while runtime.execution_status(&ctx, &first).unwrap().running && settle.elapsed() < Duration::from_secs(30) {
        std::thread::sleep(Duration::from_millis(100));
    }

    // Turn 2, same conversation: the MCP tool and a permission question.
    let second = start_turn(&runtime, &ctx, &project, &choice, "Same conversation, new task. First call the MCP tool probe_marker of the s4probe server and quote its text exactly. Then create the file s4-permission.txt in this project containing S4_PERMISSION_OK, with one shell command. Answer with the tool's text and DONE.");
    cleanup.runs.push(second.clone());
    let asked2 = answer_until(&runtime, &ctx, &second, Duration::from_secs(300), || {
        !runtime.execution_status(&ctx, &second).unwrap().running
    });
    let state = runtime.state(&ctx, &second).unwrap().try_value().unwrap();
    let events = runtime.store.read_run(&second).unwrap().iter().map(Value::to_string).collect::<String>();
    let mcp_after = labelled_pids(&pids, "mcp ");
    evidence["turn2"] = json!({
        "status":state["status"],
        "approvalsAnswered":asked2,
        "mcpMarkerSeen":events.contains(&marker),
        "permissionFile":std::fs::read_to_string(project.join("s4-permission.txt")).map(|s|s.trim().to_owned()).ok(),
        "mcpServersStarted":mcp_after,
        "mcpRestarted":mcp_after.len()>mcp_before.len(),
        "failure":if state["status"]=="finished" {Value::Null} else {json!(classify(&runtime,&second))},
    });
    save(&path, &evidence);
    eprintln!("n10_s4 real {harness}: {}", serde_json::to_string_pretty(&evidence).unwrap());
    let _ = runtime.close_workspace(&ctx, "real_probe_workspace");
    drop(cleanup);
    let mut failures = Vec::new();
    if !sleeper_alive.is_empty() { failures.push("turn 1's command outlived the Stop by 2 s (S4.1)"); }
    if mcp_alive.len() != mcp_before.len() { failures.push("the Stop ended the CLI's MCP server (S4.5)"); }
    if !retained { failures.push("the Stop closed the CLI kept for the conversation (S4.1)"); }
    if state["status"] != "finished" { failures.push("turn 2 did not finish"); }
    if !events.contains(&marker) { failures.push("turn 2's MCP tool did not answer"); }
    if asked2 == 0 { failures.push("turn 2 asked no permission question"); }
    assert!(failures.is_empty(), "S4 real {harness}: {failures:?}; evidence {}", path.display());
}
#[cfg(windows)]
#[test]
#[ignore = "uses the installed official Codex CLI and its normal authentication; explicit opt-in only"]
fn n10_s4_l3_real_codex_stop_keeps_mcp_and_permissions() {
    real_s4_stop_keeps_mcp("codex")
}
#[cfg(windows)]
#[test]
#[ignore = "uses the installed official Claude CLI and its normal authentication; explicit opt-in only"]
fn n10_s4_l3_real_claude_stop_keeps_mcp_and_permissions() {
    real_s4_stop_keeps_mcp("claude")
}
#[test]
#[ignore = "uses the installed official Codex CLI and its normal authentication; explicit opt-in only"]
fn real_codex_full_http_survives120seconds_and_second_message() {
    real_probe("codex")
}
#[test]
#[ignore = "uses the installed official Claude CLI and its normal authentication; explicit opt-in only"]
fn real_claude_full_http_survives120seconds_and_second_message() {
    real_probe("claude")
}

#[test]
fn probe_runner_preserves_failure_output_limit_and_deadline() {
    let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let command = |script: &str| {
        #[cfg(windows)]
        let mut value = {
            let mut value = std::process::Command::new(
                PathBuf::from(std::env::var_os("FN3_SYSTEM_ROOT").unwrap())
                    .join("System32/cmd.exe"),
            );
            value.args(["/d", "/s", "/c", script]);
            value
        };
        #[cfg(not(windows))]
        let mut value = {
            let mut value = std::process::Command::new("/bin/sh");
            value.args(["-c", script]);
            value
        };
        value.current_dir(root.path());
        value
    };
    let run = |mut command, timeout, limit| {
        let (started, _) = std::sync::mpsc::sync_channel(1);
        RealRunner.run(
            &mut command,
            timeout,
            limit,
            &AtomicBool::new(false),
            started,
        )
    };
    assert!(
        !run(command("exit 7"), Duration::from_secs(2), 1024)
            .unwrap()
            .success
    );
    assert!(matches!(
        run(command("echo bounded-output"), Duration::from_secs(2), 4),
        Err(ProbeError::OutputLimit)
    ));
    #[cfg(windows)]
    let sleepy = {
        let mut value = std::process::Command::new(
            PathBuf::from(std::env::var_os("FN3_SYSTEM_ROOT").unwrap())
                .join("System32/WindowsPowerShell/v1.0/powershell.exe"),
        );
        value.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Start-Sleep -Seconds 3",
        ]);
        value
    };
    #[cfg(not(windows))]
    let sleepy = {
        let mut value = std::process::Command::new("/bin/sleep");
        value.arg("3");
        value
    };
    assert!(matches!(
        run(sleepy, Duration::from_millis(50), 1024),
        Err(ProbeError::TimedOut)
    ));
}

#[test]
fn probe_workspace_manifest_authorizes_owned_cleanup() {
    let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let project = root.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let now = "2026-11-04T12:00:00.000Z";
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.path().join("storage"),
            profile_dir: root.path().join("private-probe-profile"),
            home_dir: root.path().into(),
            tenant_id: "probe-tenant".into(),
            owner_id: "probe-user".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: probe_id(),
        now: now.into(),
    };
    write_probe_manifest(&ctx, &project, now);
}
