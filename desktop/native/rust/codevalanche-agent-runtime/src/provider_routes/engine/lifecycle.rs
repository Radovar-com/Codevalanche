//! The run's Start: `executeCodevalancheDesktopLocalAiRuntimeLifecycleAction`
//! with `start_model`, as `waitForCodevalancheLocalEngineModelReady` calls it.
//! The checks run here, before the control plane is asked to load anything:
//! compatibility and the inference-runtime prerequisite.
//! Then the start itself, with dead-engine recovery and the one inference
//! runtime refresh, through the engine-control starter.
use super::{control::Recovery, RuntimeState, StartOutcome, StatusRead};
use crate::provider_routes::env::Env;
use codevalanche_ai_connections::local_ai::LifecycleModel;
use std::path::Path;

/// `CODEVALANCHE_DESKTOP_LOCAL_AI_INFERENCE_RUNTIME_MISSING_ERROR`.
pub const INFERENCE_RUNTIME_MISSING: &str = "codevalanche_llama_server_executable_missing";
/// `CODEVALANCHE_LOCAL_ENGINE_START_PENDING_CODE`: our clock ran out on a
/// Start while the engine was still loading the model.
pub const START_PENDING: &str = "codevalanche_local_engine_start_pending";
/// `CODEVALANCHE_DESKTOP_LOCAL_AI_LLAMA_RUNTIME_PACK_ID`.
pub const LLAMA_RUNTIME_PACK: &str = codevalanche_ai_connections::qualification::packs::windows_packs::LLAMA;

/// `isCodevalancheDesktopLocalAiInferenceRuntimeMissingError`.
pub fn is_inference_runtime_missing(code: Option<&str>) -> bool {
    code.is_some_and(|code| !code.is_empty() && code.contains(INFERENCE_RUNTIME_MISSING))
}

/// What the control plane answered to one runtime action
/// (`CodevalancheDesktopLocalAiRuntimeActionOutcome`).
#[derive(Debug, Clone)]
pub struct ActionOutcome {
    pub ok: bool,
    pub status: u16,
    pub code: Option<String>,
    pub message: Option<String>,
    pub runtime: RuntimeState,
}

/// `CodevalancheDesktopLocalAiInferenceRuntimeState`, as far as the Start reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct InferenceRuntime {
    pub status: &'static str,
    pub installable: bool,
    pub reason: Option<String>,
}

/// `process.platform`-`process.arch` for this build.
pub fn node_target() -> (&'static str, &'static str) {
    let platform = match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    };
    (platform, arch)
}

/// `resolveCodevalancheDesktopLocalAiInferenceRuntimeState`: the declared
/// executable, else the pinned distribution for this target (the active
/// runtime pack on win32-x64, the packaged closure on darwin-arm64), else
/// "unsupported". Read from disk state alone: no HTTP, no process.
pub fn inference_runtime_state(
    env: &Env,
    target: (&str, &str),
    active_pack: &dyn Fn(&Path) -> bool,
    resources_path: Option<&Path>,
) -> InferenceRuntime {
    let declared = env.get(super::control::child_env::LLAMA_SERVER_EXECUTABLE_ENV).map(|v| super::control::js_trim(v)).unwrap_or_default();
    if !declared.is_empty() {
        return InferenceRuntime { status: "ready", installable: false, reason: None };
    }
    match target {
        ("win32", "x64" | "arm64") => {
            let state_root = env.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(|v| super::control::js_trim(v)).filter(|v| !v.is_empty());
            match state_root {
                Some(root) if active_pack(Path::new(root)) => InferenceRuntime { status: "ready", installable: false, reason: None },
                Some(_) => InferenceRuntime { status: "missing", installable: true, reason: Some("no verified active runtime pack".into()) },
                None => InferenceRuntime { status: "missing", installable: true, reason: Some("this process has no runtime-pack state root".into()) },
            }
        }
        ("darwin", "arm64") => InferenceRuntime {
            status: "missing",
            installable: false,
            // The packaged closure verifier is not ported: a packaged binary is
            // never accepted unverified (L5c divergence, see CITESTE).
            reason: Some(if resources_path.is_some() {
                "the packaged llama-server closure cannot be verified by this build".into()
            } else {
                "this process has no Electron resources path".into()
            }),
        },
        (platform, arch) => InferenceRuntime {
            status: "unsupported",
            installable: false,
            reason: Some(format!("no pinned llama.cpp distribution for target {platform}-{arch}")),
        },
    }
}

