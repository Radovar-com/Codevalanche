use super::*;

/// The window a start asks llama-server for when nobody saved one: large enough
/// for a coding agent, and never above what the model itself supports. Nothing
/// here measures memory; llama-server fits placement to the device it finds.
///
/// 6 Dec 2026 (1.1.79.2, Neon's Qwen4 report): 32K was too small for Claude
/// Code, whose first prompt alone takes ~15K tokens (system prompt and tools),
/// so long tasks filled the window and compacted again and again. 64K for
/// every model (Qwen4's recurrent layers keep the KV cost of the extra window
/// under 1 GiB on a 16 GB card); a window saved for a model still wins.
pub(crate) const DEFAULT_CONTEXT_TOKENS: u64 = 65_536;

/// Cache successful metadata by immutable artifact identity. A transient
/// read failure or a different model installed at the same path must retry.
pub(crate) fn model_gguf_header(artifact: &std::path::Path, digest: &str) -> Option<crate::registry::GgufHeader> {
    type Headers = std::collections::HashMap<PathBuf, (String, crate::registry::GgufHeader)>;
    static CACHE: std::sync::OnceLock<Mutex<Headers>> = std::sync::OnceLock::new();
    if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return crate::registry::read_gguf_header(artifact).ok();
    }
    let cache = CACHE.get_or_init(Default::default);
    if let Some((known, header)) = cache.lock().expect("header cache").get(artifact) {
        if known == digest { return Some(header.clone()); }
    }
    let header = crate::registry::read_gguf_header(artifact).ok()?;
    let mut entries = cache.lock().expect("header cache");
    if entries.len() >= 256 {
        if let Some(key) = entries.keys().next().cloned() { entries.remove(&key); }
    }
    entries.insert(artifact.to_owned(), (digest.to_owned(), header.clone()));
    Some(header)
}

/// Bytes per token on full attention layers, plus a bounded sliding component.
/// Layer dimensions come from GGUF. Missing window limits cost full attention.
#[derive(Clone, Copy, Debug)]
struct KvCost {
    full: u64,
    local: u64,
    window: u64,
}

impl KvCost {
    fn bytes(self, tokens: u64) -> u64 {
        self.full.saturating_mul(tokens)
            .saturating_add(self.local.saturating_mul(tokens.min(self.window)))
    }

    fn capacity(self, budget: u64) -> u64 {
        let both = self.full.saturating_add(self.local);
        let before_window = budget / both;
        if before_window < self.window {
            return before_window;
        }
        if self.full == 0 { return u64::MAX; }
        budget.saturating_sub(self.local.saturating_mul(self.window)) / self.full
    }
}

fn kv_cost(header: &crate::registry::GgufHeader, cache_type: &str) -> Option<KvCost> {
    let blocks = header.block_count.filter(|n| *n > 0)?;
    let k_dim = header.key_length.or_else(|| {
        Some(header.embedding_length? / header.head_count.filter(|n| *n > 0)?)
    })?;
    let v_dim = header.value_length.unwrap_or(k_dim);
    let pattern = &header.sliding_window_pattern;
    let (full_heads, local_heads) = if !header.head_count_kv_per_layer.is_empty() {
        let (mut full, mut local) = (0u64, 0u64);
        for (i, heads) in header.head_count_kv_per_layer.iter().enumerate() {
            if pattern.get(i).copied().unwrap_or(false) {
                local = local.saturating_add(*heads);
            } else {
                full = full.saturating_add(*heads);
            }
        }
        (full, local)
    } else {
        let heads = header.head_count_kv.or(header.head_count).filter(|n| *n > 0)?;
        let local = (pattern.iter().filter(|&&b| b).count() as u64).min(blocks);
        let full = if pattern.is_empty() && matches!(header.architecture.as_deref(), Some("qwen4exp" | "qwen4exp_ple")) {
            (blocks / 4).max(1)
        } else {
            blocks - local
        };
        (full.saturating_mul(heads), local.saturating_mul(heads))
    };
    // Tenths of a byte including allocator headroom, separately for K and V.
    let (k, v) = match cache_type {
        "q8_0/f16" => (14, 26),
        name if name.eq_ignore_ascii_case("f16") => (26, 26),
        name if name.eq_ignore_ascii_case("q4_0") => (8, 8),
        _ => (14, 14),
    };
    let bytes = |heads: u64, kd: u64, vd: u64| {
        let pair = kd.saturating_mul(k).saturating_add(vd.saturating_mul(v));
        heads.saturating_mul(pair).div_ceil(10)
    };
    let full = bytes(full_heads, k_dim, v_dim);
    let local = bytes(local_heads, header.key_length_swa.unwrap_or(k_dim), header.value_length_swa.unwrap_or(v_dim));
    (full != 0 || local != 0).then_some(KvCost {
        full, local, window: header.sliding_window.filter(|n| *n != 0).unwrap_or(u64::MAX),
    })
}

