use super::{plan_for_model, TuningRequest};
use crate::runtime_settings::ModelKvCachePreference;

fn defaults() -> TuningRequest<'static> {
    TuningRequest {
        model_requested: None,
        global_default: None,
        kv_pref: ModelKvCachePreference::Automatic,
        guardrail_mode: "relaxed",
        dedicated_in_use: None,
        speed_profile: "balanced",
    }
}

#[test]
fn a_start_without_a_saved_window_asks_for_64k_within_the_model_ceiling() {
    assert_eq!(super::context_for_header_with_budget(None, None, None, None, "q8_0"), 65_536);
    assert_eq!(super::context_for_header_with_budget(None, Some(16_384), None, None, "q8_0"), 16_384, "a saved window wins");
}

#[test]
fn global_default_context_tokens_is_honored_and_clamped_to_memory_budget() {
    assert_eq!(
        super::context_for_header_with_budget(None, None, Some(131_072), None, "q8_0"),
        131_072,
        "global defaultContextTokens applies when model setting is absent"
    );
    assert_eq!(
        super::context_for_header_with_budget(None, Some(32_768), Some(131_072), None, "q8_0"),
        32_768,
        "explicit per-model setting wins over global defaultContextTokens"
    );
    // Qwen4 hybrid: 40 blocks -> 10 full-attention layers, 2 KV heads, 256+256 dims -> ~7.17 KiB/token.
    let qwen4 = crate::registry::GgufHeader {
        architecture: Some("qwen4exp".into()),
        block_count: Some(40),
        context_length: Some(1_048_576),
        head_count_kv: Some(2),
        key_length: Some(256),
        value_length: Some(256),
        ..Default::default()
    };
    let qwen4_cap = super::memory_context_ceiling_for_header_and_cache(&qwen4, 4 * 1024 * 1024 * 1024, "q8_0").unwrap();
    assert!(qwen4_cap >= 131_072, "Qwen4 hybrid easily fits 128K in 4 GiB KV budget (got {qwen4_cap})");
    // Dense 40-layer model with 8 KV heads, 128+128 dims -> ~115 KiB/token.
    // In a 512 MiB KV budget it must clamp well below 131,072!
    let dense = crate::registry::GgufHeader {
        architecture: Some("llama".into()),
        block_count: Some(40),
        context_length: Some(131_072),
        head_count_kv: Some(8),
        key_length: Some(128),
        value_length: Some(128),
        ..Default::default()
    };
    let dense_cap = super::memory_context_ceiling_for_header_and_cache(&dense, 512 * 1024 * 1024, "q8_0").unwrap();
    assert!(dense_cap <= 8_192, "dense model must clamp to fit 512 MiB KV budget (got {dense_cap})");
}