/// The Start's dependencies (`CodevalancheDesktopLocalAiRuntimeLifecycleDependencies`).
pub trait LifecycleDeps {
    /// `resolveCodevalancheLocalRuntimeModel(modelId)`.
    fn model(&self, model_id: &str) -> Option<LifecycleModel>;
    /// `readCodevalancheDesktopLocalAiRuntimeState`.
    fn read(&self) -> RuntimeState;
    /// `sendCodevalancheDesktopLocalAiRuntimeAction({action: "start", ...})`.
    fn send_start(&self, tag: &str, replan: bool) -> ActionOutcome;
    /// `resolveCodevalancheDesktopLocalAiInferenceRuntimeState`.
    fn inference_runtime(&self) -> InferenceRuntime;
    /// `recoverCodevalancheManagedLocalEngineAfterCrash`.
    fn recover(&self) -> Recovery;
    /// `restartCodevalancheManagedLocalEngineForInferenceRuntime`.
    fn restart_for_inference_runtime(&self) -> Result<(), String>;
    /// 1.1.79.1: installs the pinned inference runtime when the PC still has an
    /// older revision active (an app update moved past it); true when it did.
    /// A PC that never installed the runtime is left to the Install button.
    fn upgrade_stale_inference_runtime(&self) -> bool {
        false
    }
}

/// `CodevalancheDesktopLocalAiRuntimeLifecycleResult`, as the wait reads it.
#[derive(Debug, Clone)]
pub struct LifecycleResult {
    pub ok: bool,
    pub status: u16,
    pub message: String,
    pub error: Option<String>,
    pub runtime: RuntimeState,
}
impl LifecycleResult {
    fn refused(status: u16, error: &str, message: String, runtime: RuntimeState) -> Self {
        Self { ok: false, status, message, error: Some(error.to_owned()), runtime }
    }
    /// `buildResult`: a failure always carries an error, its code or else its message.
    fn built(status: u16, message: String, error: Option<String>, runtime: RuntimeState) -> Self {
        let ok = (200..300).contains(&status);
        let error = if ok { None } else { Some(error.unwrap_or_else(|| message.clone())) };
        Self { ok, status, message, error, runtime }
    }
    fn from_start(outcome: ActionOutcome, label: &str) -> Self {
        if outcome.ok {
            Self::built(200, format!("{label} is ready."), None, outcome.runtime)
        } else {
            Self::built(outcome.status, outcome.message.unwrap_or_else(|| format!("{label} could not be started.")), outcome.code, outcome.runtime)
        }
    }
    pub fn into_start_outcome(self) -> StartOutcome {
        StartOutcome { ok: self.ok, error: self.error, message: Some(self.message), runtime: self.runtime }
    }
}

/// `recoverCodevalancheDesktopLocalAiDeadEngine`.
fn recover_dead_engine(deps: &dyn LifecycleDeps) -> LifecycleResult {
    let recovery = deps.recover();
    let runtime = deps.read();
    if !recovery.recovered || !runtime.engine_reachable {
        return LifecycleResult {
            ok: false,
            status: if recovery.recovered { 503 } else { recovery.status },
            message: if recovery.recovered {
                "The Codevalanche local engine was replaced but is still not reachable.".into()
            } else {
                recovery.message
            },
            error: Some(recovery.error.unwrap_or("codevalanche_local_engine_unreachable").to_owned()),
            runtime,
        };
    }
    let message = if runtime.model_ready {
        format!("The Codevalanche local engine was recovered and {} is ready.", runtime.tag.as_deref().unwrap_or("the model"))
    } else {
        recovery.message
    };
    LifecycleResult { ok: true, status: 200, message, error: None, runtime }
}

/// `adoptCodevalancheDesktopLocalAiInferenceRuntime`.
fn adopt_inference_runtime(deps: &dyn LifecycleDeps) -> LifecycleResult {
    if let Err(message) = deps.restart_for_inference_runtime() {
        let runtime = deps.read();
        // Node reads the pack state for the refusal's `inferenceRuntime` field.
        let _ = deps.inference_runtime();
        return LifecycleResult::refused(503, "codevalanche_local_engine_unreachable", message, runtime);
    }
    let inference = deps.inference_runtime();
    let runtime = deps.read();
    if inference.status != "ready" {
        return LifecycleResult::refused(
            412,
            INFERENCE_RUNTIME_MISSING,
            inference.reason.unwrap_or_else(|| "The local inference runtime is still not available on this PC.".into()),
            runtime,
        );
    }
    LifecycleResult { ok: true, status: 200, message: "The local inference runtime is installed and the engine picked it up.".into(), error: None, runtime }
}