/// Upper context ceiling that fits inside `kv_budget_bytes` (floored to 1024,
/// minimum 4096 tokens).
pub(crate) fn memory_context_ceiling_for_header_and_cache(
    header: &crate::registry::GgufHeader,
    kv_budget_bytes: u64,
    cache_type: &str,
) -> Option<u64> {
    let raw = kv_cost(header, cache_type)?.capacity(kv_budget_bytes);
    let floored = (raw / 1024) * 1024;
    Some(floored.max(4_096))
}

// One estimate for planning and reuse. Qwen4 pins the remaining ~35%
// (per_layer_token_embd.weight) to host RAM even on a very large GPU.
fn qwen_gpu_weights(bytes: u64) -> u64 {
    bytes.saturating_mul(65) / 100
}

/// Hardware- and model-aware KV-cache budget for Automatic context sizing.
///
/// Prevents a newly downloaded dense 8B–27B model from silently allocating an
/// oversized 64K KV cache (6–9 GiB) that overflows GPU VRAM and forces heavy
/// CPU spill / WDDM paging, while giving hybrid/SWA models (Qwen4, Gemma 4)
/// and small models full 64K headroom automatically.
pub(crate) fn automatic_kv_budget_bytes(
    header: Option<&crate::registry::GgufHeader>,
    model_total_bytes: u64,
    hw: &crate::hardware::HardwareProfile,
    fit_target_mib: Option<u64>,
) -> Option<u64> {
    const GIB: u64 = 1024 * 1024 * 1024;
    const MIB: u64 = 1024 * 1024;
    let total_ram = hw.total_ram_bytes?;
    let os_reserve = if total_ram >= 16 * GIB { 4 * GIB } else { 2 * GIB };
    let ram_ceiling = (total_ram / 4).max(512 * MIB);
    let vram = hw.max_vram_bytes().unwrap_or(0);
    let has_discrete_gpu = hw.primary_gpu().is_some_and(|g| !g.integrated && g.vram_bytes >= 4 * GIB);

    if has_discrete_gpu {
        let reserve_bytes = fit_target_mib.unwrap_or(2048).saturating_mul(MIB);
        let usable_vram = vram.saturating_sub(reserve_bytes);
        let arch = header.and_then(|h| h.architecture.as_deref()).unwrap_or("");
        let is_qwen4 = arch == "qwen4exp" || arch == "qwen4exp_ple";
        let gpu_weights = if is_qwen4 {
            qwen_gpu_weights(model_total_bytes)
        } else {
            model_total_bytes
        };
        // Consider the same placements on both sides of the fit boundary.
        // Full placement wins when the target fits. Allow the runtime to move
        // weights only for a window beyond that, and only within joint headroom.
        let full = usable_vram.saturating_sub(gpu_weights);
        // Bound the ordinary split when free host memory is unknown or tight.
        let split = (vram / 3).max(2 * GIB).min(gpu_weights / 3).min(usable_vram);
        // The smallest discrete plan has 4 GiB minus the 1 GiB reserve.
        // At that boundary the old partial placement allowed 2 GiB of KV.
        // Preserve that allowance across larger cards only if measured RAM
        // alone can hold ALL weights plus twice the KV after the OS reserve.
        // Never add this alternative to the GPU budget or move pinned tensors.
        let host_backed = if !is_qwen4 && gpu_weights >= 3 * GIB {
            let spare = hw.available_ram_bytes.unwrap_or(0).min(total_ram)
                .saturating_sub(os_reserve).saturating_sub(model_total_bytes);
            (spare / 2).min(2 * GIB).min(usable_vram)
        } else { 0 };
        let after_weights = total_ram.saturating_sub(os_reserve)
            .saturating_add(usable_vram).saturating_sub(model_total_bytes);
        Some(full.max(split).max(host_backed).min(ram_ceiling).min(after_weights))
    } else {
        // CPU-only / integrated GPU: never let weights + KV exhaust OS RAM.
        let ram_after_weights = total_ram
            .saturating_sub(os_reserve)
            .saturating_sub(model_total_bytes);
        Some(ram_ceiling.min(ram_after_weights))
    }
}

