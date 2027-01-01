//! Local hardware probe (GPU/VRAM/RAM/CPU) and Load Guardrail enforcement.
//!
//! 6 Dec 2026 (1.1.80.1): replaces the deleted hardware probe (which returned
//! all nulls) with a fast (<1 ms) native OS probe using 64-bit Windows display
//! driver registry (`HardwareInformation.qwMemorySize`, immune to WMI's 4 GB
//! uint32 AdapterRAM overflow), `GlobalMemoryStatusEx`, and optional
//! `llama-server --list-devices` Vulkan index matching.

use std::{path::Path, sync::atomic::{AtomicBool, Ordering}, time::Duration};

use codevalanche_process_supervisor::bounded_probe::ProbeError;
use serde_json::{json, Value};

const GIB: u64 = 1024 * 1024 * 1024;
const MIB: u64 = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GpuAdapter {
    pub name: String,
    pub driver_version: Option<String>,
    pub vram_bytes: u64,
    pub integrated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VulkanDevice {
    pub id: String,
    pub name: String,
    pub total_mib: u64,
    pub free_mib: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HardwareProfile {
    pub total_ram_bytes: Option<u64>,
    pub available_ram_bytes: Option<u64>,
    pub logical_cpu_count: u32,
    pub physical_cpu_count: u32,
    pub gpus: Vec<GpuAdapter>,
    pub primary_gpu_index: Option<usize>,
    pub gpu_probe_status: &'static str,
    pub gpu_vram_source: Option<&'static str>,
}

impl HardwareProfile {
    pub fn primary_gpu(&self) -> Option<&GpuAdapter> {
        self.primary_gpu_index.and_then(|i| self.gpus.get(i))
    }

    pub fn max_vram_bytes(&self) -> Option<u64> {
        // A shared heap is already part of system RAM. Never count it again
        // in guardrails, model recommendations or the placement budget.
        self.primary_gpu()
            .filter(|gpu| !gpu.integrated && gpu.vram_bytes > 0)
            .map(|gpu| gpu.vram_bytes)
    }

    /// Video memory that is free right now on the card models are placed on,
    /// read from the live Windows counter. `None` means nobody measured it: no
    /// discrete card, a counter that did not answer, two cards that cannot be
    /// told apart, or another system. It is never derived from the total.
    pub fn available_vram_bytes(&self) -> Option<u64> {
        let total = self.max_vram_bytes()?;
        free_vram_bytes(total, dedicated_vram_in_use(&self.primary_gpu()?.name))
    }

    pub fn tier(&self) -> &'static str {
        let vram = self.max_vram_bytes().unwrap_or(0);
        let ram = self.total_ram_bytes.unwrap_or(0);
        if vram >= 20 * GIB || (vram >= 14 * GIB && ram >= 48 * GIB) {
            "workstation"
        } else if vram >= 10 * GIB || ram >= 28 * GIB {
            "standard"
        } else {
            "compact"
        }
    }

    /// Fine-grained GPU performance profile used for hardware-specific tuning
    /// and live telemetry (`enthusiast-24g+`, `desktop-16g`, `mid-12g`,
    /// `entry-8g`, `legacy-gpu`, `apple-unified`, `cpu-only`).
    pub fn gpu_profile_label(&self) -> &'static str {
        if cfg!(target_os = "macos") {
            return "apple-unified";
        }
        let Some(gpu) = self.primary_gpu().filter(|g| !g.integrated && g.vram_bytes >= 4 * GIB) else {
            return "cpu-only";
        };
        if is_legacy_gpu_architecture(&gpu.name) {
            return "legacy-gpu";
        }
        if gpu.vram_bytes >= 22 * GIB {
            "enthusiast-24g+"
        } else if gpu.vram_bytes >= 14 * GIB {
            "desktop-16g"
        } else if gpu.vram_bytes >= 10 * GIB {
            "mid-12g"
        } else {
            "entry-8g"
        }
    }

    pub fn browse_fingerprint_json(&self) -> Value {
        let max_vram = self.max_vram_bytes();
        let fp_id = self.primary_gpu().map(|g| format!("{}:{}", g.name, g.vram_bytes));
        json!({
            "totalRamBytes": self.total_ram_bytes,
            "availableRamBytes": self.available_ram_bytes,
            "maxVramBytes": max_vram,
            "availableVramBytes": self.available_vram_bytes(),
            "gpuProbeStatus": self.gpu_probe_status,
            "hasUnreadableVram": false,
            "fingerprintId": fp_id,
        })
    }

    pub fn status_hardware_json(&self, agent_models: Vec<Value>) -> Value {
        let primary = self.primary_gpu();
        let total_vram = self.max_vram_bytes();
        let total_ram_gb = self.total_ram_bytes.map(|b| (b as f64 / GIB as f64).round() as u64).unwrap_or(0);
        let relaxed_budget = guardrail_budget_bytes("relaxed", None, self);
        let gpu_vram_label = total_vram.map(|b| {
            let gb = b as f64 / GIB as f64;
            if (gb - gb.round()).abs() < 0.15 {
                format!("{:.0} GB", gb.round())
            } else {
                format!("{gb:.1} GB")
            }
        });
        json!({
            "totalRamBytes": self.total_ram_bytes,
            "totalVramBytes": total_vram,
            "availableRamBytes": self.available_ram_bytes,
            "availableVramBytes": self.available_vram_bytes(),
            "relaxedBudgetBytes": relaxed_budget,
            "totalRamGb": total_ram_gb,
            "logicalCpuCount": self.logical_cpu_count,
            "gpuName": primary.map(|g| g.name.as_str()),
            "gpuVramLabel": gpu_vram_label,
            "gpuDriverVersion": primary.and_then(|g| g.driver_version.as_deref()),
            "gpuProbeStatus": self.gpu_probe_status,
            "gpuVramSource": self.gpu_vram_source,
            "gpuVramUnderReportedByWindows": false,
            "agentModels": agent_models,
            "recommendedModelIds": [],
            "tier": self.tier(),
        })
    }
}

