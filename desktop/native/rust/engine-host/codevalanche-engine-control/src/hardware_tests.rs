use super::*;

fn empty_profile() -> HardwareProfile {
    HardwareProfile {
        total_ram_bytes: None,
        available_ram_bytes: None,
        logical_cpu_count: 1,
        physical_cpu_count: 1,
        gpus: Vec::new(),
        primary_gpu_index: None,
        gpu_probe_status: "observed",
        gpu_vram_source: None,
    }
}

fn profile_with(adapters: &[(&str, u64, bool)]) -> HardwareProfile {
    let gpus: Vec<_> = adapters.iter().map(|&(name, gib, integrated)| GpuAdapter {
        name: name.into(),
        driver_version: None,
        vram_bytes: gib * GIB,
        integrated,
    }).collect();
    HardwareProfile {
        total_ram_bytes: Some(32 * GIB),
        primary_gpu_index: select_primary_gpu_index(&gpus),
        gpus,
        ..empty_profile()
    }
}

#[test]
fn physical_cores_respect_asymmetric_smt_process_affinity_and_job_limits() {
    let non_smt = [1, 2, 4, 8, 16, 32, 64, 128];
    assert_eq!(cores_within_affinity(8, 255, non_smt.into_iter()), Some(8));
    // Two cores with SMT and two single-threaded cores.
    let mixed = [0b000011, 0b001100, 0b010000, 0b100000];
    assert_eq!(cores_within_affinity(6, 63, mixed.into_iter()), Some(4));
    assert_eq!(cores_within_affinity(3, 0b010011, mixed.into_iter()), Some(2));
    assert_eq!(cores_within_affinity(2, 63, mixed.into_iter()), Some(2));
    assert_eq!(cores_within_affinity(6, 0, mixed.into_iter()), None);
}

#[test]
fn free_video_memory_is_what_the_card_reports_or_unknown_never_a_guess() {
    assert_eq!(free_vram_bytes(16 * GIB, Some(15 * GIB)), Some(GIB));
    assert_eq!(free_vram_bytes(16 * GIB, Some(16 * GIB)), Some(0));
    assert_eq!(free_vram_bytes(16 * GIB, None), None);
    assert_eq!(free_vram_bytes(16 * GIB, Some(17 * GIB)), None);
    // No system has this card, so nobody can measure what is free on it.
    let hw = profile_with(&[("Synthetic card that is not installed", 16, false)]);
    assert_eq!(hw.max_vram_bytes(), Some(16 * GIB));
    for report in [hw.browse_fingerprint_json(), hw.status_hardware_json(Vec::new())] {
        assert_eq!(report["availableVramBytes"], Value::Null);
    }
}

/// On a Windows computer with one discrete card this prints the live
/// reading and how long it took. Elsewhere there is nothing to measure.
#[test]
fn the_free_video_memory_of_this_computer_stays_within_its_card() {
    let hw = probe_system();
    let started = std::time::Instant::now();
    let free = hw.available_vram_bytes();
    println!("total={:?} free={free:?} read in {:?}", hw.max_vram_bytes(), started.elapsed());
    if let Some(free) = free {
        assert!(hw.max_vram_bytes().is_some_and(|total| free <= total));
    }
}

#[test]
fn legacy_classification_matches_whole_model_numbers() {
    for name in ["Radeon RX 570", "AMD RX 580X", "GTX 1080 Ti", "GTX 980"] {
        assert!(is_legacy_gpu_architecture(name), "{name}");
    }
    for name in ["RX 5700 XT", "RX 5800", "GTX 1660", "RTX 4090"] {
        assert!(!is_legacy_gpu_architecture(name), "{name}");
    }
}