pub(crate) fn context_for_header_with_budget(
    header: Option<&crate::registry::GgufHeader>,
    model_requested: Option<u64>,
    global_default: Option<u64>,
    kv_budget_bytes: Option<u64>,
    cache_type: &str,
) -> u64 {
    let mut wanted = model_requested
        .or(global_default)
        .unwrap_or(DEFAULT_CONTEXT_TOKENS);
    if let Some(header) = header {
        if let Some(ceiling) = header.context_length.filter(|tokens| *tokens > 0) {
            wanted = wanted.min(ceiling);
        }
        if let Some(budget) = kv_budget_bytes {
            if let Some(mem_ceiling) =
                memory_context_ceiling_for_header_and_cache(header, budget, cache_type)
            {
                wanted = wanted.min(mem_ceiling);
            }
        }
    }
    wanted
}

/// The host RAM ceiling need not constrain a cache that fits entirely in
/// dedicated VRAM, even charging ALL model weights to the device. Retain the
/// selected guardrail's percentage and reserve. Never sum this allowance with
/// host memory or grant it to integrated graphics.
fn dedicated_kv_headroom(
    hw: &crate::hardware::HardwareProfile, model_bytes: u64,
    fit_mib: Option<u64>, mode: &str,
) -> u64 {
    let Some(reserve) = fit_mib else { return 0 };
    let Some(gpu) = hw.primary_gpu().filter(|g| !g.integrated) else { return 0 };
    let vram = gpu.vram_bytes;
    let (pct, _) = vram_allocation_policy(vram, mode);
    (vram.saturating_mul(pct) / 100)
        .min(vram.saturating_sub(reserve.saturating_mul(1 << 20)))
        .saturating_sub(model_bytes)
}

/// Automatic keeps the documented 64K target. An explicit window can use
/// additional dedicated capacity without forcing a different KV precision.
fn context_and_cache(
    header: Option<&crate::registry::GgufHeader>,
    model_total_bytes: u64,
    hw: &crate::hardware::HardwareProfile,
    fit_target_mib: Option<u64>,
    request: &TuningRequest<'_>,
) -> (u64, &'static str, &'static str) {
    let model_requested = request.model_requested;
    let global_default = request.global_default;
    let is_automatic = model_requested.is_none() && global_default.is_none();
    let kv_budget = if is_automatic {
        automatic_kv_budget_bytes(header, model_total_bytes, hw, fit_target_mib)
            .or_else(|| hw.total_ram_bytes.map(|ram| ram / 4))
    } else {
        hw.total_ram_bytes.map(|ram| ram / 4)
    };
    let headroom = dedicated_kv_headroom(hw, model_total_bytes, fit_target_mib, request.guardrail_mode);
    let kv_budget = kv_budget.map(|budget| budget.max(headroom));
    let fits = |cache| context_for_header_with_budget(
        header, model_requested, global_default, kv_budget, cache,
    );
    if request.kv_pref == crate::runtime_settings::ModelKvCachePreference::DisableQuantization {
        return (fits("f16"), "f16", "f16");
    }
    if fit_target_mib.is_none() {
        return (fits("q8_0/f16"), "q8_0", "f16");
    }
    // A q8 ceiling below 128K must not pre-empt a requested 128K window
    // that actually fits in q4. Use q8 below the threshold unless Turbo.
    let turbo = request.speed_profile == "turbo";
    if turbo || model_requested.or(global_default).unwrap_or(DEFAULT_CONTEXT_TOKENS) >= 131_072 {
        let q4_window = fits("q4_0");
        if turbo || q4_window >= 131_072 {
            return (q4_window, "q4_0", "q4_0");
        }
    }
    (fits("q8_0"), "q8_0", "q8_0")
}

