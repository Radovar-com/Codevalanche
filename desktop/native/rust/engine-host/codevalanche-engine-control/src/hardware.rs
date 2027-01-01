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
#[cfg(test)]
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
mod tests {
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
}