/// More memory in use than the card has is not a reading of this card.
fn free_vram_bytes(total: u64, in_use: Option<u64>) -> Option<u64> {
    in_use.and_then(|used| total.checked_sub(used))
}

/// Dedicated memory every program together holds on this card.
fn dedicated_vram_in_use(gpu_name: &str) -> Option<u64> {
    #[cfg(windows)]
    {
        windows_gpu::Adapter::find(gpu_name)?.dedicated()
    }
    #[cfg(not(windows))]
    {
        let _ = gpu_name;
        None
    }
}

pub fn probe_system() -> HardwareProfile {
    let (total_ram_bytes, available_ram_bytes) = probe_memory_bytes();
    let logical = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(4);
    let physical = physical_cpu_count(logical);
    let (gpus, source) = probe_gpus();
    let primary_gpu_index = select_primary_gpu_index(&gpus);
    let gpu_probe_status = if primary_gpu_index.is_some() {
        "observed"
    } else {
        "unavailable"
    };
    HardwareProfile {
        total_ram_bytes,
        available_ram_bytes,
        logical_cpu_count: logical,
        physical_cpu_count: physical,
        gpus,
        primary_gpu_index,
        gpu_probe_status,
        gpu_vram_source: primary_gpu_index.and(source),
    }
}

fn physical_cpu_count(logical: u32) -> u32 {
    #[cfg(windows)]
    if let Some(physical) = windows_physical_cpu_count(logical) {
        return physical;
    }
    // Keep the conservative estimate only when topology is unavailable.
    if logical >= 4 { logical / 2 } else { logical.max(1) }
}

#[cfg(any(windows, test))]
fn cores_within_affinity(
    logical: u32,
    affinity: usize,
    core_masks: impl Iterator<Item = usize>,
) -> Option<u32> {
    let cores = core_masks.filter(|mask| mask & affinity != 0).count() as u32;
    (cores > 0).then_some(cores.min(logical))
}