/// Hardware- and model-aware llama-server flags (all verified against b12977).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LlamaTuningPlan {
    pub(crate) context: u64,
    pub(crate) device: Option<String>,
    pub(crate) flash_attn: Option<String>,
    pub(crate) cache_type_k: String,
    pub(crate) cache_type_v: String,
    pub(crate) fit_target_mib: Option<u64>,
    pub(crate) load_mode: Option<String>,
    pub(crate) cache_reuse: u64,
    pub(crate) no_reasoning_preserve: bool,
    pub(crate) reasoning_budget: i32,
    pub(crate) override_tensors: Vec<String>,
    pub(crate) n_cpu_moe: Option<u32>,
    pub(crate) auto_tuned: bool,
    pub(crate) can_learn: bool,
    pub(crate) no_host: bool,
    pub(crate) ctx_checkpoints: Option<u32>,
    pub(crate) ubatch_size: Option<u32>,
    pub(crate) cache_ram_mib: Option<u64>,
    pub(crate) spec_type: Option<String>,
    pub(crate) threads: u32,
}

#[derive(Clone, Copy)]
pub(super) struct TuningRequest<'a> {
    pub(super) model_requested: Option<u64>,
    pub(super) global_default: Option<u64>,
    pub(super) kv_pref: crate::runtime_settings::ModelKvCachePreference,
    pub(super) guardrail_mode: &'a str,
    pub(super) dedicated_in_use: Option<u64>,
    pub(super) speed_profile: &'a str,
}

/// Returns `(safe_vram_pct, reserve_mib)` for a discrete GPU based on the
/// user's `loadGuardrails` mode (`off` | `relaxed` | `balanced` | `strict` | `custom`).
/// - `off`: power-user mode — no artificial ceiling (92% VRAM, 1 GiB driver floor).
/// - `relaxed` (default): generous ~76–82% VRAM with automatic spill self-tuning.
/// - `balanced`/`custom`: moderate ~68–75% VRAM for multitasking.
/// - `strict`: conservative ~58–65% VRAM for heavy parallel GPU workloads.
pub(crate) fn vram_allocation_policy(vram: u64, guardrail_mode: &str) -> (u64, u64) {
    let mib = vram >> 20;
    let mac = cfg!(target_os = "macos");
    let (pct, tiers) = match guardrail_mode {
        "off" => return (92, 1024),
        "strict" => (if mac { 65 } else { 58 }, [1536u64, 2560, 4096]),
        "balanced" | "custom" => (if mac || mib >= 22*1024 { 75 } else { 68 }, [1536, 2048, 3072]),
        _ => (if mac { 80 } else if mib >= 22*1024 { 82 } else { 76 }, [1280, 1792, 2560]),
    };
    // Approach each reserve from below at most one MiB per additional
    // MiB of VRAM. A driver reporting 1 MiB more must not lose 1 GiB
    // of usable space when it crosses a policy boundary.
    let reserve = [6u64, 10, 14].into_iter().zip(tiers)
        .map(|(threshold, target)| target.saturating_sub((threshold*1024).saturating_sub(mib)))
        .fold(1024, u64::max);
    (pct, reserve)
}

/// Leave space for the OS, model and KV first. Both reuse caches are
/// optional and can otherwise crowd each other out on a busy machine.
fn reuse_limits(hw: &crate::hardware::HardwareProfile, host_minimum: u64) -> (Option<u32>, Option<u64>) {
    const MIB: u64 = 1 << 20;
    const GIB: u64 = 1 << 30;
    let Some(total) = hw.total_ram_bytes else { return (None, None) };
    let mut checkpoints = (total >= 32 * GIB).then_some(64);
    let mut cache = if total >= 48 * GIB {
        Some(16_384)
    } else if total >= 24 * GIB {
        Some(8_192)
    } else { None };
    if let Some(available) = hw.available_ram_bytes {
        let reserve = if total >= 16 * GIB { 4 * GIB } else { 2 * GIB };
        let spare = available.min(total).saturating_sub(host_minimum).saturating_sub(reserve);
        if spare < 8 * GIB {
            checkpoints = Some(if spare < GIB { 1 } else if spare < 4 * GIB { 8 } else { 32 });
        }
        let limit_mib = (spare / (2 * MIB)).max(1);
        if limit_mib < cache.unwrap_or(8192) {
            cache = Some(limit_mib);
        }
    }
    (checkpoints, cache)
}