#[test]
fn plan_llama_tuning_selects_qwen4_ple_cpu_override_and_wddm_fit_target_on_16gb_gpu() {
    let gib = 1024u64 * 1024 * 1024;
    let hw = crate::hardware::HardwareProfile {
        total_ram_bytes: Some(64 * gib),
        available_ram_bytes: Some(32 * gib),
        logical_cpu_count: 16,
        physical_cpu_count: 8,
        gpus: vec![crate::hardware::GpuAdapter {
            name: "AMD Radeon RX 7800 XT".into(),
            driver_version: None,
            vram_bytes: 16 * gib,
            integrated: false,
        }],
        primary_gpu_index: Some(0),
        gpu_probe_status: "observed",
        gpu_vram_source: Some("driver_registry"),
    };
    let vulkan = crate::hardware::VulkanDevice {
        id: "Vulkan0".into(),
        name: "AMD Radeon RX 7800 XT".into(),
        total_mib: 16368,
        free_mib: 15000,
    };
    let qwen4 = crate::registry::GgufHeader {
        architecture: Some("qwen4exp".into()),
        block_count: Some(40),
        ..Default::default()
    };
    let plan = plan_for_model(Some(&qwen4), 31 * gib, &hw, Some(&vulkan), defaults(), |_| 0);
    assert_eq!(plan.device.as_deref(), Some("Vulkan0"));
    assert_eq!(plan.flash_attn.as_deref(), Some("on"));
    assert_eq!(plan.cache_type_k, "q8_0");
    assert_eq!(plan.cache_type_v, "q8_0");
    assert_eq!(plan.fit_target_mib, Some(2560));
    assert_eq!(plan.load_mode.as_deref(), Some("none"));
    assert_eq!(plan.cache_reuse, 256);
    assert!(plan.no_reasoning_preserve);
    assert_eq!(plan.reasoning_budget, 2048);
    // The table and 21 CPU expert blocks leave less than 8 GiB
    // after the OS reserve. The macOS policy fits one more block on GPU.
    assert_eq!(plan.ctx_checkpoints, Some(if cfg!(target_os = "macos") { 64 } else { 32 }));
    assert_eq!(plan.ubatch_size, Some(1024));
    assert_eq!(plan.override_tensors, vec!["per_layer_token_embd\\.weight=CPU"]);
    assert!(plan.n_cpu_moe.is_some_and(|n| (18..=24).contains(&n)), "16 GB GPU (relaxed default ~76% VRAM) should place ~20 MoE blocks on GPU and ~20 on CPU_REPACK (got {:?})", plan.n_cpu_moe);
    assert!(plan.no_host, "partial offload on discrete GPU should use --no-host for CPU_REPACK");
    assert_eq!(plan.threads, 7);

    // Scaling context from 64K -> 128K automatically switches KV cache to q4_0 so 128K keeps nearly as many GPU layers without WDDM eviction!
    let qwen4_full = crate::registry::GgufHeader {
        architecture: Some("qwen4exp".into()),
        block_count: Some(40),
        head_count_kv: Some(2),
        key_length: Some(256),
        value_length: Some(256),
        ..Default::default()
    };
    let plan_64k = plan_for_model(Some(&qwen4_full), 31 * gib, &hw, None,
        TuningRequest { model_requested: Some(65_536), ..defaults() }, |_| 0);
    assert_eq!(plan_64k.cache_type_k, "q8_0");
    let plan_128k = plan_for_model(Some(&qwen4_full), 31 * gib, &hw, None,
        TuningRequest { model_requested: Some(131_072), ..defaults() }, |_| 0);
    assert_eq!(plan_128k.cache_type_k, "q4_0", "128K+ context should switch automatic KV cache to q4_0");
    assert_eq!(plan_128k.cache_type_v, "q4_0");
    let plan_256k = plan_for_model(Some(&qwen4_full), 31 * gib, &hw, None,
        TuningRequest { model_requested: Some(262_144), ..defaults() }, |_| 0);
    assert!(
        plan_256k.n_cpu_moe.unwrap() > plan_128k.n_cpu_moe.unwrap(),
        "256K context must offload more MoE blocks to CPU than 128K (128K={:?}, 256K={:?})",
        plan_128k.n_cpu_moe,
        plan_256k.n_cpu_moe
    );

    let small_llama = crate::registry::GgufHeader {
        architecture: Some("llama".into()),
        block_count: Some(32),
        ..Default::default()
    };
    let small = plan_for_model(Some(&small_llama), 4 * gib, &hw, Some(&vulkan), defaults(), |_| 0);
    assert!(small.override_tensors.is_empty());
    assert_eq!(small.n_cpu_moe, None);
    assert!(!small.no_host);
    assert_eq!(small.load_mode, None, "small model fitting fully in VRAM keeps default mmap");
}

#[test]
fn dense_auto_recovers_the_partial_window_only_with_measured_host_backing() {
    const G: u64 = 1 << 30;
    const M: u64 = 1 << 20;
    let h = crate::registry::GgufHeader {
        architecture: Some("llama".into()), block_count: Some(32),
        head_count_kv: Some(8), key_length: Some(128), value_length: Some(128),
        context_length: Some(131_072), ..Default::default()
    };
    let mut hw = crate::hardware::HardwareProfile {
        total_ram_bytes: Some(32 * G), available_ram_bytes: Some(16 * G),
        logical_cpu_count: 8, physical_cpu_count: 4, gpus: vec![crate::hardware::GpuAdapter {
            name: "Synthetic".into(), driver_version: None, vram_bytes: 4 * G, integrated: false,
        }], primary_gpu_index: Some(0), gpu_probe_status: "observed", gpu_vram_source: None,
    };
    let request = TuningRequest { guardrail_mode: "strict", ..defaults() };
    let run = |hw: &crate::hardware::HardwareProfile, req| {
        plan_for_model(Some(&h), 3 * G, hw, None, req, |_| 0)
    };
    assert!(crate::hardware::enforce_load_guardrail("strict", None, 3 * G, &hw).is_ok());
    assert!(crate::hardware::enforce_load_guardrail("strict", None, 3 * G + 1, &hw).is_err());
    let plan = run(&hw, request);
    assert_eq!(plan.fit_target_mib, Some(1024));
    assert_eq!(plan.cache_type_k, "q8_0");
    assert_eq!(plan.context, 22_528);
    let cost = super::kv_cost(&h, "q8_0").unwrap();
    assert_eq!(cost.bytes(1), 91_751);
    assert!(cost.bytes(plan.context) <= 2 * G && cost.bytes(plan.context + 1024) > 2 * G);
    let backing = 3 * G + cost.bytes(plan.context);
    assert_eq!((plan.ctx_checkpoints, plan.cache_ram_mib), super::reuse_limits(&hw, backing));
    assert!(backing + 2 * plan.cache_ram_mib.unwrap() * M + 4 * G <= 16 * G);
    let mut last = plan.context;
    for mib in [4097, 4608, 5120, 5632, 6144, 8192, 16384, 49152] {
        hw.gpus[0].vram_bytes = mib * M;
        let current = run(&hw, request).context;
        assert!(current >= last);
        last = current;
    }
    hw.gpus[0].vram_bytes = 4 * G;
    for (available, expected) in [
        (None, 11_264), (Some(0), 11_264), (Some(9 * G), 11_264),
        (Some(10 * G), 17_408), (Some(11 * G), 22_528), (Some(16 * G), 22_528),
    ] {
        hw.available_ram_bytes = available;
        let auto = run(&hw, request);
        assert_eq!(auto.context, expected);
        for manual in [
            TuningRequest { model_requested: Some(65_536), ..request },
            TuningRequest { global_default: Some(65_536), ..request },
        ] {
            assert_eq!(run(&hw, manual).context, 65_536);
        }
        eprintln!("dense 3 GiB / strict 4 GiB VRAM / 32 GiB RAM / available {available:?}: auto {}, manual 65536", auto.context);
    }
}

