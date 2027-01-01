use super::*;

/// Everything a launch needs BEFORE a process exists: the shared lock on the
/// model bytes, the resolved host executable and the composed command line.
///
/// The command is fixed: the engine host is given the model file, the window
/// and the pinned chat template, and starts llama-server from those. Nothing
/// is measured or planned here. Split out of the spawn so the supervisor can be
/// driven by a test that brings its OWN child process: the lifecycle under test
/// is the same code production runs, only the launch shape differs.
#[cfg(test)]
pub(super) fn prepare_launch(
    entry: &CatalogEntry,
    model_store_root: &std::path::Path,
    engine_root: &std::path::Path,
    host_port: u16,
) -> Result<PreparedStart, RuntimeRefusal> {
    let inputs = capture_planning_inputs(entry);
    prepare_launch_with_inputs(entry, model_store_root, engine_root, host_port, true, &inputs, &std::sync::atomic::AtomicBool::new(false))
}

pub(super) fn prepare_launch_with_inputs(
    entry: &CatalogEntry,
    model_store_root: &std::path::Path,
    engine_root: &std::path::Path,
    host_port: u16,
    materialize: bool,
    inputs: &CapturedPlanningInputs,
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<PreparedStart, RuntimeRefusal> {
    inputs.validate()?;
    let artifact = crate::runtime_artifact_path(model_store_root, entry);
    let artifact_lease = crate::registry::lock_model_artifact(model_store_root, &artifact, true)
        .map_err(|error| RuntimeRefusal {
            http_status: error.http_status,
            code: error.code,
            message: error.message,
        })?;
    if !artifact.is_file() && read_env("CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE").is_none() {
        return Err(RuntimeRefusal {
            http_status: 404,
            code: "codevalanche_managed_model_not_installed",
            message: format!("{} is not installed on this PC.", entry.label),
        });
    }

    let host_exe = read_env("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE").ok_or_else(|| RuntimeRefusal {
            http_status: 503,
            code: "codevalanche_rust_engine_host_unavailable",
            message: "The Rust EngineHost executable is not configured (CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE). \
                      Nothing is guessed and no other host is silently started instead."
                .to_string(),
        })?;

    let mut command = Command::new(&host_exe);
    super::configured_environment::apply(&mut command);
    command.arg("--port").arg(host_port.to_string());

    // Where the host writes a dead backing engine's last words. It comes from
    // `engine_root` (`<profile>/codevalanche-engine`), never from the caller's
    // environment: a log path taken from an inherited variable is a file the
    // product did not choose. Best effort by design.
    let backing_log_directory = engine_root.join("logs");
    if materialize && std::fs::create_dir_all(&backing_log_directory).is_ok() {
        command.env(
            BACKING_LOG_PATH_ENV,
            backing_log_directory.join(BACKING_LOG_FILE_NAME),
        );
    }

    let mut applied_context = None;
    if let Some(backing) = read_env("CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE") {
        // GENERIC test seam (the fake-engine idiom): the host supervises this
        // executable instead of llama-server.
        command
            .arg("--dialect")
            .arg("codevalanche-native")
            .arg("--engine-name")
            .arg(
                read_env("CODEVALANCHE_ENGINE_CONTROL_BACKING_NAME")
                    .unwrap_or_else(|| "fake-engine".to_string()),
            )
            .arg("--engine-version")
            .arg(
                read_env("CODEVALANCHE_ENGINE_CONTROL_BACKING_VERSION")
                    .unwrap_or_else(|| "0.0.0".to_string()),
            )
            .arg("--model")
            .arg(&entry.tag)
            .arg("--spawn-engine-exe")
            .arg(backing)
            .arg("--spawn-engine-arg")
            .arg("--port")
            .arg("--spawn-engine-arg")
            .arg("{port}")
            .arg("--spawn-engine-arg")
            .arg("--model")
            .arg("--spawn-engine-arg")
            .arg(&entry.tag);
        // Extra backing-engine arguments, whitespace separated, read only on
        // this branch so production llama launches cannot see them.
        if let Some(extra) = read_env("CODEVALANCHE_ENGINE_CONTROL_BACKING_ARGS") {
            for argument in extra.split_whitespace() {
                command.arg("--spawn-engine-arg").arg(argument);
            }
        }
    } else {
        let llama_exe = read_env(LLAMA_SERVER_EXECUTABLE_ENV).ok_or_else(|| RuntimeRefusal {
            http_status: 503,
            code: "codevalanche_llama_server_executable_missing",
            message: format!(
                "The managed llama-server executable is not configured ({LLAMA_SERVER_EXECUTABLE_ENV}); the start is refused \
                 rather than guessed."
            ),
        })?;
        if !artifact.exists() {
            return Err(RuntimeRefusal {
                http_status: 404,
                code: "codevalanche_managed_model_not_installed",
                message: format!("{} is not installed on this PC.", entry.label),
            });
        }
        // 6 Dec 2026 (1.1.80.1): enforce the user's saved loadGuardrails mode
        // against the model's total weight size (all shards) and observed PC memory.
        let (guardrail_mode, custom_max_bytes) = inputs.snapshot()?.guardrail().clone();
        let model_total_bytes = model_total_disk_bytes(model_store_root, entry, &artifact);
        let mut hw = crate::hardware::probe_system();
        let check_budget = |profile: &crate::hardware::HardwareProfile| {
            crate::hardware::enforce_load_guardrail(
                &guardrail_mode, custom_max_bytes, model_total_bytes, profile,
            )
            .map_err(|message| RuntimeRefusal {
                http_status: 409,
                code: "codevalanche_local_model_guardrail_refused",
                message,
            })
        };
        // Keep early refusals, including strict limits if the runtime probe
        // subsequently fails and a RAM-only budget would be more permissive.
        check_budget(&hw)?;
        // The chat template the catalog binds to these EXACT bytes, settled
        // before a host is started: a missing or corrupt template refuses here.
        let chat_template =
            crate::chat_template_launch::chat_template_for_launch(model_store_root, entry)?;
        // The runtime pack the executable belongs to, held open for as long as
        // the engine tree lives so its files cannot be swapped underneath it.
        let activation = read_env("CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH")
            .ok_or_else(|| RuntimeRefusal {
                http_status: 422,
                code: "runtime_identity_missing",
                message: "A verified runtime activation is required to start the local engine.".into(),
            })?;
        let launch_runtime = codevalanche_engine_control::runtime_pack_lease::LeasedRuntimePack::open(
            std::path::Path::new(&activation),
            std::path::Path::new(&llama_exe),
        )
        .map_err(|message| RuntimeRefusal {
            http_status: 422,
            code: "runtime_pack_admission_refused",
            message,
        })?;
        let crate::hardware::DeviceBinding { device: vulkan, unique: unique_adapter, recheck_budget, notes } =
            crate::hardware::bind_runtime_device(std::path::Path::new(&llama_exe), &mut hw, cancelled);
        if cancelled.load(std::sync::atomic::Ordering::Acquire) {
            return Err(super::lifecycle::start_cancelled_refusal());
        }
        if materialize {
            note_in_backing_log(&backing_log_directory, &notes);
        }
        if recheck_budget {
            check_budget(&hw)?;
        }
        let header = model_gguf_header(&artifact, &entry.sha256);
        let request = inputs.tuning_request(&guardrail_mode)?;
        let identified_gpu = hw.primary_gpu().filter(|gpu| unique_adapter && !gpu.integrated);
        #[cfg(windows)]
        let adapter = identified_gpu
            .and_then(|gpu| crate::hardware::windows_gpu::Adapter::find(&gpu.name));
        #[cfg(windows)]
        let request = TuningRequest {
            dedicated_in_use: adapter.filter(|_| guardrail_mode != "off"
                && matches!(header.as_ref().and_then(|h| h.architecture.as_deref()), Some("qwen4exp" | "qwen4exp_ple")))
                .and_then(|gpu| gpu.dedicated()),
            ..request
        };
        let identity = |gpu: &crate::hardware::GpuAdapter, cache: &str| {
            tuning_identity(gpu, &launch_runtime.identity().descriptor_sha256, cache, &guardrail_mode)
        };
        let tuning = plan_for_model(
            header.as_ref(), model_total_bytes, &hw, vulkan.as_ref(),
            request,
            |(context, cache)| identified_gpu.map_or(0, |gpu| {
                read_learned_extra_cpu_moe(engine_root, &identity(gpu, cache), &entry.sha256, context)
            }),
        );
        let context = tuning.context;
        let equivalent_speed_key = if speed_is_live_only(header.as_ref(), model_total_bytes, &hw, request, &tuning) {
            let snapshot = inputs.snapshot()?;
            snapshot.alternate_speed_input_key().map(|key| {
                load_key(entry, inputs.context_tokens, inputs.default_context_tokens, Some(&key), Some(snapshot.guardrail()))
            })
        } else { None };
        applied_context = Some(AppliedModelContext {
            observation: Some(LoadObservation {
                equivalent_speed_key,
                gpu_profile: hw.gpu_profile_label(),
                auto_tuned: tuning.auto_tuned,
                #[cfg(windows)]
                adapter,
                #[cfg(windows)]
                learning: identified_gpu.filter(|_| tuning.can_learn).map(|g| (
                    engine_root.to_owned(), identity(g, &tuning.cache_type_k), entry.sha256.clone(), g.vram_bytes,
                )),
            }),
            context_window_tokens: context,
            kv_cache_type: tuning.cache_type_k.clone(),
        });
        command
            .arg("--dialect")
            .arg("openai-compatible")
            .arg("--engine-name")
            .arg("llama-server")
            .arg("--engine-version")
            .arg(&launch_runtime.identity().engine_version)
            .arg("--model")
            .arg(&entry.tag)
            .arg("--llama-server-exe")
            .arg(&llama_exe)
            .arg("--llama-server-model")
            .arg(&artifact)
            .arg("--llama-server-alias")
            .arg(&entry.tag)
            .arg("--llama-server-context")
            .arg(context.to_string())
            .arg("--llama-server-cache-type-k")
            .arg(&tuning.cache_type_k)
            .arg("--llama-server-cache-type-v")
            .arg(&tuning.cache_type_v)
            .arg("--llama-server-cache-reuse")
            .arg(tuning.cache_reuse.to_string())
            .arg("--llama-server-reasoning-budget")
            .arg(tuning.reasoning_budget.to_string())
            .arg("--llama-server-threads")
            .arg(tuning.threads.to_string())
            .arg("--model-sha256")
            .arg(&entry.sha256)
            .arg("--runtime-version")
            .arg(&launch_runtime.identity().engine_version)
            .arg("--runtime-descriptor-sha256")
            .arg(&launch_runtime.identity().descriptor_sha256);
        if let Some(device) = &tuning.device {
            command.arg("--llama-server-device").arg(device);
        }
        if let Some(fa) = &tuning.flash_attn {
            command.arg("--llama-server-flash-attn").arg(fa);
        }
        if let Some(target) = tuning.fit_target_mib {
            command.arg("--llama-server-fit-target").arg(target.to_string());
        }
        if let Some(mode) = &tuning.load_mode {
            command.arg("--llama-server-load-mode").arg(mode);
        }
        if tuning.no_reasoning_preserve {
            command.arg("--llama-server-no-reasoning-preserve");
        }
        for spec in &tuning.override_tensors {
            command.arg("--llama-server-override-tensor").arg(spec);
        }
        if let Some(cpu_moe) = tuning.n_cpu_moe {
            command.arg("--llama-server-n-cpu-moe").arg(cpu_moe.to_string());
        }
        if tuning.no_host {
            command.arg("--llama-server-no-host");
        }
        if let Some(cp) = tuning.ctx_checkpoints {
            command.arg("--llama-server-ctx-checkpoints").arg(cp.to_string());
        }
        if let Some(ub) = tuning.ubatch_size {
            command.arg("--llama-server-ubatch-size").arg(ub.to_string());
        }
        if let Some(cram) = tuning.cache_ram_mib {
            command.arg("--llama-server-cache-ram").arg(cram.to_string());
        }
        if let Some(spec) = &tuning.spec_type {
            command.arg("--llama-server-spec-type").arg(spec);
        }
        let slot_cache_dir = engine_root.join("slot-cache");
        if materialize && std::fs::create_dir_all(&slot_cache_dir).is_ok() {
            command
                .arg("--llama-server-slot-save-path")
                .arg(&slot_cache_dir);
        }
        // The host re-verifies the pin on every spawn, including every respawn.
        if let Some(template) = &chat_template {
            command
                .arg("--llama-server-chat-template")
                .arg(&template.path)
                .arg("--llama-server-chat-template-sha256")
                .arg(&template.sha256);
        }
        // The vision adapter downloaded with the weights: without `--mmproj`
        // llama-server refuses every image the chat sends.
        if let Some(adapter) = entry.vision_adapter() {
            let path = artifact.with_file_name(&adapter.file);
            if path.is_file() {
                command.arg("--llama-server-mmproj").arg(&path);
            }
        }
        // The lease lives as long as the artifact lease: both are released
        // together when the engine tree is reaped.
        return Ok(PreparedStart {
            command,
            artifact_lease: Some(artifact_lease),
            runtime_lease: Some(launch_runtime),
            applied_context,
            consumed_planning_inputs: Some(inputs.key.clone()),
        });
    }

    Ok(PreparedStart {
        command,
        artifact_lease: Some(artifact_lease),
        runtime_lease: None,
        applied_context,
        consumed_planning_inputs: Some(inputs.key.clone()),
    })
}

/// Total on-disk weight size across all shards of `entry` (falling back to
/// `entry.size_bytes` + `extra_parts` or the artifact file length).
pub(super) fn model_total_disk_bytes(
    model_store_root: &std::path::Path,
    entry: &CatalogEntry,
    artifact: &std::path::Path,
) -> u64 {
    let receipt_path = model_store_root.join(&entry.id).join("model.json");
    if let Ok(text) = std::fs::read_to_string(&receipt_path) {
        if let Ok(doc) = serde_json::from_str::<Value>(&text) {
            if let Some(total) = doc.get("totalSizeBytes").and_then(Value::as_u64).filter(|n| *n > 0) {
                return total;
            }
        }
    }
    let extra: u64 = entry.extra_parts.iter().map(|p| p.size_bytes).sum();
    if entry.size_bytes > 0 || extra > 0 {
        entry.size_bytes.saturating_add(extra)
    } else {
        std::fs::metadata(artifact).map(|m| m.len()).unwrap_or(0)
    }
}

/// The environment variable naming the llama-server executable the parent
/// resolved from the active runtime pack.
pub(crate) const LLAMA_SERVER_EXECUTABLE_ENV: &str = "CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE";

/// Capture once for a listing. Never reuse a previous store's answer, stale
/// settings, or a cached failure after a model was installed.
pub(crate) struct ModelPreview {
    document: Value,
    guardrail: String,
    custom_max_bytes: Option<u64>,
    hw: crate::hardware::HardwareProfile,
}

impl ModelPreview {
    pub(crate) fn capture() -> Option<Self> {
        Self::capture_with_hardware(crate::hardware::probe_system)
    }

    pub(crate) fn capture_with_hardware(
        probe: impl FnOnce() -> crate::hardware::HardwareProfile,
    ) -> Option<Self> {
        if read_env("CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE").is_some() {
            return None;
        }
        let document = crate::runtime_settings::read_document().ok()?;
        let (guardrail, custom_max_bytes) =
            crate::runtime_settings::load_guardrail_policy(&document).ok()?;
        Some(Self { document, guardrail, custom_max_bytes, hw: probe() })
    }

    pub(crate) fn window(&self, entry: &CatalogEntry, store: &std::path::Path) -> Option<(u64, String)> {
        let artifact = crate::runtime_artifact_path(store, entry);
        self.window_at(entry, store, &artifact)
    }

    pub(crate) fn window_at(
        &self,
        entry: &CatalogEntry,
        store: &std::path::Path,
        artifact: &std::path::Path,
    ) -> Option<(u64, String)> {
        if !artifact.is_file() {
            return None;
        }
        let inputs = planning_inputs_from_snapshot(entry,
            crate::runtime_settings::RuntimeSettingsSnapshot::from_document(entry, &self.document));
        inputs.validate().ok()?;
        let bytes = model_total_disk_bytes(store, entry, artifact);
        crate::hardware::enforce_load_guardrail(
            &self.guardrail, self.custom_max_bytes, bytes, &self.hw,
        ).ok()?;
        let plan = plan_for_model(
            model_gguf_header(artifact, &entry.sha256).as_ref(), bytes, &self.hw, None,
            inputs.tuning_request(&self.guardrail).ok()?, |_| 0,
        );
        Some((plan.context, plan.cache_type_k))
    }
}

/// The inputs a window depends on: the artifact and the context the user asked
/// for.
pub(crate) fn planning_key(entry: &CatalogEntry) -> String {
    capture_planning_inputs(entry).key
}

/// One normalized per-artifact read supplies both the context and its key.
/// This is operation-local data, not a second settings reader or registry.
pub(super) struct CapturedPlanningInputs {
    pub(super) key: String,
    pub(super) context_tokens: Option<u64>,
    pub(super) default_context_tokens: Option<u64>,
    pub(super) error: Option<String>,
    pub(super) snapshot: Option<crate::runtime_settings::RuntimeSettingsSnapshot>,
}
impl CapturedPlanningInputs {
    fn snapshot(&self) -> Result<&crate::runtime_settings::RuntimeSettingsSnapshot, RuntimeRefusal> {
        self.snapshot.as_ref().ok_or_else(|| RuntimeRefusal {
            http_status: 409,
            code: "codevalanche_local_model_guardrail_refused",
            message: "Model settings capture is unavailable.".into(),
        })
    }

    fn tuning_request<'a>(&self, guardrail_mode: &'a str) -> Result<TuningRequest<'a>, RuntimeRefusal> {
        let snapshot = self.snapshot()?;
        Ok(TuningRequest {
            model_requested: self.context_tokens,
            global_default: self.default_context_tokens,
            kv_pref: snapshot.kv_cache_preference(),
            speed_profile: snapshot.speed_profile(),
            dedicated_in_use: None,
            guardrail_mode,
        })
    }

    pub(super) fn validate(&self) -> Result<(), RuntimeRefusal> {
        match &self.error {
            Some(message) => Err(RuntimeRefusal {
                http_status: 409,
                code: "codevalanche_local_model_guardrail_refused",
                message: message.clone(),
            }),
            None => {
                let snapshot = self.snapshot()?;
                let reason = if snapshot.keep_in_memory() == Some(true) {
                    Some("Keep in memory has no qualified consumer yet.")
                } else if snapshot.parallel_requests().is_some_and(|slots| slots > 1) {
                    Some("This runtime supports one verified sequence per model.")
                } else if snapshot.sampling().is_some() {
                    Some("Custom model sampling has no qualified consumer yet.")
                } else {
                    None
                };
                match reason {
                    Some(message) => Err(RuntimeRefusal {
                        http_status: 409,
                        code: "codevalanche_local_model_guardrail_refused",
                        message: message.into(),
                    }),
                    None => Ok(()),
                }
            }
        }
    }
}
pub(super) fn capture_planning_inputs(entry: &CatalogEntry) -> CapturedPlanningInputs {
    planning_inputs_from_snapshot(
        entry,
        crate::runtime_settings::capture_runtime_settings(entry),
    )
}
fn load_key(entry: &CatalogEntry, context_tokens: Option<u64>, default_context_tokens: Option<u64>,
    settings_key: Option<&str>, guardrail: Option<&(String, Option<u64>)>) -> String {
    json!({"modelId":entry.model_id,"tag":entry.tag,"artifactSha256":entry.sha256,
        "contextTokens":context_tokens, "defaultContextTokens":default_context_tokens,
        "guardrail":guardrail, "capturedSettingsKey":settings_key}).to_string()
}