/// Speed affects launch only via the window and cache formats. Compare under
/// the same hardware snapshot, never by measuring free VRAM with the model loaded.
pub(super) fn speed_is_live_only(
    header: Option<&crate::registry::GgufHeader>, bytes: u64,
    hw: &crate::hardware::HardwareProfile, request: TuningRequest<'_>, plan: &LlamaTuningPlan,
) -> bool {
    let other = if request.speed_profile == "turbo" { "balanced" } else { "turbo" };
    context_and_cache(header, bytes, hw, plan.fit_target_mib, &TuningRequest { speed_profile: other, ..request })
        == (plan.context, plan.cache_type_k.as_str(), plan.cache_type_v.as_str())
}

/// Preview and launch resolve the window and cache together, then compute
/// expert placement once. Learning can affect placement only.
pub(super) fn plan_for_model(
    header: Option<&crate::registry::GgufHeader>,
    model_total_bytes: u64,
    hw: &crate::hardware::HardwareProfile,
    vulkan: Option<&crate::hardware::VulkanDevice>,
    request: TuningRequest<'_>,
    learned: impl FnOnce((u64, &str)) -> u32,
) -> LlamaTuningPlan {
    const GIB: u64 = 1024 * 1024 * 1024;
    const MIB: u64 = 1024 * 1024;
    let arch = header.and_then(|h| h.architecture.as_deref()).unwrap_or("");
    let is_qwen4 = arch == "qwen4exp" || arch == "qwen4exp_ple";
    let vram = hw.max_vram_bytes().unwrap_or(0);
    let has_discrete_gpu = hw.primary_gpu().is_some_and(|g| !g.integrated && g.vram_bytes >= 4 * GIB);

    let mut override_tensors = Vec::new();
    if is_qwen4 {
        // Qwen4-35B-A3B embeds a 10.73 GiB sparse per-layer n-gram table
        // (`per_layer_token_embd.weight`); keeping it on CPU saves 67% of a
        // 16 GiB card with zero compute loss.
        override_tensors.push("per_layer_token_embd\\.weight=CPU".to_string());
    }

    let (safe_vram_pct, policy_reserve_mib) = vram_allocation_policy(vram, request.guardrail_mode);
    let fit_target_mib: Option<u64> = if has_discrete_gpu {
        Some(policy_reserve_mib)
    } else {
        None
    };

    let reserve_bytes = fit_target_mib.unwrap_or(2048u64).saturating_mul(MIB);
    // Quantized V cache (`-ctv q8_0` / `q4_0`) requires Flash Attention (`-fa on`)
    // in llama.cpp. Enable `-fa on` on discrete GPUs (`q4_0/q4_0` in Turbo mode
    // to free VRAM for more GPU layers, `q8_0/q8_0` otherwise), and fall back
    // safely to `-fa auto` + `q8_0/f16` on CPU/iGPU. Honor `DisableQuantization` -> `f16/f16`.
    let flash_attn = if has_discrete_gpu {
        Some("on".to_string())
    } else {
        Some("auto".to_string())
    };
    let (context, cache_type_k, cache_type_v) =
        context_and_cache(header, model_total_bytes, hw, fit_target_mib, &request);

    let kv_format = if cache_type_v != cache_type_k { "q8_0/f16" } else { cache_type_k };
    let kv_bytes = header.and_then(|h| kv_cost(h, kv_format))
        .map_or(0, |cost| cost.bytes(context));
    let usable = if has_discrete_gpu { vram.saturating_sub(reserve_bytes) } else { 0 };
    let host_minimum = model_total_bytes.saturating_add(kv_bytes).saturating_sub(usable);
    let partial_cpu_offload = !override_tensors.is_empty() || (has_discrete_gpu && host_minimum > 0);
    let load_mode = partial_cpu_offload.then(|| "none".to_string());
    let is_legacy_gpu = hw
        .primary_gpu()
        .is_some_and(|g| crate::hardware::is_legacy_gpu_architecture(&g.name));
    let ubatch_size = if has_discrete_gpu && !is_legacy_gpu {
        if vram >= 22 * GIB {
            Some(2048)
        } else if vram >= 12 * GIB {
            Some(1024)
        } else {
            None
        }
    } else {
        None
    };
    // Prompt lookup is enabled only on the previously qualified dense path.
    let has_swa = header.is_some_and(|h| !h.sliding_window_pattern.is_empty());
    let spec_type = if has_discrete_gpu && !is_legacy_gpu && !is_qwen4 && !has_swa && header.is_some() {
        Some("ngram-mod".to_string())
    } else {
        None
    };

    let can_learn = is_qwen4 && has_discrete_gpu && request.guardrail_mode != "off";
    let (n_cpu_moe, auto_tuned, pinned_weights) = if is_qwen4 && has_discrete_gpu {
        let policy_budget = (vram.saturating_mul(safe_vram_pct) / 100)
            .min(vram.saturating_sub(reserve_bytes));
        let extra = if can_learn { learned((context, cache_type_k)) } else { 0 };
        // Most desktop usage is already included in the policy reserve.
        // Leave the same 1 GiB driver floor as the most permissive policy.
        let live_budget = request.dedicated_in_use
            .filter(|&used| can_learn && used <= vram)
            .map(|used| (vram - used).saturating_sub(GIB));
        cpu_expert_blocks(header, model_total_bytes, context, cache_type_k, policy_budget, extra, live_budget)
    } else {
        (None, false, 0)
    };
    // Both estimates cover the same model. Pinned weights already count
    // towards the spill required by weights + KV exceeding usable VRAM.
    let host_charge = if has_discrete_gpu && !is_qwen4 && host_minimum > 0
        && request.model_requested.is_none() && request.global_default.is_none()
        && kv_bytes > model_total_bytes / 3
    {
        // A host-backed window displaced more than the ordinary split.
        // Charge its entire fallback footprint before granting reuse space.
        model_total_bytes.saturating_add(kv_bytes)
    } else {
        host_minimum.max(pinned_weights)
    };
    let (ctx_checkpoints, cache_ram_mib) = reuse_limits(hw, host_charge);
    let no_host = !cfg!(target_os = "macos")
        && has_discrete_gpu
        && (n_cpu_moe.is_some() || (!is_qwen4 && partial_cpu_offload));

    LlamaTuningPlan {
        context,
        device: vulkan.map(|v| v.id.clone()),
        flash_attn,
        cache_type_k: cache_type_k.into(),
        cache_type_v: cache_type_v.into(),
        fit_target_mib,
        load_mode,
        cache_reuse: 256,
        no_reasoning_preserve: true,
        reasoning_budget: 2048,
        override_tensors,
        n_cpu_moe,
        auto_tuned,
        can_learn,
        no_host,
        ctx_checkpoints,
        ubatch_size,
        cache_ram_mib,
        spec_type,
        // Leave 1 physical core free on 6+ core desktops so Windows, Vulkan
        // command submission, and foreground apps cannot cause OpenMP barrier
        // stalls on CPU_REPACK layers.
        threads: if hw.physical_cpu_count >= 6 {
            (hw.physical_cpu_count - 1).clamp(1, 32)
        } else {
            hw.physical_cpu_count.clamp(1, 32)
        },
    }
}