#[test]
fn reuse_counts_pinned_table_and_experts_once_even_when_the_gpu_could_fit_everything() {
    const G: u64 = 1 << 30;
    let mut hw = crate::hardware::HardwareProfile {
        total_ram_bytes: Some(32 * G), available_ram_bytes: Some(12 * G),
        logical_cpu_count: 8, physical_cpu_count: 4, gpus: vec![crate::hardware::GpuAdapter {
            name: "Synthetic".into(), driver_version: None, vram_bytes: 48 * G, integrated: false,
        }], primary_gpu_index: Some(0), gpu_probe_status: "observed", gpu_vram_source: None,
    };
    let h = crate::registry::GgufHeader {
        architecture: Some("qwen4exp_ple".into()), block_count: Some(40), head_count_kv: Some(2),
        key_length: Some(256), value_length: Some(256), ..Default::default()
    };
    let request = TuningRequest { model_requested: Some(131_072), ..defaults() };
    let run = |hw: &crate::hardware::HardwareProfile, learned| {
        plan_for_model(Some(&h), 31 * G, hw, None, request, |_| learned)
    };
    let tight = run(&hw, 0);
    assert_eq!(tight.context, 131_072);
    assert_eq!(tight.n_cpu_moe, None);
    assert_eq!((tight.ctx_checkpoints, tight.cache_ram_mib), (Some(1), Some(1)));
    hw.available_ram_bytes = Some(24 * G);
    let roomy = run(&hw, 0);
    let pinned = 31 * G - super::qwen_gpu_weights(31 * G);
    assert_eq!((roomy.ctx_checkpoints, roomy.cache_ram_mib), super::reuse_limits(&hw, pinned));
    let extra = run(&hw, 4);
    assert_eq!(extra.n_cpu_moe, Some(4));
    assert_eq!(extra.context, roomy.context);
    assert!(extra.cache_ram_mib < roomy.cache_ram_mib);
    // At this capacity the CPU minimum and the pinned table overlap.
    // Subtracting both would unnecessarily collapse the cache.
    hw.gpus[0].vram_bytes = 24 * G;
    let partial = run(&hw, 0);
    let each = (31 * G - pinned - (2500 << 20)).div_ceil(40);
    let placed = pinned + each * u64::from(partial.n_cpu_moe.unwrap());
    assert_eq!((partial.ctx_checkpoints, partial.cache_ram_mib), super::reuse_limits(&hw, placed));
    assert_eq!(partial.context, 131_072);
}

#[test]
fn driver_reported_capacity_cannot_drop_usable_vram_at_tier_boundaries() {
    for mode in ["strict", "balanced", "custom", "relaxed", "off"] {
        let mut last = 0;
        for mib in 4096u64..=24576 {
            let (pct, reserve) = super::vram_allocation_policy(mib << 20, mode);
            let usable = mib.saturating_sub(reserve);
            assert!(usable >= last, "{mode} {mib} MiB at {pct}%");
            last = usable;
        }
    }
}

