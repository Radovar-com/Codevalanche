//! How this host starts its llama-server: ONE fixed command line.
//!
//! The command is the model file plus a handful of facts the caller states on
//! this host's own command line (context size, GPU layers, the chat template
//! bound to the model's digest). Nothing is measured and nothing is planned
//! here: llama-server fits what is left unstated to the memory it finds, and
//! the window it actually loaded is read back from the running server.
use super::*;

/// Upper bound on how long an ADMITTED (queued) request may wait for a slot
/// before it is refused typed instead of blocking forever. Generous on
/// purpose: this is a safety valve against pathological stalls, not a
/// scheduling policy — the bounded queue is the overload control.
pub(super) const SLOT_WAIT_TIMEOUT: Duration = Duration::from_secs(120);

/// The one variable the credential travels in. Never argv: a command line is
/// readable by any local process.
pub(super) const API_KEY_ENV: &str = "LLAMA_API_KEY";

/// The chat template bound to these exact weights, and the pin its bytes must
/// hash to (`--llama-server-chat-template`, `--llama-server-chat-template-sha256`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ChatTemplateFile {
    pub(super) path: String,
    pub(super) sha256: String,
}

pub(super) const CHAT_TEMPLATE_ARG: &str = "--llama-server-chat-template";
pub(super) const CHAT_TEMPLATE_SHA256_ARG: &str = "--llama-server-chat-template-sha256";
const CHAT_TEMPLATE_MAX_BYTES: u64 = 1024 * 1024;

pub(super) fn read_chat_template_binding(args: &[String]) -> Option<ChatTemplateFile> {
    match (
        arg_value(args, CHAT_TEMPLATE_ARG),
        arg_value(args, CHAT_TEMPLATE_SHA256_ARG),
    ) {
        (None, None) => None,
        (path, sha256) => Some(ChatTemplateFile {
            path: path.unwrap_or_default(),
            sha256: sha256.unwrap_or_default(),
        }),
    }
}

/// Prove the template file is the file its pin names, immediately before a
/// command line is built (so a respawn after the file changed is refused).
fn verify_chat_template_file(template: &ChatTemplateFile) -> Result<String, String> {
    let pin_ok = template.sha256.len() == 64
        && template
            .sha256
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    if !pin_ok {
        return Err("chatTemplateSha256: a chat-template override must carry the SHA-256 of its exact bytes as 64 lowercase hex characters".into());
    }
    let path = template.path.trim();
    if path.is_empty() || path.contains('\0') || !is_absolute_path(path) {
        return Err(format!(
            "chatTemplateFile: llama-server requires an absolute chat-template path; {path:?} is refused"
        ));
    }
    let metadata = std::fs::metadata(path)
        .map_err(|error| format!("chatTemplateFile: the pinned chat template {path:?} is unreadable ({error})"))?;
    if !metadata.is_file() || metadata.len() > CHAT_TEMPLATE_MAX_BYTES {
        return Err(format!(
            "chatTemplateFile: the pinned chat template {path:?} is not a regular file within {CHAT_TEMPLATE_MAX_BYTES} bytes"
        ));
    }
    let bytes = std::fs::read(path)
        .map_err(|error| format!("chatTemplateFile: the pinned chat template {path:?} could not be read ({error})"))?;
    let observed = codevalanche_sha256::sha256_hex(&bytes);
    if observed != template.sha256 {
        return Err(format!(
            "chatTemplateFile: the chat template {path:?} hashes to {observed}, not its pin {}",
            template.sha256
        ));
    }
    Ok(path.to_string())
}

pub(super) fn is_absolute_path(value: &str) -> bool {
    std::path::Path::new(value).is_absolute()
        || (value.len() > 2 && value.as_bytes()[1] == b':' && matches!(value.as_bytes()[2], b'\\' | b'/'))
        || value.starts_with(r"\\")
}

/// The two ways a backing engine's command line and environment come to exist.
pub(super) enum BackingLaunch {
    /// The caller DECLARED the argv (`--spawn-engine-arg`, with `{port}`
    /// substituted per spawn). The mode the fake engine is driven in.
    Declared { args: Vec<String> },
    /// The fixed llama-server command below.
    LlamaServer(LlamaServerLaunch),
}

