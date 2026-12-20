use super::*;

pub(super) struct HostConfig {
    pub(super) engine_name: String,
    pub(super) engine_version: String,
    pub(super) dialect: String,
    pub(super) port: u16,
    pub(super) auth_token: String,
    pub(super) backing: Backing,
    /// The spawn recipe. Lock ORDER is plan-then-slot everywhere.
    pub(super) spawn_plan: Mutex<Option<SpawnPlan>>,
    pub(super) cancellations: CancelRegistry,
    /// This host process, named. Stable for the lifetime of the process and
    /// unique across processes, so a usage ledger row can say WHICH host
    /// produced a generation rather than "a local one".
    pub(super) engine_instance_id: String,
    /// Which set of weights/settings is currently loaded, counted from 0.
    pub(super) engine_generation: AtomicU64,
}

impl HostConfig {
    pub(super) fn generation(&self) -> u64 {
        self.engine_generation.load(Ordering::SeqCst)
    }

    /// The (pid, port) of one slot's engine, or `None` when this host manages
    /// no processes (proxy mode) or the slot is not addressable.
    pub(super) fn slot_facts(&self, slot: Option<usize>) -> Option<(u32, u16)> {
        let (Backing::Managed(pool), Some(slot)) = (&self.backing, slot) else {
            return None;
        };
        let resident = pool.slots.get(slot)?.lock().expect("slot mutex poisoned");
        let managed = resident.backing.as_ref()?;
        Some((managed.pid, managed.port))
    }
}

pub(super) fn arg_value(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|candidate| candidate == name)
        .and_then(|index| args.get(index + 1).cloned())
}

/// All values of a repeatable flag, in order (used by `--spawn-engine-arg`).
pub(super) fn arg_values(args: &[String], name: &str) -> Vec<String> {
    let mut values = Vec::new();
    let mut index = 0;
    while index + 1 < args.len() {
        if args[index] == name {
            values.push(args[index + 1].clone());
            index += 2;
        } else {
            index += 1;
        }
    }
    values
}

/// Fill `buffer` from the operating system's CSPRNG.
///
/// This is a direct FFI call to CNG's `BCryptGenRandom` with
/// `BCRYPT_USE_SYSTEM_PREFERRED_RNG` — the OS's own cryptographic generator,
/// the same source `getrandom` wraps on Windows. FFI on purpose rather than a
/// crate: this binary is a containment component, its dependency list is trust
/// surface, and bcrypt.dll is already inside the trust base of every Windows
/// process, so randomness costs zero new third-party code.
///
/// History, so the mistake is not re-made: the token used to be derived from
/// the standard library's per-thread hash-map hasher state. Its comment
/// claimed "4 independent 64-bit states", but that state is seeded from the
/// OS once per THREAD and merely increments one key per call after that, so
/// the four draws were related-key derivations of a single seed — pushed
/// through SipHash-1-3, which is a hash-flooding mitigation, not a CSPRNG.
/// Statistical tests cannot tell that output from real randomness, which is
/// exactly why the pin on this function is a SOURCE pin (see the
/// streaming-cancel suite's census, which also bans the old primitive's name
/// from this file — the reason it is not spelled out here), not an output
/// test.
///
/// Fail-closed: an error refuses startup rather than degrading to a weaker
/// source — a host with a guessable token is worse than no host.
///
/// One door per OS family, because the trust argument is per-OS: CNG below,
/// `/dev/urandom` in the sibling function. `bcrypt` is a Windows system
/// library, so linking it unconditionally is what broke the macOS build; the
/// split is what lets one source serve both. The Unix door matches
/// codevalanche-engine-control's, deliberately — two spellings of the same door in
/// one workspace is how they drift apart.
#[cfg(windows)]
pub(super) fn os_random_bytes(buffer: &mut [u8]) -> Result<(), String> {
    #[link(name = "bcrypt")]
    extern "system" {
        /// NTSTATUS BCryptGenRandom(hAlgorithm, pbBuffer, cbBuffer, dwFlags)
        fn BCryptGenRandom(
            algorithm: *mut core::ffi::c_void,
            buffer: *mut u8,
            length: u32,
            flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    let length = u32::try_from(buffer.len())
        .map_err(|_| "auth_token_entropy_request_too_large".to_string())?;
    // SAFETY: the pointer/length pair describes exactly the caller's live
    // mutable buffer; with BCRYPT_USE_SYSTEM_PREFERRED_RNG the algorithm
    // handle is required to be null; the call writes at most `length` bytes.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buffer.as_mut_ptr(),
            length,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(format!(
            "auth_token_entropy_unavailable: BCryptGenRandom NTSTATUS 0x{status:08x}"
        ))
    }
}

/// The Unix half of the one randomness door: the kernel CSPRNG through
/// `/dev/urandom`, std-only, no third-party crate — the same trust argument and
/// the same spelling codevalanche-engine-control already uses.
///
/// Fail-closed for the same reason as the Windows half: a short read or an
/// unopenable device refuses startup rather than handing out a token that was
/// never fully random. `read_exact` is what makes a short read an error.
#[cfg(not(windows))]
pub(super) fn os_random_bytes(buffer: &mut [u8]) -> Result<(), String> {
    use std::io::Read;
    let mut file = std::fs::File::open("/dev/urandom")
        .map_err(|error| format!("auth_token_entropy_unavailable: {error}"))?;
    file.read_exact(buffer)
        .map_err(|error| format!("auth_token_entropy_unavailable: {error}"))?;
    Ok(())
}

/// Lowercase hex spelling of a byte string, two digits per byte.
pub(super) fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Random bearer token: 256 bits drawn from the OS CSPRNG in ONE call, hex
/// encoded. Still std-only — no product auth module and no third-party crate;
/// the one randomness door in this binary is `os_random_bytes`.
pub(super) fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    os_random_bytes(&mut bytes)?;
    Ok(hex_encode(&bytes))
}