#[test]
fn auto_window_never_shrinks_as_gpu_capacity_grows_for_supported_profiles() {
    use crate::hardware::{GpuAdapter, HardwareProfile, enforce_load_guardrail};
    use crate::registry::GgufHeader;
    const G: u64 = 1 << 30;
    let dense = GgufHeader { architecture: Some("llama".into()), block_count: Some(32),
        head_count_kv: Some(8), key_length: Some(128), value_length: Some(128),
        context_length: Some(131072), ..Default::default() };
    let hybrid = GgufHeader { architecture: Some("qwen4exp".into()), block_count: Some(40),
        head_count_kv: Some(2), key_length: Some(256), value_length: Some(256),
        context_length: Some(262144), ..Default::default() };
    let mixed = GgufHeader { architecture: Some("gemma4".into()), block_count: Some(30),
        head_count_kv_per_layer: [8,8,8,8,8,2].repeat(5), key_length: Some(512), value_length: Some(512),
        key_length_swa: Some(256), value_length_swa: Some(256), sliding_window: Some(1024),
        sliding_window_pattern: [true,true,true,true,true,false].repeat(5),
        context_length: Some(131072), ..Default::default() };
    let mut hw = HardwareProfile {
        total_ram_bytes: Some(32 * G), available_ram_bytes: Some(16 * G),
        logical_cpu_count: 8, physical_cpu_count: 4, gpus: vec![GpuAdapter {
            name: "Synthetic".into(), driver_version: None, vram_bytes: 8 * G, integrated: false,
        }], primary_gpu_index: Some(0), gpu_probe_status: "observed", gpu_vram_source: None,
    };
    let mut counts = (0,0,0);
    for header in [&dense, &hybrid, &mixed] {
        for weight in [3,5,8,12,16,24,32] {
            for ram in [8,16,24,32,48,64,96,128] {
                hw.total_ram_bytes = Some(ram * G);
                hw.available_ram_bytes = Some(ram * G / 2);
                for mode in ["strict", "balanced", "relaxed"] {
                    for speed in ["balanced", "turbo"] {
                        for kv_pref in [ModelKvCachePreference::Automatic, ModelKvCachePreference::DisableQuantization] {
                            let mut previous = None;
                            for vram in [4,6,8,10,12,16,20,24,32,48] {
                                hw.gpus[0].vram_bytes = vram * G;
                                counts.0 += 1;
                                if enforce_load_guardrail(mode, None, weight * G, &hw).is_err() {
                                    previous = None;
                                    continue;
                                }
                                counts.1 += 1;
                                let plan = plan_for_model(Some(header), weight * G, &hw, None, TuningRequest {
                                    speed_profile: speed, guardrail_mode: mode, kv_pref, ..defaults()
                                }, |_| 0);
                                assert!(plan.context <= 65536);
                                if kv_pref == ModelKvCachePreference::DisableQuantization {
                                    assert_eq!(plan.cache_type_k, "f16");
                                }
                                if let Some(lower) = previous {
                                    counts.2 += 1;
                                    assert!(plan.context >= lower, "{mode} {weight} GiB on {vram} GiB, {lower} -> {}", plan.context);
                                }
                                previous = Some(plan.context);
                            }
                        }
                    }
                }
            }
        }
    }
    assert_eq!(counts, (20160,16140,14124));
    eprintln!("automatic grid: {} profiles, {} admitted, {} ordered pairs, zero regressions", counts.0, counts.1, counts.2);
    hw.total_ram_bytes = Some(32 * G);
    hw.available_ram_bytes = Some(16 * G);
    for vram in [8,10,12,16] {
        hw.gpus[0].vram_bytes = vram * G;
        let p = plan_for_model(Some(&dense), 8 * G, &hw, None, defaults(), |_| 0);
        eprintln!("dense 8GiB on {vram}GiB -> {} tokens ({})", p.context, p.cache_type_k);
        assert!(p.context >= 30720);
    }
    let auto = plan_for_model(Some(&dense), 8 * G, &hw, None, defaults(), |_| 0);
    assert!(!super::speed_is_live_only(Some(&dense), 8*G, &hw, defaults(), &auto));
    let full = TuningRequest { global_default: Some(131072), ..defaults() };
    let warm = plan_for_model(Some(&dense), 8*G, &hw, None, full, |_| 0);
    assert!(super::speed_is_live_only(Some(&dense), 8*G, &hw, full, &warm));
    // High-memory cards should not be capped by RAM/4 when the entire
    // model AND cache fit on the dedicated card within policy limits.
    // Hold the window fixed to isolate changes in expert placement.
    hw.total_ram_bytes = Some(16 * G);
    hw.available_ram_bytes = Some(12 * G);
    let precise = TuningRequest { kv_pref: ModelKvCachePreference::DisableQuantization, ..full };
    let mut last = (0, u32::MAX);
    let mut high_pairs = 0;
    for vram in [16,20,24,32,40,48,64,80,96,128,160,192,256] {
        hw.gpus[0].vram_bytes = vram * G;
        let p = plan_for_model(Some(&dense), 8 * G, &hw, None, precise, |_| 0);
        assert_eq!(p.cache_type_k, "f16");
        let experts = plan_for_model(Some(&hybrid), 24 * G, &hw, None, full, |_| 0);
        assert_eq!(experts.context, 131072);
        let cpu = experts.n_cpu_moe.unwrap_or(0);
        assert!(p.context >= last.0 && cpu <= last.1);
        if vram >= 40 { assert_eq!(p.context, 131072); }
        if vram >= 32 { assert_eq!(cpu, 0); }
        eprintln!("high VRAM {vram} GiB: dense requested 131072 f16 -> {}, hybrid CPU blocks -> {cpu}",p.context);
        last = (p.context,cpu);
    }
    for h in [&dense, &hybrid, &mixed] {
        for weight in [8,16,24,32,48,64,96,128] {
            for ram in [16,32,64,128,256] {
                hw.total_ram_bytes = Some(ram * G);
                hw.available_ram_bytes = Some(ram * G / 2);
                for mode in ["strict","balanced","relaxed","off"] {
                    for request in [defaults(),full,precise,TuningRequest { speed_profile:"turbo", ..full }] {
                        let mut prior = None;
                        for vram in [16,20,24,32,40,48,64,80,96,128,160,192,256] {
                            hw.gpus[0].vram_bytes = vram*G;
                            if enforce_load_guardrail(mode, None, weight*G, &hw).is_err() {continue}
                            let current = plan_for_model(Some(h),weight*G,&hw,None,
                                TuningRequest {guardrail_mode:mode,..request}, |_| 0);
                            if let Some((window,blocks)) = prior {
                                high_pairs += 1;
                                assert!(current.context >= window, "{mode} {weight} GiB on {vram} GiB, {window} -> {}",current.context);
                                if current.context == window {
                                    assert!(current.n_cpu_moe.unwrap_or(0) <= blocks,
                                        "{mode} {weight} GiB on {vram} GiB, CPU blocks {blocks} -> {:?}",current.n_cpu_moe);
                                }
                            }
                            prior = Some((current.context,current.n_cpu_moe.unwrap_or(0)));
                        }
                    }
                }
            }
        }
    }
    eprintln!("high-memory grid: 24960 profiles, {high_pairs} admitted pairs, zero shorter contexts or increased CPU blocks at fixed context");
    hw.gpus.clear();
    hw.primary_gpu_index = None;
    let cpu = plan_for_model(Some(&dense), 8*G, &hw, None, defaults(), |_| 0);
    assert!(super::speed_is_live_only(Some(&dense), 8*G, &hw, defaults(), &cpu));
    hw.total_ram_bytes = Some(64 * G);
    hw.available_ram_bytes = Some(3 * G);
    assert_eq!(super::reuse_limits(&hw, 0), (Some(1), Some(1)));
    hw.available_ram_bytes = Some(48 * G);
    assert_eq!(super::reuse_limits(&hw, 0), (Some(64), Some(16384)));
}