#[cfg(windows)]
fn windows_physical_cpu_count(logical: u32) -> Option<u32> {
    use windows_sys::Win32::System::{
        SystemInformation::{
            GetLogicalProcessorInformation, RelationProcessorCore,
            SYSTEM_LOGICAL_PROCESSOR_INFORMATION as ProcessorInfo,
        },
        Threading::{GetActiveProcessorGroupCount, GetCurrentProcess, GetProcessAffinityMask},
    };

    // Both mask APIs operate on one group. Fall back on larger machines.
    // SAFETY: This process-independent query takes no pointers or handles.
    if unsafe { GetActiveProcessorGroupCount() } != 1 {
        return None;
    }
    let (mut affinity, mut system) = (0, 0);
    // SAFETY: The current process pseudo-handle is valid without closing it.
    // Both outputs are distinct, writable pointer-sized masks for this call.
    if unsafe { GetProcessAffinityMask(GetCurrentProcess(), &mut affinity, &mut system) } == 0 {
        return None;
    }
    let mut bytes = 0;
    // SAFETY: A null buffer with zero capacity requests the required byte
    // count. The in/out DWORD is initialized, writable and lives across the call.
    unsafe { GetLogicalProcessorInformation(std::ptr::null_mut(), &mut bytes) };
    let size = std::mem::size_of::<ProcessorInfo>();
    let capacity = bytes;
    if bytes == 0 || bytes > 1024 * 1024 || bytes as usize % size != 0 {
        return None;
    }
    let mut entries = vec![ProcessorInfo::default(); bytes as usize / size];
    // SAFETY: The divisibility check makes the aligned vector exactly
    // `bytes` bytes long. Its exclusive pointer and the separate length
    // remain valid throughout. Reject errors and a changed count before use.
    if unsafe { GetLogicalProcessorInformation(entries.as_mut_ptr(), &mut bytes) } == 0
        || bytes != capacity
    {
        return None;
    }
    cores_within_affinity(
        logical,
        affinity,
        entries
            .iter()
            .filter(|entry| entry.Relationship == RelationProcessorCore)
            .map(|entry| entry.ProcessorMask),
    )
}

pub fn is_legacy_gpu_architecture(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    // Pre-Turing NVIDIA (Pascal GTX 10xx / Maxwell GTX 9xx) and pre-RDNA AMD (Polaris RX 4xx/5xx / Vega)
    // lack fast FP16 tensor cores and benefit from conservative batch/KV headroom.
    // Match the complete numeric part. In particular RX 5700 and RX 580
    // are different generations, even though RX 5700 starts with RX 570.
    let model = |prefix: &str| {
        lower.split_once(prefix).and_then(|(_, tail)| {
            let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
            tail[..digits].parse::<u32>().ok()
        })
    };
    matches!(model("gtx "), Some(700..=799 | 900..=1099))
        || lower.contains("quadro p")
        || matches!(model("rx "), Some(470 | 480 | 570 | 580))
        || lower.contains("rx vega")
}

pub fn is_likely_integrated_gpu(name: &str, vram_bytes: u64) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.contains("microsoft basic") || lower.contains("virtual") || lower.contains("parsec") {
        return true;
    }
    if lower.contains("intel")
        && (lower.contains("uhd")
            || lower.contains("hd graphics")
            || lower.contains("iris")
            || lower.ends_with("arc(tm) graphics")
            || lower.ends_with("arc graphics")
            || lower == "intel(r) graphics")
    {
        return true;
    }
    // A unified heap can be reported as tens of GiB by the runtime.
    if lower.contains("radeon")
        && lower.ends_with(" graphics")
        && !lower.contains(" rx ")
        && !lower.contains(" pro ")
    {
        return true;
    }
    vram_bytes > 0 && vram_bytes <= 2 * GIB + 512 * MIB
}

pub fn select_primary_gpu_index(gpus: &[GpuAdapter]) -> Option<usize> {
    gpus.iter()
        .enumerate()
        .filter(|(_, g)| g.vram_bytes > 0 && !g.name.to_ascii_lowercase().contains("microsoft basic"))
        .max_by_key(|(_, g)| (!g.integrated, g.vram_bytes))
        .map(|(i, _)| i)
}

/// Parses `llama-server --list-devices` output lines such as:
/// `  Vulkan0: AMD Radeon RX 7800 XT (16368 MiB, 15408 MiB free)`
pub fn parse_llama_list_devices(output: &str) -> Vec<VulkanDevice> {
    let mut devices = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        let Some((id, rest)) = trimmed.split_once(':') else { continue };
        let id = id.trim();
        let valid_id = ["Vulkan", "CUDA", "ROCm", "MTL"].iter().any(|prefix| {
            id.strip_prefix(*prefix).is_some_and(|suffix| {
                !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())
            })
        });
        if !valid_id {
            continue;
        }
        let rest = rest.trim();
        let Some((name_part, mem_part)) = rest.rsplit_once('(') else { continue };
        let name = name_part.trim().to_string();
        let Some(mem_part) = mem_part.strip_suffix(')') else { continue };
        let mut total_mib = 0u64;
        let mut free_mib = 0u64;
        for segment in mem_part.split(',') {
            let mut fields = segment.split_whitespace();
            let Some(val) = fields.next().and_then(|v| v.parse::<u64>().ok()) else { continue };
            if fields.next() != Some("MiB") {
                continue;
            }
            match fields.next() {
                Some("free") => free_mib = val,
                None => total_mib = val,
                _ => {}
            }
        }
        if !name.is_empty() && total_mib > 0 && total_mib.checked_mul(MIB).is_some() {
            devices.push(VulkanDevice {
                id: id.to_string(),
                name,
                total_mib,
                free_mib: free_mib.min(total_mib),
            });
        }
    }
    devices
}