/// The one rule for composing the chat URL, mirrored from the contract's
/// `resolveEngineHostChatEndpointUrl`: trim, strip trailing slashes, then for
/// openai-compatible strip a trailing `/v1` case-insensitively and append
/// `/v1/chat/completions`; for codevalanche-native append `/api/chat`. Idempotent
/// for openai-compatible; an empty base or unknown dialect is refused.
pub(super) fn resolve_chat_url(dialect: &str, base_url: &str) -> Result<String, String> {
    if !ENGINE_HOST_WIRE_DIALECTS.contains(&dialect) {
        return Err(format!(
            "engine host dialect {dialect:?} is not a known EngineHost wire dialect"
        ));
    }
    let normalized = base_url.trim().trim_end_matches('/');
    if normalized.is_empty() {
        return Err(
            "engine host chat endpoint requires a base URL; an empty base addresses nothing"
                .to_string(),
        );
    }
    if dialect == "codevalanche-native" {
        return Ok(format!("{normalized}/api/chat"));
    }
    let stem = if normalized.to_ascii_lowercase().ends_with("/v1") {
        &normalized[..normalized.len() - "/v1".len()]
    } else {
        normalized
    };
    Ok(format!("{stem}/v1/chat/completions"))
}

/// The chat path THIS host serves (contract: `ENGINE_HOST_CHAT_PATHS`). One
/// dialect, one route.
pub(super) fn served_chat_path(dialect: &str) -> &'static str {
    if dialect == "codevalanche-native" {
        "/api/chat"
    } else {
        "/v1/chat/completions"
    }
}

/// Parsed invocation before the backing engine exists: either a proxy target
/// or a spawn plan, exactly one.
pub(super) struct LoadedConfig {
    pub(super) engine_name: String,
    pub(super) engine_version: String,
    pub(super) dialect: String,
    pub(super) port: u16,
    pub(super) proxy_chat_url: Option<String>,
    pub(super) spawn_plan: Option<SpawnPlan>,
    /// Number of backing engine slots (self-managed only; default 1).
    pub(super) slots: usize,
    /// Bound of the admission queue; 0 means "never queue, refuse when busy".
    pub(super) queue_depth: usize,
    /// Optional idle eviction duration. Absence means disabled.
    pub(super) idle_evict: Option<Duration>,
}