pub(super) fn planning_inputs_from_snapshot(
    entry: &CatalogEntry,
    captured: Result<crate::runtime_settings::RuntimeSettingsSnapshot, RuntimeRefusal>,
) -> CapturedPlanningInputs {
    let (snapshot, context_tokens, default_context_tokens, error) = match captured.and_then(|snapshot| {
        snapshot.ensure_binding(entry)?;
        Ok(snapshot)
    }) {
        Ok(snapshot) => {
            let context = snapshot.context_tokens();
            let default_context = snapshot.default_context_tokens();
            (Some(snapshot), context, default_context, None)
        }
        Err(refusal) => (None, None, None, Some(refusal.message)),
    };
    #[cfg(test)]
    let context_tokens = context_fixture_override().or(context_tokens);
    let key = load_key(entry, context_tokens, default_context_tokens,
        snapshot.as_ref().map(|s|s.input_key()), snapshot.as_ref().map(|s|s.guardrail()));
    CapturedPlanningInputs {
        key,
        context_tokens,
        default_context_tokens,
        error,
        snapshot,
    }
}

/// An explicit environment override exists only in tests.
#[cfg(test)]
pub(super) fn context_fixture_override() -> Option<u64> {
    read_env("CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS")
        .and_then(|raw| raw.parse::<u64>().ok())
        .filter(|tokens| (1024..=1_048_576).contains(tokens))
}

/// Lines about this launch, next to what the engine host writes about it. Best
/// effort: a log that cannot be written stops nothing.
fn note_in_backing_log(directory: &std::path::Path, notes: &[String]) {
    use std::io::Write as _;
    if notes.is_empty() {
        return;
    }
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |t| t.as_millis());
    let lines: String = notes.iter().map(|note| format!("[{at}] engine-control: {note}\n")).collect();
    let written = codevalanche_fs_atomic::atomic::open_append(&directory.join(BACKING_LOG_FILE_NAME))
        .and_then(|mut file| file.write_all(lines.as_bytes()));
    if let Err(error) = written {
        eprintln!("[codevalanche-engine-control] the engine log was not written: {error}");
    }
}

/// The variable the engine host reads its backing-engine log path from, and the
/// file it writes. Spelled here and in `codevalanche-engine-host`'s
/// `BACKING_LOG_PATH_ENV`; the test below keeps the two spellings from drifting.
pub(crate) const BACKING_LOG_PATH_ENV: &str = "CODEVALANCHE_ENGINE_HOST_BACKING_LOG_PATH";
pub(crate) const BACKING_LOG_FILE_NAME: &str = "backing-engine.log";