/// Shared bytes are a pressure signal, not proof of eviction. The Windows
/// observer requires two samples from the same resident process.
pub(super) const SPILL_THRESHOLD_BYTES: u64 = 400 * 1024 * 1024;

/// Shared memory alone also covers normal allocations. Learn only when
/// dedicated space is nearly exhausted too. A separate low watermark lets
/// temporary pressure unwind on subsequent clean starts, one block at a time.
pub(super) fn pressure_direction(shared: u64, used: u64, capacity: u64) -> i8 {
    if used == 0 || used > capacity { return 0; }
    let remaining = capacity - used;
    if shared > SPILL_THRESHOLD_BYTES && remaining < capacity / 10 {
        1
    } else if shared < SPILL_THRESHOLD_BYTES / 2 && remaining > capacity / 5 {
        -1
    } else {
        0
    }
}

pub(super) fn tuning_identity(gpu: &crate::hardware::GpuAdapter, descriptor: &str,
    cache: &str, mode: &str) -> String {
    json!(["v2",gpu.name,gpu.driver_version,gpu.vram_bytes,descriptor,cache,mode]).to_string()
}

pub(crate) fn device_tuning_cache_key(gpu_name: &str, model_sha256: &str, context: u64) -> String {
    format!("{}|{}|{}", gpu_name.trim(), model_sha256.trim(), context)
}