#[test]
fn shared_memory_is_counted_once_even_when_the_runtime_reports_a_large_heap() {
    for name in ["AMD Radeon(TM) Graphics", "AMD Radeon 780M Graphics", "Intel(R) Arc(TM) Graphics"] {
        assert!(is_likely_integrated_gpu(name, 16 * GIB), "{name}");
    }
    assert!(!is_likely_integrated_gpu("Intel(R) Arc(TM) A770 Graphics", 16 * GIB));
    let mut hw = profile_with(&[("Discrete", 16, false), ("Shared", 24, true)]);
    let devices = parse_llama_list_devices("Vulkan1: Shared (24576 MiB, 22528 MiB free)");
    let (device, _) = bind_devices(&devices, &mut hw);
    assert_eq!(device.unwrap().id, "Vulkan1");
    assert!(hw.primary_gpu().unwrap().integrated);
    assert_eq!(hw.max_vram_bytes(), None);
    assert_eq!(hw.browse_fingerprint_json()["maxVramBytes"], Value::Null);
    let ram_only = profile_with(&[]);
    for mode in ["strict", "balanced", "relaxed", "custom", "off"] {
        assert_eq!(guardrail_budget_bytes(mode, Some(7 * GIB), &hw),
            guardrail_budget_bytes(mode, Some(7 * GIB), &ram_only), "{mode}");
    }
}

#[test]
fn launch_rebinds_to_visible_secondary_and_caps_its_budget() {
    let mut hw = profile_with(&[("Primary", 24, false), ("Secondary", 12, false)]);
    let devices = parse_llama_list_devices(
        "Vulkan0: AMD Radeon(TM) Graphics (32768 MiB, 30720 MiB free)\n\
         Vulkan2: SECONDARY (8192 MiB, 7168 MiB free)",
    );
    assert!(enforce_load_guardrail("strict", None, 10 * GIB, &hw).is_ok());
    let (device, unique) = bind_devices(&devices, &mut hw);
    assert!(unique);
    assert_eq!(device.unwrap().id, "Vulkan2");
    assert_eq!(hw.primary_gpu().unwrap().name, "Secondary");
    assert_eq!(hw.max_vram_bytes(), Some(8 * GIB));
    assert_eq!(hw.gpu_profile_label(), "entry-8g");
    assert!(enforce_load_guardrail("strict", None, 10 * GIB, &hw).is_err());
    assert!(enforce_load_guardrail("off", None, 10 * GIB, &hw).is_ok());
    assert!(enforce_load_guardrail("custom", Some(10 * GIB), 10 * GIB, &hw).is_ok());
}

#[test]
fn missing_malformed_or_partial_device_names_never_borrow_the_primary_budget() {
    for output in [
        "",
        "Vulkan info: RX 570 (8192 MiB, 4096 MiB free)",
        "Vulkan0: RX 570 (8192 bytes)",
        "Vulkan0: RX 570 (18446744073709551615 MiB)",
        "Vulkan0: RX 5700 XT (8192 MiB, 4096 MiB free)",
    ] {
        let mut hw = profile_with(&[("RX 570", 8, false)]);
        let (device, unique) = bind_devices(&parse_llama_list_devices(output), &mut hw);
        assert_eq!(device.is_some(), output.contains("5700 XT"), "{output}");
        assert!(!unique);
        assert!(hw.primary_gpu().is_none());
        assert_eq!(hw.max_vram_bytes(), None);
    }
}

#[test]
fn duplicate_names_have_only_a_static_budget_never_adapter_specific_learning() {
    let mut hw = profile_with(&[("Twin", 8, false), ("Twin", 16, false)]);
    let devices = parse_llama_list_devices("Vulkan0: Twin (16384 MiB, 12288 MiB free)");
    assert!(!bind_devices(&devices, &mut hw).1);
    assert_eq!(hw.max_vram_bytes(), Some(8 * GIB));
    let mut hw = profile_with(&[("Twin", 16, false)]);
    let devices = parse_llama_list_devices(
        "Vulkan0: Twin (16384 MiB, 2048 MiB free)\n\
         Vulkan1: Twin (16384 MiB, 6144 MiB free)",
    );
    let (device, unique) = bind_devices(&devices, &mut hw);
    assert!(!unique);
    assert_eq!(device.unwrap().id, "Vulkan1");
    assert_eq!(hw.max_vram_bytes(), Some(16 * GIB));
}

#[test]
fn probe_vulkan_device_through_the_common_launcher_finds_nothing_for_a_missing_or_silent_program() {
    let missing = std::env::temp_dir().join("codevalanche-no-such-llama-for-probe.exe");
    assert!(probe_vulkan_device(&missing, &empty_profile()).is_none());
    #[cfg(windows)]
    {
        // A real console program that prints no device list: it must run to
        // completion through the launcher and yield no device.
        let shell = std::path::PathBuf::from(std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into()));
        assert!(probe_vulkan_device(&shell, &empty_profile()).is_none());
    }
}