/// Everything a llama-server launch needs, minus the port, which is not
/// knowable until the spawn asks the OS for one.
pub(super) struct LlamaServerLaunch {
    pub(super) model_path: String,
    pub(super) alias: Option<String>,
    /// `--ctx-size`; `None` leaves the window to llama-server's own fitting.
    pub(super) context_size: Option<u64>,
    /// `--n-gpu-layers`; `None` leaves placement to llama-server.
    pub(super) gpu_layers: Option<u32>,
    pub(super) device: Option<String>,
    pub(super) flash_attn: Option<String>,
    pub(super) cache_type_k: Option<String>,
    pub(super) cache_type_v: Option<String>,
    pub(super) fit_target_mib: Option<u64>,
    pub(super) load_mode: Option<String>,
    pub(super) cache_reuse: Option<u64>,
    pub(super) no_reasoning_preserve: bool,
    pub(super) reasoning_budget: Option<i32>,
    pub(super) override_tensors: Vec<String>,
    pub(super) n_cpu_moe: Option<u32>,
    pub(super) no_host: bool,
    pub(super) ctx_checkpoints: Option<u32>,
    pub(super) ubatch_size: Option<u32>,
    pub(super) cache_ram_mib: Option<u64>,
    pub(super) slot_save_path: Option<String>,
    pub(super) spec_type: Option<String>,
    pub(super) threads: Option<u32>,
    pub(super) chat_template: Option<ChatTemplateFile>,
    /// `--mmproj`: the vision adapter downloaded beside the weights. Without
    /// it llama-server refuses every image ("image input is not supported").
    pub(super) mmproj_path: Option<String>,
    /// Per-launch secret, minted from the OS CSPRNG by this host.
    pub(super) credential: String,
    /// Identity of what is launched, stated by the caller, echoed in the
    /// receipt so a later request can be bound to it.
    pub(super) model_sha256: Option<String>,
    pub(super) runtime_version: Option<String>,
    pub(super) runtime_descriptor_sha256: Option<String>,
}