pub(crate) fn read_learned_extra_cpu_moe(
    engine_root: &std::path::Path,
    gpu_name: &str,
    model_sha256: &str,
    context: u64,
) -> u32 {
    let path = engine_root.join("logs").join("device-tuning-cache.json");
    let Ok(text) = std::fs::read_to_string(path) else {
        return 0;
    };
    let Ok(doc) = serde_json::from_str::<Value>(&text) else {
        return 0;
    };
    let key = device_tuning_cache_key(gpu_name, model_sha256, context);
    doc.get("entries")
        .and_then(|e| e.get(&key))
        .and_then(|entry| entry.get("extraCpuMoe"))
        .and_then(Value::as_u64)
        .map(|n| n.min(12) as u32)
        .unwrap_or(0)
}

/// Publish only a change in the offset. Neutral samples and cold clean starts
/// never create entries. Old cache keys remain readable but are not inherited
/// by a different runtime, device, driver or precision.
pub(crate) fn record_observed_vram_spill(
    engine_root: &std::path::Path,
    gpu_name: &str,
    model_sha256: &str,
    context: u64,
    dedicated_bytes: u64,
    shared_bytes: u64,
    direction: i8,
) -> bool {
    if gpu_name.trim().is_empty() || model_sha256.trim().is_empty() || dedicated_bytes == 0 ||
        !matches!(direction, -1 | 1) || (direction > 0 && shared_bytes <= SPILL_THRESHOLD_BYTES)
        || (direction < 0 && (shared_bytes >= SPILL_THRESHOLD_BYTES / 2 ||
            read_learned_extra_cpu_moe(engine_root, gpu_name, model_sha256, context) == 0)) {
        return false;
    }
    let logs_dir = engine_root.join("logs");
    if std::fs::create_dir_all(&logs_dir).is_err() {
        return false;
    }
    // Serialize the entire read/modify/publish cycle, even across engine
    // processes. Lock a stable sibling because publication replaces the file.
    let Ok(lock) = codevalanche_fs_journal::atomic::open_lock_file(&logs_dir.join("device-tuning-cache.lock")) else {
        return false;
    };
    let started = std::time::Instant::now();
    loop {
        match lock.try_lock() {
            Ok(()) => break,
            Err(std::fs::TryLockError::WouldBlock) if started.elapsed() < std::time::Duration::from_secs(2) => {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(_) => return false,
        }
    }
    let path = logs_dir.join("device-tuning-cache.json");
    let mut doc = match std::fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(value) if value["entries"].is_object() => value,
            _ => return false,
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound =>
            json!({"format": "codevalanche-device-tuning-cache/v1", "entries": {}}),
        Err(_) => return false,
    };
    let key = device_tuning_cache_key(gpu_name, model_sha256, context);
    let current = doc["entries"]
        .get(&key)
        .and_then(|e| e.get("extraCpuMoe"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let next = if direction < 0 { current.min(12).saturating_sub(1) } else { current.saturating_add(2).min(12) };
    if current == next { return false; }
    doc["entries"][key] = json!({
        "extraCpuMoe": next,
        "lastDedicatedBytes": dedicated_bytes,
        "lastSharedBytes": shared_bytes,
    });
    let Ok(bytes) = serde_json::to_vec_pretty(&doc) else { return false };
    codevalanche_fs_journal::atomic::replace_file(&path, &bytes).is_ok()
}

fn cpu_expert_blocks(
    header: Option<&crate::registry::GgufHeader>,
    model_total_bytes: u64,
    context: u64,
    cache_type_k: &str,
    safe_dedicated_vram: u64,
    learned_extra_cpu_moe: u32,
    live_budget: Option<u64>,
) -> (Option<u32>, bool, u64) {
    const MIB: u64 = 1024 * 1024;
    let blocks = header.and_then(|h| h.block_count).unwrap_or(40).clamp(1, 256);
    let gpu_eligible = qwen_gpu_weights(model_total_bytes);
    let table = model_total_bytes.saturating_sub(gpu_eligible);
    let moe_total = gpu_eligible.saturating_sub(2_500 * MIB);
    if moe_total == 0 {
        return (None, false, table);
    }
    let kv_bytes = header
        .and_then(|h| kv_cost(h, cache_type_k))
        .map(|cost| cost.bytes(context).saturating_mul(125) / 100)
        .unwrap_or_else(|| (context / 65_536).max(1).saturating_mul(850 * MIB));
    let compute_and_rs = if context > 65_536 { 380 * MIB } else { 300 * MIB };
    let dense_and_kv_base = (2_550 * MIB)
        .saturating_add(kv_bytes)
        .saturating_add(compute_and_rs);
    let moe_per_block = moe_total.div_ceil(blocks);
    let required_cpu = |budget: u64| {
        let gpu_blocks = budget.saturating_sub(dense_and_kv_base) / moe_per_block;
        blocks.saturating_sub(gpu_blocks)
    };
    let base = required_cpu(safe_dedicated_vram);
    // Learned pressure and current pressure can describe the same shortage.
    // Take the larger correction. Adding them would strand useful GPU layers.
    let learned = (base + u64::from(learned_extra_cpu_moe)).min(blocks);
    let total = learned.max(live_budget.map_or(0, required_cpu));
    let cpu_experts = moe_per_block.saturating_mul(total).min(moe_total);
    ((total > 0).then_some(total as u32), total > base, table + cpu_experts)
}

pub(super) fn resolve_host_port() -> u16 {
    match super::configured_environment::var("CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT") {
        Ok(raw) => match raw.trim().parse::<u32>() {
            Ok(parsed) if (1..=65535).contains(&parsed) => parsed as u16,
            _ => 11541,
        },
        Err(_) => 11541,
    }
}

pub(super) fn read_env(name: &str) -> Option<String> {
    super::configured_environment::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

#[cfg(test)]
#[path = "planning_window_tests.rs"]
mod default_window_tests;

#[cfg(test)]
mod tuning_save {
    use super::{pressure_direction, tuning_identity, read_learned_extra_cpu_moe, record_observed_vram_spill};
    use std::{fs, path::Path};

    fn save(root: &Path, model: &str) -> bool {
        record_observed_vram_spill(root, "fixture", model, 65536, 1, 512 * 1024 * 1024, 1)
    }

    #[test]
    fn pressure_is_reversible_and_cannot_follow_a_driver_runtime_or_precision_change() {
        let g = 1u64 << 30;
        assert_eq!(pressure_direction(g, 7*g, 16*g), 0);
        assert_eq!(pressure_direction(g, 15*g, 16*g), 1);
        assert_eq!(pressure_direction(0, 7*g, 16*g), -1);
        assert_eq!(pressure_direction(0, 0, 16*g), 0);
        let mut gpu = crate::hardware::GpuAdapter {name:"synthetic".into(), driver_version:None, vram_bytes:16*g, integrated:false};
        let id = tuning_identity(&gpu,"r1","q8_0","balanced");
        assert_ne!(id, tuning_identity(&gpu,"r2","q8_0","balanced"));
        assert_ne!(id, tuning_identity(&gpu,"r1","q4_0","balanced"));
        gpu.driver_version=Some("2".into());
        assert_ne!(id, tuning_identity(&gpu,"r1","q8_0","balanced"));
        let root = std::env::temp_dir().join(format!("tuning-recovery-{}", std::process::id()));
        assert!(save(&root, "model"));
        for expected in [1,0] {
            assert!(record_observed_vram_spill(&root, "fixture", "model", 65536, 7*g, 0, -1));
            assert_eq!(read_learned_extra_cpu_moe(&root, "fixture", "model", 65536), expected);
        }
        assert!(!record_observed_vram_spill(&root, "fixture", "model", 65536, 7*g, 0, -1));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_observations_keep_every_model_and_increment() {
        let root = std::env::temp_dir().join(format!("tuning-many-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let start = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            for i in 0..8 {
                let (root, start) = (&root, &start);
                scope.spawn(move || {
                    start.wait();
                    assert!(save(root, if i < 4 { "first" } else { "second" }));
                });
            }
        });
        for model in ["first", "second"] {
            assert_eq!(read_learned_extra_cpu_moe(&root, "fixture", model, 65536), 8);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_observation_does_not_replace_an_unreadable_document_or_report_success() {
        let root = std::env::temp_dir().join(format!("tuning-invalid-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        fs::create_dir(root.join("logs")).unwrap();
        let path = root.join("logs/device-tuning-cache.json");
        fs::write(&path, b"unfinished").unwrap();
        let saved = save(&root, "first");
        assert_eq!(fs::read(&path).unwrap(), b"unfinished");
        assert!(!saved);
        fs::remove_dir_all(root).unwrap();
    }
}