const CARD: &str = "Vulkan0: Card (16384 MiB, 15000 MiB free)";

fn asked(hw: &HardwareProfile, answers: &[DeviceAnswer]) -> ((DeviceAnswer, Vec<String>), Vec<Duration>) {
    let mut waits = Vec::new();
    let mut answers = answers.iter().cloned();
    let answer = device_answer(hw, DEVICE_LIST_LIMITS, &AtomicBool::new(false), |limit| {
        waits.push(limit);
        answers.next().expect("one question too many")
    });
    (answer, waits)
}

#[test]
fn stop_at_the_first_device_timeout_does_not_send_another_query() {
    let hw = profile_with(&[("Card", 16, false)]);
    let cancelled = AtomicBool::new(false);
    let mut queries = 0;
    let (answer, _) = device_answer(&hw, DEVICE_LIST_LIMITS, &cancelled, |_| {
        queries += 1;
        cancelled.store(true, Ordering::Release);
        DeviceAnswer::Late
    });
    assert_eq!(queries, 1);
    assert_eq!(answer, DeviceAnswer::Cancelled);
}

#[test]
fn an_answer_is_used_at_once_and_no_card_is_an_answer() {
    let mut hw = profile_with(&[("Card", 16, false)]);
    let (answer, waits) = asked(&hw, &[DeviceAnswer::Listed(CARD.into())]);
    assert_eq!(waits.len(), 1);
    let bound = bind_answer(answer, &mut hw);
    assert_eq!(bound.device.unwrap().id, "Vulkan0");
    assert!(bound.unique && !bound.recheck_budget && bound.notes.is_empty());
    assert_eq!(hw.max_vram_bytes(), Some(16 * GIB));

    // The engine looked and found nothing: asked once, and the budget that
    // counted the card is checked again.
    let mut hw = profile_with(&[("Card", 16, false)]);
    let (answer, waits) = asked(&hw, &[DeviceAnswer::Listed(String::new())]);
    assert_eq!(waits.len(), 1);
    let bound = bind_answer(answer, &mut hw);
    assert!(bound.device.is_none() && bound.recheck_budget);

    let mut hw = profile_with(&[("Card", 16, false)]);
    let (answer, waits) = asked(&hw, &[DeviceAnswer::Unusable("it ended with code Some(1)".into())]);
    assert_eq!(waits.len(), 1);
    let bound = bind_answer(answer, &mut hw);
    assert!(bound.recheck_budget);
    assert!(bound.notes[0].contains("code Some(1)"), "{:?}", bound.notes);
}

#[test]
fn a_late_answer_is_asked_for_once_more_and_never_refuses_a_model() {
    let mut hw = profile_with(&[("Card", 16, false)]);
    let (answer, waits) = asked(&hw, &[DeviceAnswer::Late, DeviceAnswer::Listed(CARD.into())]);
    assert_eq!(waits, DEVICE_LIST_LIMITS);
    let bound = bind_answer(answer, &mut hw);
    assert_eq!(bound.device.unwrap().id, "Vulkan0");
    assert_eq!(bound.notes.len(), 1, "the first wait is on record");

    let mut hw = profile_with(&[("Card", 16, false)]);
    let (answer, waits) = asked(&hw, &[DeviceAnswer::Late, DeviceAnswer::Late]);
    assert_eq!(waits.len(), 2);
    let bound = bind_answer(answer, &mut hw);
    assert!(bound.device.is_none() && !bound.unique, "nothing is guessed about the card");
    assert!(!bound.recheck_budget, "a late answer measured nothing");
    assert_eq!(bound.notes.len(), 2);
}

#[cfg(windows)]
#[test]
fn a_computer_without_a_card_is_never_asked_twice() {
    let mut hw = profile_with(&[]);
    let (answer, waits) = asked(&hw, &[DeviceAnswer::Late]);
    assert_eq!(waits.len(), 1);
    assert!(!bind_answer(answer, &mut hw).recheck_budget);
}