#[test]
fn sliding_layers_stop_growing_at_their_window_but_are_not_free() {
    let mut h = crate::registry::GgufHeader {
        block_count: Some(2), head_count_kv_per_layer: vec![8,2],
        key_length: Some(512), value_length: Some(512),
        key_length_swa: Some(256), value_length_swa: Some(256),
        sliding_window_pattern: vec![true,false], sliding_window: Some(1024),
        ..Default::default()
    };
    let a = super::kv_cost(&h,"q8_0").unwrap();
    h.sliding_window = Some(8192);
    let b = super::kv_cost(&h,"q8_0").unwrap();
    assert_eq!(a.bytes(512), b.bytes(512));
    assert!(a.bytes(65536) < b.bytes(65536));
    for n in [512,1024,1025,8192,65536] {
        assert_eq!(a.capacity(a.bytes(n)), n);
        assert_eq!(b.capacity(b.bytes(n)), n);
    }
    h.sliding_window_pattern = vec![true,true];
    let only_local = super::kv_cost(&h,"f16").unwrap();
    assert_eq!(only_local.bytes(8192), only_local.bytes(131072));
    assert_eq!(only_local.capacity(only_local.bytes(8192)), u64::MAX);
}

#[test]
fn automatic_defaults_size_context_and_flags_safely_across_gpu_tiers_and_architectures() {
    let gib = 1024u64 * 1024 * 1024;
    let hw_16g = crate::hardware::HardwareProfile {
        total_ram_bytes: Some(64 * gib),
        available_ram_bytes: Some(40 * gib),
        logical_cpu_count: 16,
        physical_cpu_count: 8,
        gpus: vec![crate::hardware::GpuAdapter {
            name: "AMD Radeon RX 7800 XT".into(),
            driver_version: None,
            vram_bytes: 16 * gib,
            integrated: false,
        }],
        primary_gpu_index: Some(0),
        gpu_probe_status: "observed",
        gpu_vram_source: Some("driver_registry"),
    };
    let hw_8g = crate::hardware::HardwareProfile {
        total_ram_bytes: Some(16 * gib),
        available_ram_bytes: Some(10 * gib),
        logical_cpu_count: 12,
        physical_cpu_count: 6,
        gpus: vec![crate::hardware::GpuAdapter {
            name: "NVIDIA GeForce RTX 4060".into(),
            driver_version: None,
            vram_bytes: 8 * gib,
            integrated: false,
        }],
        primary_gpu_index: Some(0),
        gpu_probe_status: "observed",
        gpu_vram_source: Some("driver_registry"),
    };
    let hw_cpu_only = crate::hardware::HardwareProfile {
        total_ram_bytes: Some(16 * gib),
        available_ram_bytes: Some(10 * gib),
        logical_cpu_count: 8,
        physical_cpu_count: 4,
        gpus: vec![],
        primary_gpu_index: None,
        gpu_probe_status: "unavailable",
        gpu_vram_source: None,
    };

    // 1. Qwen4-35B hybrid on 16 GB GPU + 64 GB RAM -> full 64K
    let qwen4 = crate::registry::GgufHeader {
        architecture: Some("qwen4exp".into()),
        block_count: Some(40),
        context_length: Some(262_144),
        head_count_kv: Some(2),
        key_length: Some(256),
        value_length: Some(256),
        ..Default::default()
    };
    let qwen4_plan = plan_for_model(Some(&qwen4), 31 * gib, &hw_16g, None, defaults(), |_| 0);
    let qwen4_ctx = qwen4_plan.context;
    assert_eq!(qwen4_ctx, 65_536);

    // 2. Dense 14B (9 GiB) on 16 GB GPU -> clamped to fit remaining 4 GiB VRAM (~29K) instead of spilling 9 GiB KV
    let dense_14b = crate::registry::GgufHeader {
        architecture: Some("qwen2".into()),
        block_count: Some(48),
        context_length: Some(131_072),
        head_count_kv: Some(8),
        key_length: Some(128),
        value_length: Some(128),
        ..Default::default()
    };
    let d14_plan = plan_for_model(Some(&dense_14b), 9 * gib, &hw_16g, None, defaults(), |_| 0);
    let d14_auto = d14_plan.context;
    assert!(
        (24_576..=40_960).contains(&d14_auto),
        "dense 14B on 16 GB GPU should auto-size inside remaining VRAM headroom, got {d14_auto}"
    );
    // Explicit override by user still wins up to RAM safety ceiling
    let d14_manual = plan_for_model(Some(&dense_14b), 9 * gib, &hw_16g, None,
        TuningRequest { model_requested: Some(65_536), ..defaults() }, |_| 0).context;
    assert_eq!(d14_manual, 65_536);

    // 3. Dense 8B (5 GiB) on 8 GB GPU -> fit_target 1536 MiB + ~16K context so it stays 100% in VRAM
    let dense_8b = crate::registry::GgufHeader {
        architecture: Some("llama".into()),
        block_count: Some(32),
        context_length: Some(131_072),
        head_count_kv: Some(8),
        key_length: Some(128),
        value_length: Some(128),
        ..Default::default()
    };
    let d8_plan_8g = plan_for_model(Some(&dense_8b), 5 * gib, &hw_8g, None, defaults(), |_| 0);
    assert_eq!(d8_plan_8g.fit_target_mib, Some(1280));
    assert_eq!(d8_plan_8g.load_mode, None, "5 GiB model fits inside 8 GiB - 1.25 GiB VRAM");
    let d8_ctx_8g = d8_plan_8g.context;
    assert!(
        (12_288..=20_480).contains(&d8_ctx_8g),
        "dense 8B on 8 GB GPU should fit VRAM without spilling, got {d8_ctx_8g}"
    );
    // Same 8B on 16 GB GPU -> full 64K
    let d8_plan_16g = plan_for_model(Some(&dense_8b), 5 * gib, &hw_16g, None, defaults(), |_| 0);
    let d8_ctx_16g = d8_plan_16g.context;
    assert_eq!(d8_ctx_16g, 65_536);

    // At 32 GiB RAM an 8 GiB KV budget fits 128K q4 but not 128K q8.
    let mut constrained = hw_16g.clone();
    constrained.total_ram_bytes = Some(32 * gib);
    let full = TuningRequest { global_default: Some(131_072), ..defaults() };
    let old_ceiling = super::memory_context_ceiling_for_header_and_cache(&dense_8b, 8 * gib, "q8_0").unwrap();
    let big = plan_for_model(Some(&dense_8b), 5 * gib, &constrained, None, full, |_| 0);
    assert!(old_ceiling < 131_072);
    assert_eq!((big.context, big.cache_type_k.as_str()), (131_072, "q4_0"));
    let small = plan_for_model(Some(&dense_8b), 5 * gib, &hw_8g, None,
        TuningRequest { global_default: Some(131_072), ..defaults() }, |_| 0);
    assert_eq!(small.cache_type_k, "q8_0");
    assert_eq!(small.context, super::memory_context_ceiling_for_header_and_cache(&dense_8b, 4 * gib, "q8_0").unwrap());
    let cpu = plan_for_model(Some(&dense_8b), 5 * gib, &hw_cpu_only, None,
        TuningRequest { global_default: Some(131_072), speed_profile: "turbo", ..defaults() }, |_| 0);
    assert_eq!((cpu.cache_type_k.as_str(), cpu.cache_type_v.as_str()), ("q8_0", "f16"));
    assert_eq!(cpu.context, 32_768);
    let asymmetric = crate::registry::GgufHeader {
        key_length: Some(64), value_length: Some(128), ..dense_8b.clone()
    };
    assert_eq!(super::kv_cost(&asymmetric, "q8_0/f16").map(|c| c.bytes(1)), Some(108_135));

    // 4. CPU-only laptop uses FA auto + q8_0/f16 so V-cache never fails without GPU FA
    let cpu_plan = plan_for_model(Some(&dense_8b), 5 * gib, &hw_cpu_only, None, defaults(), |_| 0);
    assert_eq!(cpu_plan.flash_attn.as_deref(), Some("auto"));
    assert_eq!(cpu_plan.cache_type_k, "q8_0");
    assert_eq!(cpu_plan.cache_type_v, "f16");

    // 5. Explicit DisableQuantization switches both K and V to f16
    let f16_plan = plan_for_model(
        Some(&dense_8b),
        5 * gib,
        &hw_16g,
        None,
        TuningRequest { kv_pref: ModelKvCachePreference::DisableQuantization, ..defaults() },
        |_| 0,
    );
    assert_eq!(f16_plan.cache_type_k, "f16");
    assert_eq!(f16_plan.cache_type_v, "f16");
}