/// Only exact adapter names can supply a dedicated memory budget. For
/// duplicate names keep the least permissive common profile for static
/// placement. A name alone cannot identify either card for live counters.
fn matching_adapter(hw: &HardwareProfile, device: &VulkanDevice) -> Option<usize> {
    hw.gpus.iter().enumerate()
        .filter(|(_, gpu)| gpu.name.eq_ignore_ascii_case(&device.name))
        .min_by_key(|(_, gpu)| (!gpu.integrated, gpu.vram_bytes))
        .map(|(index, _)| index)
}

fn select_device<'a>(devices: &'a [VulkanDevice], hw: &HardwareProfile) -> Option<&'a VulkanDevice> {
    devices.iter().max_by_key(|device| {
        let total = device.total_mib.saturating_mul(MIB);
        let (rank, capacity) = match matching_adapter(hw, device).map(|i| &hw.gpus[i]) {
            Some(gpu) if gpu.integrated => (0, 0),
            Some(gpu) if gpu.vram_bytes > 0 => (2, total.min(gpu.vram_bytes)),
            _ if is_likely_integrated_gpu(&device.name, total) => (0, 0),
            _ => (1, total),
        };
        (rank, capacity, device.free_mib)
    })
}

pub fn select_primary_vulkan_device(output: &str, hw: &HardwareProfile) -> Option<VulkanDevice> {
    select_device(&parse_llama_list_devices(output), hw).cloned()
}

/// What the engine said when asked which cards it can use. "It did not answer
/// in time" is not "there is no card": a busy computer gives the first.
#[derive(Clone, Debug, PartialEq, Eq)]
enum DeviceAnswer {
    Listed(String),
    /// The engine ended without a usable list, or could not be asked.
    Unusable(String),
    /// Every question ran out of time.
    Late,
    Cancelled,
}

/// The time for the first question, and for the second one after a late answer.
const DEVICE_LIST_LIMITS: [Duration; 2] = [Duration::from_secs(10), Duration::from_secs(20)];

#[cfg(test)]
thread_local! {
    static TEST_LIMITS: std::cell::Cell<Option<[Duration; 2]>> = const { std::cell::Cell::new(None) };
}
/// Test seam: how long this thread waits for each device list.
#[cfg(all(test, windows))]
pub(crate) fn wait_for_device_lists(limits: [Duration; 2]) {
    TEST_LIMITS.with(|slot| slot.set(Some(limits)));
}
fn device_list_limits() -> [Duration; 2] {
    #[cfg(test)]
    if let Some(limits) = TEST_LIMITS.with(std::cell::Cell::get) {
        return limits;
    }
    DEVICE_LIST_LIMITS
}