/// The real launcher: a program that never ends is late, not cardless.
#[cfg(windows)]
#[test]
fn a_program_that_does_not_answer_in_time_is_late() {
    let dir = std::env::temp_dir().join(format!("cv-late-devices-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let slow = dir.join("slow.cmd");
    std::fs::write(&slow, "@echo off\r\n:again\r\n\"%SystemRoot%\\System32\\ping.exe\" -n 30 127.0.0.1 >nul\r\ngoto again\r\n").unwrap();
    assert_eq!(probe_device_output(&slow, Duration::from_millis(500), &AtomicBool::new(false)), DeviceAnswer::Late);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn select_primary_vulkan_device_prefers_discrete_7800_xt_over_48gb_shared_igpu() {
    let hw = HardwareProfile {
        total_ram_bytes: Some(64 * GIB),
        available_ram_bytes: Some(32 * GIB),
        logical_cpu_count: 16,
        physical_cpu_count: 8,
        gpus: vec![
            GpuAdapter {
                name: "AMD Radeon(TM) Graphics".into(),
                driver_version: Some("32.0.21045".into()),
                vram_bytes: 2 * GIB,
                integrated: true,
            },
            GpuAdapter {
                name: "AMD Radeon RX 7800 XT".into(),
                driver_version: Some("32.0.32029".into()),
                vram_bytes: 16 * GIB,
                integrated: false,
            },
        ],
        primary_gpu_index: Some(1),
        gpu_probe_status: "observed",
        gpu_vram_source: Some("driver_registry"),
    };
    let list_output = "\
Available devices:
  Vulkan0: AMD Radeon RX 7800 XT (16368 MiB, 15408 MiB free)
  Vulkan1: AMD Radeon(TM) Graphics (48798 MiB, 46358 MiB free)
";
    let picked = select_primary_vulkan_device(list_output, &hw).expect("picks Vulkan0");
    assert_eq!(picked.id, "Vulkan0");
    assert_eq!(picked.name, "AMD Radeon RX 7800 XT");
    assert_eq!(picked.total_mib, 16368);
}

#[test]
fn load_guardrails_enforce_strict_balanced_relaxed_custom_and_off() {
    let hw = HardwareProfile {
        total_ram_bytes: Some(64 * GIB),
        available_ram_bytes: Some(32 * GIB),
        logical_cpu_count: 16,
        physical_cpu_count: 8,
        gpus: vec![GpuAdapter {
            name: "AMD Radeon RX 7800 XT".into(),
            driver_version: None,
            vram_bytes: 16 * GIB,
            integrated: false,
        }],
        primary_gpu_index: Some(0),
        gpu_probe_status: "observed",
        gpu_vram_source: Some("driver_registry"),
    };
    // 31 GiB Qwen4: refused in strict (exceeds 15 GiB VRAM budget), allowed in balanced & relaxed!
    assert!(enforce_load_guardrail("strict", None, 31 * GIB, &hw).is_err());
    assert!(enforce_load_guardrail("balanced", None, 31 * GIB, &hw).is_ok());
    assert!(enforce_load_guardrail("relaxed", None, 31 * GIB, &hw).is_ok());
    // 80 GiB monster: refused even in relaxed (16 + 54.4 = 70.4 GiB), allowed only in off!
    assert!(enforce_load_guardrail("relaxed", None, 80 * GIB, &hw).is_err());
    assert!(enforce_load_guardrail("off", None, 80 * GIB, &hw).is_ok());
    // Custom 20 GiB limit refuses 31 GiB, allows 18 GiB.
    assert!(enforce_load_guardrail("custom", Some(20 * GIB), 31 * GIB, &hw).is_err());
    assert!(enforce_load_guardrail("custom", Some(20 * GIB), 18 * GIB, &hw).is_ok());
}

#[cfg(windows)]
#[test]
fn windows_live_probe_returns_consistent_counts_without_machine_specific_minima() {
    let hw = probe_system();
    assert!(hw.total_ram_bytes.is_some_and(|b| b > 0), "real RAM detected: {hw:?}");
    assert!((1..=hw.logical_cpu_count).contains(&hw.physical_cpu_count));
    if let Some(gpu) = hw.primary_gpu() {
        assert_eq!(hw.gpu_probe_status, "observed");
        assert!(gpu.vram_bytes > 0, "VRAM detected for {}", gpu.name);
    }
}