#[test]
fn gpu_tiers_scale_from_gtx_1080_to_rtx_5090_with_prompt_lookup_and_wddm_autotuner() {
    let gib = 1024u64 * 1024 * 1024;
    let mib = 1024u64 * 1024;
    let rtx_5090 = crate::hardware::HardwareProfile {
        total_ram_bytes: Some(64 * gib),
        available_ram_bytes: Some(48 * gib),
        logical_cpu_count: 32,
        physical_cpu_count: 16,
        gpus: vec![crate::hardware::GpuAdapter {
            name: "NVIDIA GeForce RTX 5090".into(),
            driver_version: None,
            vram_bytes: 32 * gib,
            integrated: false,
        }],
        primary_gpu_index: Some(0),
        gpu_probe_status: "observed",
        gpu_vram_source: Some("driver_registry"),
    };
    let gtx_1080 = crate::hardware::HardwareProfile {
        total_ram_bytes: Some(16 * gib),
        available_ram_bytes: Some(10 * gib),
        logical_cpu_count: 8,
        physical_cpu_count: 4,
        gpus: vec![crate::hardware::GpuAdapter {
            name: "NVIDIA GeForce GTX 1080".into(),
            driver_version: None,
            vram_bytes: 8 * gib,
            integrated: false,
        }],
        primary_gpu_index: Some(0),
        gpu_probe_status: "observed",
        gpu_vram_source: Some("driver_registry"),
    };
    assert_eq!(rtx_5090.gpu_profile_label(), "enthusiast-24g+");
    assert_eq!(gtx_1080.gpu_profile_label(), "legacy-gpu");

    let qwen4 = crate::registry::GgufHeader {
        architecture: Some("qwen4exp".into()),
        block_count: Some(40),
        head_count_kv: Some(2),
        key_length: Some(256),
        value_length: Some(256),
        ..Default::default()
    };
    let plan_5090 = plan_for_model(Some(&qwen4), 31 * gib, &rtx_5090, None,
        TuningRequest { model_requested: Some(131_072), ..defaults() }, |_| 0);
    assert_eq!(plan_5090.n_cpu_moe, None, "RTX 5090 32 GB fits Qwen4 non-PLE weights + 128K KV 100% on GPU");
    assert_eq!(plan_5090.ubatch_size, Some(2048));
    assert_eq!(plan_5090.cache_ram_mib, Some(16_384));
    assert_eq!(plan_5090.spec_type, None, "hybrid recurrent models skip ngram-mod");

    // Dense coding model on modern discrete GPU enables self-speculative ngram-mod prompt lookup
    let dense_14b = crate::registry::GgufHeader {
        architecture: Some("qwen2".into()),
        block_count: Some(48),
        ..Default::default()
    };
    let dense_5090 = plan_for_model(Some(&dense_14b), 9 * gib, &rtx_5090, None, defaults(), |_| 0);
    assert_eq!(dense_5090.spec_type.as_deref(), Some("ngram-mod"));

    // Legacy GTX 1080 stays conservative
    let plan_1080 = plan_for_model(Some(&dense_14b), 5 * gib, &gtx_1080, None, defaults(), |_| 0);
    assert_eq!(plan_1080.ubatch_size, None);
    assert_eq!(plan_1080.spec_type, None);
    assert_eq!(plan_1080.fit_target_mib, Some(1280));

    // Persistent WDDM spill auto-tuner records >400 MiB spill and ignores normal 154 MiB driver ring
    let tmp = std::env::temp_dir().join(format!("codevalanche-autotune-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    assert!(!super::record_observed_vram_spill(&tmp, "AMD Radeon RX 7800 XT", "abc", 65_536, 8100 * mib, 154 * mib, 1));
    assert_eq!(super::read_learned_extra_cpu_moe(&tmp, "AMD Radeon RX 7800 XT", "abc", 65_536), 0);
    assert!(super::record_observed_vram_spill(&tmp, "AMD Radeon RX 7800 XT", "abc", 65_536, 9300 * mib, 1132 * mib, 1));
    assert_eq!(super::read_learned_extra_cpu_moe(&tmp, "AMD Radeon RX 7800 XT", "abc", 65_536), 2);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn guardrail_modes_scale_vram_from_strict_to_unlimited_off_and_auto_q4_kv_cache() {
    let gib = 1024u64 * 1024 * 1024;
    let hw_16g = crate::hardware::HardwareProfile {
        total_ram_bytes: Some(64 * gib),
        available_ram_bytes: Some(40 * gib),
        logical_cpu_count: 16,
        physical_cpu_count: 8,
        gpus: vec![crate::hardware::GpuAdapter {
            name: "AMD Radeon RX 7800 XT".into(),
            driver_version: None,
            vram_bytes: 16 * gib,
            integrated: false,
        }],
        primary_gpu_index: Some(0),
        gpu_probe_status: "observed",
        gpu_vram_source: Some("driver_registry"),
    };
    let qwen4 = crate::registry::GgufHeader {
        architecture: Some("qwen4exp".into()),
        block_count: Some(40),
        head_count_kv: Some(2),
        key_length: Some(256),
        value_length: Some(256),
        ..Default::default()
    };
    let auto_kv = crate::runtime_settings::ModelKvCachePreference::Automatic;

    let run = |mode: &str, speed: &str, ctx: u64, learned: u32, kv_pref| {
        plan_for_model(Some(&qwen4), 31 * gib, &hw_16g, None, TuningRequest {
            model_requested: Some(ctx), guardrail_mode: mode, speed_profile: speed, kv_pref,
            ..defaults()
        }, |_| learned)
    };

    let loaded = |used, mode, learned| {
        plan_for_model(Some(&qwen4), 31 * gib, &hw_16g, None, TuningRequest {
            model_requested: Some(131_072),
            guardrail_mode: mode,
            dedicated_in_use: used,
            ..defaults()
        }, |_| learned)
    };
    let base = loaded(None, "relaxed", 0);
    let busy = loaded(Some(6 * gib), "relaxed", 0);
    let learned = loaded(None, "relaxed", 4);
    let both = loaded(Some(6 * gib), "relaxed", 4);
    assert!(busy.n_cpu_moe > base.n_cpu_moe && busy.auto_tuned);
    assert_eq!(both.n_cpu_moe, busy.n_cpu_moe.max(learned.n_cpu_moe));
    assert_eq!(base, loaded(Some(gib), "relaxed", 0));
    assert_eq!(base, loaded(Some(20 * gib), "relaxed", 0));
    assert_eq!(base.context, busy.context);
    assert_eq!(base.cache_type_k, busy.cache_type_k);
    assert_eq!(loaded(Some(6 * gib), "off", 8), loaded(None, "off", 0));
    assert!(!loaded(None, "off", 8).can_learn);
    assert_eq!(loaded(Some(16 * gib), "strict", 12).n_cpu_moe, Some(40));

    let strict_64k = run("strict", "balanced", 65_536, 0, auto_kv);
    let balanced_64k = run("balanced", "balanced", 65_536, 0, auto_kv);
    let relaxed_64k = run("relaxed", "balanced", 65_536, 0, auto_kv);
    let off_64k = run("off", "balanced", 65_536, 6, auto_kv);
    let off_64k_clean = run("off", "balanced", 65_536, 0, auto_kv);

    assert!(strict_64k.n_cpu_moe.unwrap() > balanced_64k.n_cpu_moe.unwrap());
    assert!(balanced_64k.n_cpu_moe.unwrap() > relaxed_64k.n_cpu_moe.unwrap());
    assert!(relaxed_64k.n_cpu_moe.unwrap() > off_64k.n_cpu_moe.unwrap());
    assert_eq!(off_64k.n_cpu_moe, off_64k_clean.n_cpu_moe, "guardrails=off ignores auto-tuner extra CPU offload");
    assert_eq!(off_64k.fit_target_mib, Some(1024));

    // Turbo mode enables q4_0 KV cache even at 64K, freeing extra VRAM for GPU layers
    let turbo_64k = run("relaxed", "turbo", 65_536, 0, auto_kv);
    assert_eq!(turbo_64k.cache_type_k, "q4_0");
    assert_eq!(turbo_64k.cache_type_v, "q4_0");

    // Explicit DisableQuantization always keeps f16 even in Turbo / 128K
    let f16_turbo = run(
        "relaxed",
        "turbo",
        131_072,
        0,
        crate::runtime_settings::ModelKvCachePreference::DisableQuantization,
    );
    assert_eq!(f16_turbo.cache_type_k, "f16");
    assert_eq!(f16_turbo.cache_type_v, "f16");
}