/// Enumerate once per real launch. A path is not a GPU identity: the same
/// executable can see a different environment, driver or external adapter
/// on the next launch. Never retain a failed enumeration, nor an earlier good
/// one: Windows keeps listing a card that was unplugged.
fn probe_device_output(llama_exe: &Path, limit: Duration, cancelled: &AtomicBool) -> DeviceAnswer {
    let mut cmd = std::process::Command::new(llama_exe);
    crate::runtime::configured_environment::apply(&mut cmd);
    cmd.arg("--list-devices");
    match codevalanche_process_supervisor::bounded_exchange::run_with_input(
        &mut cmd,
        &[],
        limit,
        256 * 1024,
        cancelled,
    ) {
        Ok(out) if out.success => DeviceAnswer::Listed(format!(
            "{}\n{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        )),
        Ok(out) => DeviceAnswer::Unusable(format!("it ended with code {:?}", out.status_code)),
        Err(ProbeError::TimedOut) => DeviceAnswer::Late,
        Err(ProbeError::Cancelled) => DeviceAnswer::Cancelled,
        Err(error) => DeviceAnswer::Unusable(format!("it could not be asked ({error:?})")),
    }
}

/// Ask, and ask once more only after a late answer and only where a card may
/// exist: a computer whose system reports none starts no later than before.
/// Every answer that is not a list leaves a line for the log.
fn device_answer(
    hw: &HardwareProfile,
    limits: [Duration; 2],
    cancelled: &AtomicBool,
    mut ask: impl FnMut(Duration) -> DeviceAnswer,
) -> (DeviceAnswer, Vec<String>) {
    // Off Windows the system list is always empty, which says nothing.
    let may_have_card = hw.primary_gpu_index.is_some() || !cfg!(windows);
    let mut notes = Vec::new();
    for (index, limit) in limits.into_iter().enumerate() {
        // Stop may coincide with the first timeout. A cancelled start
        // must not hold the next model up with another device query.
        if cancelled.load(Ordering::Acquire) {
            return (DeviceAnswer::Cancelled, notes);
        }
        match ask(limit) {
            DeviceAnswer::Late => {
                notes.push(format!("the engine did not list its graphics cards within {limit:?}"));
                if index + 1 == limits.len() || !may_have_card {
                    break;
                }
            }
            DeviceAnswer::Unusable(reason) => {
                notes.push(format!("the engine did not list its graphics cards: {reason}"));
                return (DeviceAnswer::Unusable(reason), notes);
            }
            listed => return (listed, notes),
        }
    }
    (DeviceAnswer::Late, notes)
}

pub fn probe_vulkan_device(llama_exe: &Path, hw: &HardwareProfile) -> Option<VulkanDevice> {
    match probe_device_output(llama_exe, device_list_limits()[0], &AtomicBool::new(false)) {
        DeviceAnswer::Listed(output) => select_primary_vulkan_device(&output, hw),
        _ => None,
    }
}

/// The device of one launch and what may be concluded from it.
#[derive(Debug)]
pub(crate) struct DeviceBinding {
    pub(crate) device: Option<VulkanDevice>,
    /// Live counters and learned settings only for a one-to-one name match.
    pub(crate) unique: bool,
    /// The engine sees less or other memory than the system reported, so the
    /// load budget has to be checked again. Never set by a late answer: that
    /// one measured nothing, and must not refuse a model.
    pub(crate) recheck_budget: bool,
    pub(crate) notes: Vec<String>,
}

/// Bind this launch's profile to the selected device.
pub(crate) fn bind_runtime_device(llama_exe: &Path, hw: &mut HardwareProfile, cancelled: &AtomicBool) -> DeviceBinding {
    let answer = device_answer(hw, device_list_limits(), cancelled, |limit| probe_device_output(llama_exe, limit, cancelled));
    bind_answer(answer, hw)
}

fn bind_answer((answer, notes): (DeviceAnswer, Vec<String>), hw: &mut HardwareProfile) -> DeviceBinding {
    let before = hw.max_vram_bytes();
    let output = match &answer {
        DeviceAnswer::Listed(output) => output.as_str(),
        _ => "",
    };
    let (device, unique) = bind_devices(&parse_llama_list_devices(output), hw);
    let recheck_budget = answer != DeviceAnswer::Late && hw.max_vram_bytes() != before;
    DeviceBinding { device, unique, recheck_budget, notes }
}

fn bind_devices(
    devices: &[VulkanDevice],
    hw: &mut HardwareProfile,
) -> (Option<VulkanDevice>, bool) {
    let selected = select_device(devices, hw);
    hw.primary_gpu_index = selected.and_then(|device| matching_adapter(hw, device));
    let (Some(device), Some(index)) = (selected, hw.primary_gpu_index) else {
        // A missing/unverified device must not inherit the OS primary's VRAM,
        // flash-attention settings or learning. Let the runtime use auto mode.
        hw.gpu_probe_status = "unavailable";
        hw.gpu_vram_source = None;
        return (selected.cloned(), false);
    };
    let gpu = &mut hw.gpus[index];
    gpu.vram_bytes = gpu.vram_bytes.min(device.total_mib.saturating_mul(MIB));
    let unique = hw.gpus.iter().filter(|g| g.name.eq_ignore_ascii_case(&device.name)).count() == 1
        && devices.iter().filter(|d| d.name.eq_ignore_ascii_case(&device.name)).count() == 1;
    (Some(device.clone()), unique)
}

/// Computes the maximum allowed model weight footprint (bytes) under a given
/// load guardrail mode. Returns `None` when guardrails are `"off"` or no
/// memory measurements are available.
pub fn guardrail_budget_bytes(
    mode: &str,
    custom_max_bytes: Option<u64>,
    hw: &HardwareProfile,
) -> Option<u64> {
    let vram = hw.max_vram_bytes().unwrap_or(0);
    let ram = hw.total_ram_bytes.unwrap_or(0);
    match mode {
        "off" => None,
        "custom" => custom_max_bytes.filter(|b| *b > 0),
        "strict" => {
            if vram >= 4 * GIB {
                Some(vram.saturating_sub(GIB))
            } else if ram > 0 {
                Some(ram / 2)
            } else {
                None
            }
        }
        "balanced" => {
            if ram == 0 && vram == 0 {
                None
            } else if vram >= 4 * GIB {
                Some(vram.saturating_add(ram.saturating_mul(65) / 100))
            } else {
                Some(ram.saturating_mul(70) / 100)
            }
        }
        "relaxed" => {
            if ram == 0 && vram == 0 {
                None
            } else if vram >= 4 * GIB {
                Some(vram.saturating_add(ram.saturating_mul(85) / 100))
            } else {
                Some(ram.saturating_mul(85) / 100)
            }
        }
        _ => None,
    }
}

/// Enforces the user's saved `loadGuardrails` policy against the model's total
/// footprint (all GGUF shards summed).
pub fn enforce_load_guardrail(
    mode: &str,
    custom_max_bytes: Option<u64>,
    model_total_bytes: u64,
    hw: &HardwareProfile,
) -> Result<(), String> {
    let Some(budget) = guardrail_budget_bytes(mode, custom_max_bytes, hw) else {
        return Ok(());
    };
    if model_total_bytes <= budget {
        return Ok(());
    }
    let model_gb = model_total_bytes as f64 / GIB as f64;
    let budget_gb = budget as f64 / GIB as f64;
    Err(format!(
        "Load guardrails ({mode}) refused this model: it needs {model_gb:.1} GiB, above the {budget_gb:.1} GiB budget for this PC. Lower guardrails or pick a smaller quantization."
    ))
}

fn probe_memory_bytes() -> (Option<u64>, Option<u64>) {
    #[cfg(windows)]
    {
        #[repr(C)]
        struct MemoryStatusEx {
            dw_length: u32,
            dw_memory_load: u32,
            ull_total_phys: u64,
            ull_avail_phys: u64,
            ull_total_page_file: u64,
            ull_avail_page_file: u64,
            ull_total_virtual: u64,
            ull_avail_virtual: u64,
            ull_avail_extended_virtual: u64,
        }
        unsafe extern "system" {
            fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
        }
        let mut status = MemoryStatusEx {
            dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
            dw_memory_load: 0,
            ull_total_phys: 0,
            ull_avail_phys: 0,
            ull_total_page_file: 0,
            ull_avail_page_file: 0,
            ull_total_virtual: 0,
            ull_avail_virtual: 0,
            ull_avail_extended_virtual: 0,
        };
        // SAFETY: The initialized repr(C) MEMORYSTATUSEX has dwLength set
        // to its full size and is exclusively borrowed for this synchronous call.
        if unsafe { GlobalMemoryStatusEx(&mut status) } != 0 && status.ull_total_phys > 0 {
            return (Some(status.ull_total_phys), Some(status.ull_avail_phys));
        }
        (None, None)
    }
    #[cfg(not(windows))]
    {
        let Ok(text) = std::fs::read_to_string("/proc/meminfo") else {
            return (None, None);
        };
        let mut total = None;
        let mut avail = None;
        for line in text.lines() {
            if let Some(rest) = line.strip_prefix("MemTotal:") {
                total = rest.split_whitespace().next().and_then(|s| s.parse::<u64>().ok()).map(|kb| kb * 1024);
            } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
                avail = rest.split_whitespace().next().and_then(|s| s.parse::<u64>().ok()).map(|kb| kb * 1024);
            }
        }
        (total, avail)
    }
}

fn probe_gpus() -> (Vec<GpuAdapter>, Option<&'static str>) {
    #[cfg(windows)]
    {
        let gpus = windows_gpu::adapters();
        let source = (!gpus.is_empty()).then_some("driver_registry");
        (gpus, source)
    }
    #[cfg(not(windows))]
    {
        (Vec::new(), None)
    }
}

#[cfg(windows)]
#[path = "windows_gpu.rs"]
pub(crate) mod windows_gpu;

#[cfg(test)]
#[path = "hardware_tests.rs"]
mod tests;