impl LlamaServerLaunch {
    pub(super) fn project_argv(&self, port: u16) -> Result<Vec<String>, String> {
        let model = self.model_path.trim();
        if model.is_empty() || !is_absolute_path(model) {
            return Err(format!(
                "modelPath: llama-server requires an absolute model path; {model:?} is refused"
            ));
        }
        let mut argv = vec![
            "--model".to_string(),
            model.to_string(),
            "--host".into(),
            "127.0.0.1".into(),
            "--port".into(),
            port.to_string(),
            "--no-webui".into(),
            // Template-engine rendering: without it the engine neither renders a
            // request's `tools` into the model's template nor parses the reply
            // into structured `tool_calls`.
            "--jinja".into(),
        ];
        if let Some(template) = &self.chat_template {
            argv.push("--chat-template-file".into());
            argv.push(verify_chat_template_file(template)?);
        }
        let mmproj = self.mmproj_path.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let b12977 = self.runtime_version.as_deref() == Some("b12977");
        if let Some(mmproj) = mmproj {
            if !is_absolute_path(mmproj) {
                return Err(format!("mmprojPath: llama-server requires an absolute vision-adapter path; {mmproj:?} is refused"));
            }
            argv.push("--mmproj".into());
            argv.push(mmproj.to_string());
        }
        // No origin may read the engine's answers: an empty list is deny-all.
        argv.push("--cors-origins".into());
        argv.push(String::new());
        // One sequence holds the whole window; `--ctx-size` is otherwise split
        // across llama.cpp's default parallel sequences.
        argv.push("--parallel".into());
        argv.push("1".into());
        // 6 Dec 2026 (1.1.80.1): verbosity 4 emits Vulkan device selection,
        // GPU layer offload counts, VRAM/RAM buffer sizes, and KV cache sizing.
        argv.push("-lv".into());
        argv.push("4".into());
        if let Some(context) = self.context_size {
            argv.push("--ctx-size".into());
            argv.push(context.to_string());
        }
        if let Some(layers) = self.gpu_layers {
            argv.push("--n-gpu-layers".into());
            argv.push(layers.to_string());
        }
        if let Some(device) = self.device.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            argv.push("--device".into());
            argv.push(device.to_string());
        }
        if let Some(fa) = self.flash_attn.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            argv.push("-fa".into());
            argv.push(fa.to_string());
        }
        if let Some(ctk) = self.cache_type_k.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            argv.push("-ctk".into());
            argv.push(ctk.to_string());
        }
        if let Some(ctv) = self.cache_type_v.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            argv.push("-ctv".into());
            argv.push(ctv.to_string());
        }
        if let Some(target) = self.fit_target_mib {
            argv.push("--fit-target".into());
            argv.push(target.to_string());
        }
        if let Some(mode) = self.load_mode.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            argv.push("--load-mode".into());
            argv.push(mode.to_string());
        }
        // b12977 always disables chunk reuse when a vision adapter is present.
        // Ordinary prefix reuse and the adapter itself stay active.
        if let Some(reuse) = self.cache_reuse.filter(|_| !(b12977 && mmproj.is_some())) {
            argv.push("--cache-reuse".into());
            argv.push(reuse.to_string());
        }
        if self.no_reasoning_preserve {
            argv.push("--no-reasoning-preserve".into());
        }
        if let Some(budget) = self.reasoning_budget {
            argv.push("--reasoning-budget".into());
            argv.push(budget.to_string());
        }
        for spec in &self.override_tensors {
            let trimmed = spec.trim();
            if !trimmed.is_empty() {
                argv.push("-ot".into());
                argv.push(trimmed.to_string());
            }
        }
        if let Some(cpu_moe) = self.n_cpu_moe {
            argv.push("--n-cpu-moe".into());
            argv.push(cpu_moe.to_string());
        }
        if self.no_host {
            argv.push("--no-host".into());
        }
        if let Some(cp) = self.ctx_checkpoints {
            argv.push("--ctx-checkpoints".into());
            argv.push(cp.to_string());
            // b12977 checkpoints earlier user turns only when they are
            // far enough apart. Use the Qwen4 PLE plan's existing 64 slots
            // for edits and forks. This never splits a single message.
            if b12977 && cp == 64 && self.override_tensors.iter()
                .any(|spec| spec.trim() == r"per_layer_token_embd\.weight=CPU")
            {
                if let Some(window) = self.context_size.filter(|&n| n > 0) {
                    let step = window.div_ceil(u64::from(cp)).max(2048);
                    if step < 8192 {
                        argv.push("--checkpoint-min-step".into());
                        argv.push(step.to_string());
                    }
                }
            }
        }
        if let Some(ub) = self.ubatch_size {
            argv.push("-ub".into());
            argv.push(ub.to_string());
        }
        if let Some(cram) = self.cache_ram_mib {
            argv.push("-cram".into());
            argv.push(cram.to_string());
        }
        if let Some(path) = self.slot_save_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            argv.push("--slot-save-path".into());
            argv.push(path.to_string());
        }
        if let Some(spec) = self.spec_type.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            argv.push("--spec-type".into());
            argv.push(spec.to_string());
        }
        if let Some(threads) = self.threads {
            argv.push("--threads".into());
            argv.push(threads.to_string());
            argv.push("--threads-batch".into());
            argv.push(threads.to_string());
        }
        if let Some(alias) = self.alias.as_deref().map(str::trim) {
            if alias.is_empty() {
                return Err("alias: llama-server alias must be a concrete name when one is supplied".into());
            }
            argv.push("--alias".into());
            argv.push(alias.to_string());
        }
        if argv.iter().any(|arg| arg.contains(&self.credential)) {
            return Err("the credential must never appear on a command line".into());
        }
        Ok(argv)
    }

    pub(super) fn project_env(&self) -> Vec<(String, String)> {
        vec![(API_KEY_ENV.to_string(), self.credential.clone())]
    }

    /// The `Authorization` header this host presents to the engine it started.
    pub(super) fn bearer(&self) -> String {
        format!("Bearer {}", self.credential)
    }
}