pub(super) fn load_config(args: &[String]) -> Result<LoadedConfig, String> {
    let port: u16 = arg_value(args, "--port")
        .ok_or("--port is required")?
        .parse()
        .map_err(|error| format!("--port must be a TCP port: {error}"))?;
    if port == 0 {
        return Err("--port must be a concrete port, not 0".to_string());
    }
    let engine_name = match arg_value(args, "--engine-name").map(|value| value.trim().to_string()) {
        Some(name) if !name.is_empty() => name,
        _ => return Err("--engine-name is required and must be non-empty".to_string()),
    };
    let dialect = arg_value(args, "--dialect").unwrap_or_else(|| "openai-compatible".to_string());
    if !ENGINE_HOST_WIRE_DIALECTS.contains(&dialect.as_str()) {
        return Err(format!(
            "--dialect {dialect:?} is not a known EngineHost wire dialect; known: {ENGINE_HOST_WIRE_DIALECTS:?}"
        ));
    }
    let backing_base = arg_value(args, "--backing-base-url");
    let spawn_exe = arg_value(args, "--spawn-engine-exe");
    let llama_exe = arg_value(args, "--llama-server-exe");
    // Exactly one backing mode. Counted rather than pattern-matched over eight
    // tuples, so a fourth mode cannot be added with one arm quietly missing.
    let declared_modes = [
        backing_base.is_some(),
        spawn_exe.is_some(),
        llama_exe.is_some(),
    ]
    .iter()
    .filter(|declared| **declared)
    .count();
    if declared_modes != 1 {
        return Err(
            "exactly one of --backing-base-url, --spawn-engine-exe or --llama-server-exe is \
             required: a host either connects to an external engine, owns a spawned one, or \
             supervises a llama-server — never more than one"
                .to_string(),
        );
    }
    let chat_template = read_chat_template_binding(args);
    if chat_template.is_some() && llama_exe.is_none() {
        return Err(
            "a chat-template binding requires --llama-server-exe; no other backing mode puts one \
             on a command line"
                .to_string(),
        );
    }
    let (proxy_chat_url, spawn_plan) = if let Some(base) = backing_base {
        (Some(resolve_chat_url(&dialect, &base)?), None)
    } else if let Some(exe) = spawn_exe {
        let exe = exe.trim().to_string();
        if exe.is_empty() {
            return Err("--spawn-engine-exe must be non-empty".to_string());
        }
        let spawn_plan = SpawnPlan {
            exe,
            launch: BackingLaunch::Declared {
                args: arg_values(args, "--spawn-engine-arg"),
            },
        };
        (None, Some(spawn_plan))
    } else {
        let exe = llama_exe.expect("counted above").trim().to_string();
        if exe.is_empty() {
            return Err("--llama-server-exe must be non-empty".to_string());
        }
        let model_path = match arg_value(args, "--llama-server-model") {
            Some(path) if !path.trim().is_empty() => path.trim().to_string(),
            _ => {
                return Err(
                    "--llama-server-model is required: the model is a launch fact this host \
                     must be told"
                        .to_string(),
                )
            }
        };
        let number = |flag: &str| -> Result<Option<u64>, String> {
            arg_value(args, flag)
                .map(|value| {
                    value
                        .trim()
                        .parse::<u64>()
                        .ok()
                        .filter(|n| *n > 0)
                        .ok_or_else(|| format!("{flag} must be a positive integer"))
                })
                .transpose()
        };
        let alias = arg_value(args, "--llama-server-alias")
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let flash_attn = match arg_value(args, "--llama-server-flash-attn") {
            None => None,
            Some(v) if matches!(v.trim(), "on" | "off" | "auto") => Some(v.trim().to_string()),
            Some(v) => return Err(format!("--llama-server-flash-attn must be on|off|auto, got {v:?}")),
        };
        let valid_kv = |flag: &str| -> Result<Option<String>, String> {
            match arg_value(args, flag) {
                None => Ok(None),
                Some(v) if matches!(v.trim(), "f32" | "f16" | "bf16" | "f8_e4m3" | "q8_0" | "q5_1" | "q5_0" | "q4_1" | "q4_0" | "iq4_nl") => {
                    Ok(Some(v.trim().to_string()))
                }
                Some(v) => Err(format!("{flag} has unsupported KV cache type {v:?}")),
            }
        };
        let load_mode = match arg_value(args, "--llama-server-load-mode") {
            None => None,
            Some(v) if matches!(v.trim(), "auto" | "none" | "mmap") => Some(v.trim().to_string()),
            Some(v) => return Err(format!("--llama-server-load-mode must be auto|none|mmap, got {v:?}")),
        };
        let reasoning_budget = arg_value(args, "--llama-server-reasoning-budget")
            .map(|value| {
                value
                    .trim()
                    .parse::<i32>()
                    .ok()
                    .filter(|n| *n >= -1)
                    .ok_or_else(|| "--llama-server-reasoning-budget must be >= -1".to_string())
            })
            .transpose()?;
        let n_cpu_moe = arg_value(args, "--llama-server-n-cpu-moe")
            .map(|value| {
                value
                    .trim()
                    .parse::<u32>()
                    .map_err(|_| "--llama-server-n-cpu-moe must be a layer count".to_string())
            })
            .transpose()?;
        let ctx_checkpoints = arg_value(args, "--llama-server-ctx-checkpoints")
            .map(|value| {
                value
                    .trim()
                    .parse::<u32>()
                    .ok()
                    .filter(|n| *n > 0)
                    .ok_or_else(|| "--llama-server-ctx-checkpoints must be a positive integer".to_string())
            })
            .transpose()?;
        let ubatch_size = arg_value(args, "--llama-server-ubatch-size")
            .map(|value| {
                value
                    .trim()
                    .parse::<u32>()
                    .ok()
                    .filter(|n| (64..=8192).contains(n))
                    .ok_or_else(|| "--llama-server-ubatch-size must be between 64 and 8192".to_string())
            })
            .transpose()?;
        let spec_type = match arg_value(args, "--llama-server-spec-type") {
            None => None,
            Some(v) if matches!(v.trim(), "none" | "ngram-simple" | "ngram-map-k" | "ngram-map-k4v" | "ngram-mod" | "ngram-cache") => {
                Some(v.trim().to_string())
            }
            Some(v) => return Err(format!("--llama-server-spec-type has unsupported value {v:?}")),
        };
        let slot_save_path = arg_value(args, "--llama-server-slot-save-path")
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let threads = arg_value(args, "--llama-server-threads")
            .map(|value| {
                value
                    .trim()
                    .parse::<u32>()
                    .ok()
                    .filter(|n| *n > 0)
                    .ok_or_else(|| "--llama-server-threads must be a positive integer".to_string())
            })
            .transpose()?;
        let launch = LlamaServerLaunch {
            model_path,
            alias,
            context_size: number("--llama-server-context")?,
            gpu_layers: arg_value(args, "--llama-server-gpu-layers")
                .map(|value| {
                    value
                        .trim()
                        .parse::<u32>()
                        .map_err(|_| "--llama-server-gpu-layers must be a layer count".to_string())
                })
                .transpose()?,
            device: arg_value(args, "--llama-server-device")
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            flash_attn,
            cache_type_k: valid_kv("--llama-server-cache-type-k")?,
            cache_type_v: valid_kv("--llama-server-cache-type-v")?,
            fit_target_mib: number("--llama-server-fit-target")?,
            load_mode,
            cache_reuse: number("--llama-server-cache-reuse")?,
            no_reasoning_preserve: args.iter().any(|a| a == "--llama-server-no-reasoning-preserve"),
            reasoning_budget,
            override_tensors: arg_values(args, "--llama-server-override-tensor"),
            n_cpu_moe,
            no_host: args.iter().any(|a| a == "--llama-server-no-host"),
            ctx_checkpoints,
            ubatch_size,
            cache_ram_mib: number("--llama-server-cache-ram")?,
            slot_save_path,
            spec_type,
            threads,
            chat_template,
            mmproj_path: arg_value(args, "--llama-server-mmproj")
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            credential: random_token()?,
            model_sha256: arg_value(args, "--model-sha256"),
            runtime_version: arg_value(args, "--runtime-version"),
            runtime_descriptor_sha256: arg_value(args, "--runtime-descriptor-sha256"),
        };
        // A DRY PROJECTION, discarded: every refusal that does not depend on the
        // port is settled at startup, before any process exists.
        launch.project_argv(1)?;
        (
            None,
            Some(SpawnPlan {
                exe,
                launch: BackingLaunch::LlamaServer(launch),
            }),
        )
    };
    let slots: usize = match arg_value(args, "--slots") {
        None => 1,
        Some(value) => value
            .parse()
            .map_err(|error| format!("--slots must be a positive integer: {error}"))?,
    };
    if slots == 0 {
        return Err("--slots must be at least 1: zero slots serve nothing".to_string());
    }
    if slots > 1 && spawn_plan.is_none() {
        return Err(
            "--slots above 1 requires --spawn-engine-exe: only a self-managed host can own \
             multiple backing engines; a proxy addresses exactly one external engine"
                .to_string(),
        );
    }
    let queue_depth: usize = match arg_value(args, "--queue-depth") {
        None => DEFAULT_QUEUE_DEPTH,
        Some(value) => value
            .parse()
            .map_err(|error| format!("--queue-depth must be a non-negative integer: {error}"))?,
    };
    let idle_evict = match arg_value(args, "--idle-evict-ms") {
        None => None,
        Some(value) => {
            let milliseconds: u64 = value
                .parse()
                .map_err(|error| format!("--idle-evict-ms must be a positive integer: {error}"))?;
            if milliseconds == 0 {
                return Err(
                    "--idle-evict-ms must be positive when stated; omit it to disable idle eviction"
                        .to_string(),
                );
            }
            Some(Duration::from_millis(milliseconds))
        }
    };
    let engine_version = arg_value(args, "--engine-version")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    Ok(LoadedConfig {
        engine_name,
        engine_version,
        dialect,
        port,
        proxy_chat_url,
        spawn_plan,
        slots,
        queue_depth,
        idle_evict,
    })
}