/// `executeCodevalancheDesktopLocalAiRuntimeLifecycleAction({action: "start_model", modelId, replan})`.
pub fn start_model(model_id: &str, replan: bool, deps: &dyn LifecycleDeps) -> LifecycleResult {
    let Some(model) = deps.model(model_id) else {
        return LifecycleResult::refused(400, "unknown_local_model", "Choose an installed local model first.".into(), deps.read());
    };
    let label = model.label.as_str();
    // COR-W: a model still downloading is named with its progress; the
    // engine is not asked to load a file that is not there yet.
    if let Some((code, sentence)) = &model.download_incomplete {
        return LifecycleResult::refused(409, code, sentence.clone(), deps.read());
    }
    if let Some(reason) = &model.blocked_reason {
        return LifecycleResult::refused(409, "codevalanche_local_model_incompatible", reason.clone(), deps.read());
    }
    let mut inference = deps.inference_runtime();
    // After an app update the active runtime can be an older pack revision:
    // upgrade it here, once, instead of refusing until the user finds Install.
    if (inference.status == "ready" || inference.installable) && deps.upgrade_stale_inference_runtime() {
        let adopted = adopt_inference_runtime(deps);
        if !adopted.ok {
            return adopted;
        }
        inference = deps.inference_runtime();
    }
    if inference.status != "ready" {
        let message = if inference.installable {
            format!("{label} needs the local inference runtime, which is not installed on this PC yet.")
        } else {
            format!("{label} cannot run on this PC: {}", inference.reason.as_deref().unwrap_or("no local inference runtime is available."))
        };
        return LifecycleResult::refused(412, INFERENCE_RUNTIME_MISSING, message, deps.read());
    }
    let mut outcome = deps.send_start(&model.tag, replan);
    // Our own clock ran out while the engine was still loading the model. It
    // is alive and busy, so it is neither ready nor dead: answer "accepted"
    // and let the status door say when it is ready. Running dead-engine
    // recovery here would try to replace a healthy process.
    if outcome.code.as_deref() == Some(START_PENDING) {
        let mut runtime = outcome.runtime;
        runtime.tag = Some(model.tag.clone());
        return LifecycleResult::built(202, format!("{label} is still loading. A large model can take a few minutes."), None, runtime);
    }
    if !outcome.ok && !outcome.runtime.engine_reachable {
        let recovered = recover_dead_engine(deps);
        if !recovered.ok {
            return recovered;
        }
        outcome = deps.send_start(&model.tag, replan);
    }
    if !outcome.ok && is_inference_runtime_missing(outcome.code.as_deref()) {
        let adopted = adopt_inference_runtime(deps);
        if !adopted.ok {
            return adopted;
        }
        return LifecycleResult::from_start(deps.send_start(&model.tag, replan), label);
    }
    LifecycleResult::from_start(outcome, label)
}

/// A Start the engine accepted but did not finish inside the client's action
/// deadline: `202 codevalanche_local_engine_start_pending`, the engine
/// reachable, its status `starting` and the read itself timed out
/// (`{ ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN, status: "starting" }`).
pub fn start_pending_outcome() -> ActionOutcome {
    ActionOutcome {
        ok: true,
        status: 202,
        code: Some(START_PENDING.into()),
        message: None,
        runtime: RuntimeState { status: "starting".into(), ..RuntimeState::unknown() },
    }
}

/// An action the control plane never answered (`CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED`, unreachable).
pub fn unreachable_outcome(message: &str) -> ActionOutcome {
    ActionOutcome {
        ok: false,
        status: 503,
        code: Some("codevalanche_local_engine_unreachable".into()),
        message: Some(message.into()),
        runtime: RuntimeState::stopped(false, StatusRead::Unavailable),
    }
}

/// The Start over the live engine, this profile and the run's starter.
pub struct LiveLifecycle<'a> {
    pub transport: &'a dyn codevalanche_ai_connections::HttpTransport,
    pub base: &'a str,
    pub engine_root: &'a Path,
    pub env: &'a Env,
    pub ctx: &'a codevalanche_ai_connections::Context,
    pub starter: &'a dyn super::EngineStarter,
}
impl LifecycleDeps for LiveLifecycle<'_> {
    fn model(&self, model_id: &str) -> Option<LifecycleModel> {
        codevalanche_ai_connections::local_ai::lifecycle_model(self.ctx, model_id)
    }
    fn read(&self) -> RuntimeState {
        super::read_state(self.transport, self.base, self.engine_root)
    }
    fn send_start(&self, tag: &str, replan: bool) -> ActionOutcome {
        super::send_action(self.transport, self.base, self.engine_root, "start", &super::start_body(tag, replan))
    }
    fn inference_runtime(&self) -> InferenceRuntime {
        let ctx = self.ctx;
        let active = |root: &Path| ctx.user_data == root && codevalanche_ai_connections::qualification::packs::resolve_active(ctx, LLAMA_RUNTIME_PACK).is_ok();
        let resources = super::control::child_env::resources_path(self.env);
        inference_runtime_state(self.env, node_target(), &active, resources.as_deref())
    }
    fn recover(&self) -> Recovery {
        self.starter.recover_after_crash()
    }
    fn restart_for_inference_runtime(&self) -> Result<(), String> {
        self.starter.restart_for_inference_runtime()
    }
    fn upgrade_stale_inference_runtime(&self) -> bool {
        codevalanche_ai_connections::local_ai::runtime_packs::upgrade_stale_llama(self.ctx)
    }
}

#[cfg(test)]
mod cor_w_tests {
    use super::*;

    struct Downloading;
    impl LifecycleDeps for Downloading {
        fn model(&self, _: &str) -> Option<LifecycleModel> {
            Some(LifecycleModel {
                tag: "ggml-org.qwen4-35b-a3b-gguf:q4_k_m".into(),
                model_id: "creator-local:ggml-org.qwen4-35b-a3b-gguf:q4_k_m".into(),
                label: "Qwen4-35B-A3B Q4_K_M".into(),
                size_bytes: Some(32_897_838_496),
                blocked_reason: None,
                download_incomplete: Some((
                    codevalanche_ai_connections::local_ai::DOWNLOAD_INCOMPLETE.into(),
                    codevalanche_ai_connections::local_ai::download_incomplete_sentence("Qwen4-35B-A3B Q4_K_M", 1),
                )),
            })
        }
        fn read(&self) -> RuntimeState {
            RuntimeState::unknown()
        }
        fn send_start(&self, _: &str, _: bool) -> ActionOutcome {
            panic!("a model still downloading is never sent to the engine")
        }
        fn inference_runtime(&self) -> InferenceRuntime {
            InferenceRuntime { status: "ready", installable: false, reason: None }
        }
        fn recover(&self) -> Recovery {
            panic!("no recovery")
        }
        fn restart_for_inference_runtime(&self) -> Result<(), String> {
            panic!("no restart")
        }
    }

    /// 1.1.79.1: a PC updated from 1.1.78 keeps the older llama pack active; the
    /// first start upgrades it, lets the engine pick it up and then starts the
    /// model, instead of refusing "needs the local inference runtime".
    struct StaleRuntime {
        upgraded: std::cell::Cell<bool>,
        restarted: std::cell::Cell<bool>,
    }
    impl LifecycleDeps for StaleRuntime {
        fn model(&self, _: &str) -> Option<LifecycleModel> {
            Some(LifecycleModel {
                tag: "ggml-org.qwen4-35b-a3b-gguf:q4_k_m".into(),
                model_id: "creator-local:ggml-org.qwen4-35b-a3b-gguf:q4_k_m".into(),
                label: "Qwen4-35B-A3B Q4_K_M".into(),
                size_bytes: None,
                blocked_reason: None,
                download_incomplete: None,
            })
        }
        fn read(&self) -> RuntimeState {
            RuntimeState::unknown()
        }
        fn send_start(&self, _: &str, _: bool) -> ActionOutcome {
            assert!(self.upgraded.get() && self.restarted.get(), "the engine is asked to start only on the upgraded runtime");
            ActionOutcome { ok: true, status: 200, code: None, message: None, runtime: RuntimeState::unknown() }
        }
        fn inference_runtime(&self) -> InferenceRuntime {
            if self.upgraded.get() {
                InferenceRuntime { status: "ready", installable: false, reason: None }
            } else {
                InferenceRuntime { status: "missing", installable: true, reason: Some("no verified active runtime pack".into()) }
            }
        }
        fn recover(&self) -> Recovery {
            panic!("no recovery")
        }
        fn restart_for_inference_runtime(&self) -> Result<(), String> {
            self.restarted.set(true);
            Ok(())
        }
        fn upgrade_stale_inference_runtime(&self) -> bool {
            self.upgraded.set(true);
            true
        }
    }

    #[test]
    fn a_start_after_an_update_upgrades_the_stale_runtime_and_starts() {
        let deps = StaleRuntime { upgraded: false.into(), restarted: false.into() };
        let result = start_model("creator-local:ggml-org.qwen4-35b-a3b-gguf:q4_k_m", false, &deps);
        assert!(result.ok, "{:?} {}", result.error, result.message);
        assert!(deps.upgraded.get() && deps.restarted.get());
    }

    /// COR-W: a send to a model whose download has not finished fails with
    /// its name and progress, not "the local model's engine could not start".
    #[test]
    fn cor_w_a_start_on_a_model_still_downloading_says_so() {
        let result = start_model("creator-local:ggml-org.qwen4-35b-a3b-gguf:q4_k_m", false, &Downloading);
        assert!(!result.ok);
        assert_eq!(result.error.as_deref(), Some("local_model_download_incomplete"));
        assert_eq!(
            result.message,
            "Qwen4-35B-A3B Q4_K_M is still downloading (1%). Wait for the download to finish under Local Models, or choose another model."
        );
    }
}
