//! Windows control for only this generated test process and its owned children.
use std::{ffi::c_void, io, os::windows::io::AsRawHandle, process::Child};
type Handle = *mut c_void;
const ABOVE_NORMAL: u32 = 0x8000;
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> Handle;
    fn GetProcessId(process: Handle) -> u32;
    fn GetProcessAffinityMask(process: Handle, mask: *mut usize, system_mask: *mut usize) -> i32;
    fn SetProcessAffinityMask(process: Handle, mask: usize) -> i32;
    fn GetPriorityClass(process: Handle) -> u32;
    fn SetPriorityClass(process: Handle, class: u32) -> i32;
    fn GetLogicalProcessorInformationEx(
        relationship: u32,
        buffer: *mut c_void,
        returned_length: *mut u32,
    ) -> i32;
}
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProcessState {
    pub pid: u32,
    pub affinity_mask_hex: String,
    pub system_mask_hex: String,
    pub priority_class: u32,
    pub priority_name: &'static str,
}
fn inspect(handle: Handle, expected_pid: u32) -> io::Result<(ProcessState, usize)> {
    // Handles originate only from GetCurrentProcess or std::process::Child.
    let pid = unsafe { GetProcessId(handle) };
    if pid == 0 {
        return Err(io::Error::last_os_error());
    }
    if pid != expected_pid {
        return Err(io::Error::other("Owned test PID/handle mismatch"));
    }
    let mut mask = 0;
    let mut system_mask = 0;
    if unsafe { GetProcessAffinityMask(handle, &mut mask, &mut system_mask) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let priority = unsafe { GetPriorityClass(handle) };
    if priority == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((
        ProcessState {
            pid,
            affinity_mask_hex: format!("0x{mask:x}"),
            system_mask_hex: format!("0x{system_mask:x}"),
            priority_class: priority,
            priority_name: match priority {
                ABOVE_NORMAL => "AboveNormal",
                0x20 => "Normal",
                0x40 => "Idle",
                0x4000 => "BelowNormal",
                0x80 => "High",
                0x100 => "Realtime",
                _ => "Other",
            },
        },
        mask,
    ))
}
fn apply(
    handle: Handle,
    expected_pid: u32,
    mask: usize,
) -> io::Result<(ProcessState, ProcessState, usize)> {
    let (before, old_mask) = inspect(handle, expected_pid)?;
    if mask.count_ones() != 4 || mask & old_mask != mask {
        return Err(io::Error::other(
            "Fixed four CPUs must be allowed by the owned process",
        ));
    }
    if unsafe { SetProcessAffinityMask(handle, mask) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { SetPriorityClass(handle, ABOVE_NORMAL) } == 0 {
        let error = io::Error::last_os_error();
        unsafe { SetProcessAffinityMask(handle, old_mask) };
        return Err(error);
    }
    let after = match inspect(handle, expected_pid) {
        Ok((after, actual_mask)) if actual_mask == mask && after.priority_class == ABOVE_NORMAL => {
            after
        }
        result => {
            unsafe {
                SetPriorityClass(handle, before.priority_class);
                SetProcessAffinityMask(handle, old_mask);
            }
            return Err(match result {
                Err(error) => error,
                _ => io::Error::other("Windows did not apply the owned-process control regime"),
            });
        }
    };
    Ok((before, after, old_mask))
}
pub(super) struct CurrentProcessGuard {
    pub mask: usize,
    pub selected_logical_cpus: Vec<u32>,
    pub selected_physical_core_indices: Option<Vec<usize>>,
    pub before: ProcessState,
    pub actual: ProcessState,
    old_mask: usize,
    restored: bool,
}
impl CurrentProcessGuard {
    pub fn start() -> io::Result<Self> {
        let handle = unsafe { GetCurrentProcess() };
        let pid = std::process::id();
        let (_, allowed) = inspect(handle, pid)?;
        let selected: Vec<u32> = (0..usize::BITS)
            .filter(|bit| allowed & (1usize << bit) != 0)
            .take(4)
            .collect();
        if selected.len() != 4 {
            return Err(io::Error::other(
                "Control needs at least four already allowed logical CPUs",
            ));
        }
        let mask = selected
            .iter()
            .fold(0usize, |mask, bit| mask | (1usize << bit));
        let (before, actual, old_mask) = apply(handle, pid, mask)?;
        Ok(Self {
            mask,
            selected_logical_cpus: selected,
            selected_physical_core_indices: None,
            before,
            actual,
            old_mask,
            restored: false,
        })
    }
    pub fn start_four_distinct_physical(mask: usize) -> io::Result<Self> {
        let handle = unsafe { GetCurrentProcess() };
        let pid = std::process::id();
        let (_, original_allowed) = inspect(handle, pid)?;
        if mask.count_ones() != 4 || mask & original_allowed != mask {
            return Err(io::Error::other(
                "Predeclared mask needs four CPUs in the original allowed mask",
            ));
        }
        let selected: Vec<u32> = (0..usize::BITS)
            .filter(|bit| mask & (1usize << bit) != 0)
            .collect();
        let topology = physical_topology()?;
        let mut physical = vec![];
        for bit in &selected {
            let core = topology
                .iter()
                .find(|core| core.group == 0 && core.logical_cpus.contains(bit))
                .ok_or_else(|| {
                    io::Error::other("Predeclared logical CPU has no processor-core topology entry")
                })?;
            if physical.contains(&core.physical_core_index) {
                return Err(io::Error::other(
                    "Predeclared CPUs contain SMT siblings instead of four distinct physical cores",
                ));
            }
            physical.push(core.physical_core_index);
        }
        let (before, actual, old_mask) = apply(handle, pid, mask)?;
        Ok(Self {
            mask,
            selected_logical_cpus: selected,
            selected_physical_core_indices: Some(physical),
            before,
            actual,
            old_mask,
            restored: false,
        })
    }
    pub fn inspect_current(&self) -> io::Result<ProcessState> {
        inspect(unsafe { GetCurrentProcess() }, std::process::id()).map(|(state, _)| state)
    }
    pub fn configure_child(&self, child: &Child) -> io::Result<(ProcessState, ProcessState)> {
        let (before, actual, _) = apply(child.as_raw_handle() as Handle, child.id(), self.mask)?;
        Ok((before, actual))
    }
    pub fn inspect_child(&self, child: &Child) -> io::Result<ProcessState> {
        inspect(child.as_raw_handle() as Handle, child.id()).map(|(state, _)| state)
    }
    pub fn restore(mut self) -> io::Result<ProcessState> {
        let handle = unsafe { GetCurrentProcess() };
        if unsafe { SetPriorityClass(handle, self.before.priority_class) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if unsafe { SetProcessAffinityMask(handle, self.old_mask) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let (state, mask) = inspect(handle, std::process::id())?;
        if mask != self.old_mask || state.priority_class != self.before.priority_class {
            return Err(io::Error::other(
                "Owned caller process settings were not restored",
            ));
        }
        self.restored = true;
        Ok(state)
    }
}
impl Drop for CurrentProcessGuard {
    fn drop(&mut self) {
        if !self.restored {
            unsafe {
                SetPriorityClass(GetCurrentProcess(), self.before.priority_class);
                SetProcessAffinityMask(GetCurrentProcess(), self.old_mask);
            }
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PhysicalCoreGroup {
    physical_core_index: usize,
    group: u16,
    mask_hex: String,
    logical_cpus: Vec<u32>,
}
fn physical_topology() -> io::Result<Vec<PhysicalCoreGroup>> {
    let mut bytes = 0u32;
    let first = unsafe { GetLogicalProcessorInformationEx(0, std::ptr::null_mut(), &mut bytes) };
    if first != 0 || bytes == 0 || io::Error::last_os_error().raw_os_error() != Some(122) {
        return Err(io::Error::other("Windows core topology size query failed"));
    }
    let word = std::mem::size_of::<usize>();
    let mut storage = vec![0usize; (bytes as usize).div_ceil(word)];
    if unsafe { GetLogicalProcessorInformationEx(0, storage.as_mut_ptr().cast(), &mut bytes) } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let data = unsafe { std::slice::from_raw_parts(storage.as_ptr().cast::<u8>(), bytes as usize) };
    let mut offset = 0;
    let mut core_index = 0;
    let mut cores = vec![];
    while offset < data.len() {
        if data.len() - offset < 32 {
            return Err(io::Error::other("Incomplete Windows core topology record"));
        }
        let relationship = u32::from_ne_bytes(data[offset..offset + 4].try_into().unwrap());
        let size = u32::from_ne_bytes(data[offset + 4..offset + 8].try_into().unwrap()) as usize;
        if relationship != 0 || size < 32 || size > data.len() - offset {
            return Err(io::Error::other("Invalid Windows core topology record"));
        }
        let count = u16::from_ne_bytes(data[offset + 30..offset + 32].try_into().unwrap()) as usize;
        let stride = word + 8;
        if count == 0 || count > (size - 32) / stride {
            return Err(io::Error::other("Invalid Windows core group count"));
        }
        for index in 0..count {
            let at = offset + 32 + index * stride;
            let mask = usize::from_ne_bytes(data[at..at + word].try_into().unwrap());
            let group = u16::from_ne_bytes(data[at + word..at + word + 2].try_into().unwrap());
            cores.push(PhysicalCoreGroup {
                physical_core_index: core_index,
                group,
                mask_hex: format!("0x{mask:x}"),
                logical_cpus: (0..usize::BITS)
                    .filter(|bit| mask & (1usize << bit) != 0)
                    .collect(),
            });
        }
        core_index += 1;
        offset += size;
    }
    Ok(cores)
}
// A measurement: it needs four physical cores, and hosted machines have two.
#[cfg(feature = "voice-measurements")]
#[test]
fn read_only_windows_physical_core_topology_and_future_candidate() {
    let _lock = super::WHISPER_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let (caller, allowed) = inspect(unsafe { GetCurrentProcess() }, std::process::id()).unwrap();
    let cores = physical_topology().unwrap();
    let candidate: Vec<(usize, u32)> = cores
        .iter()
        .filter(|core| core.group == 0)
        .filter_map(|core| {
            core.logical_cpus
                .iter()
                .copied()
                .find(|bit| allowed & (1usize << bit) != 0)
                .map(|bit| (core.physical_core_index, bit))
        })
        .take(4)
        .collect();
    assert_eq!(
        candidate.len(),
        4,
        "Four distinct physical cores are not available in the current process group"
    );
    let mask = candidate
        .iter()
        .fold(0usize, |mask, (_, bit)| mask | (1usize << bit));
    let receipt = serde_json::json!({"protocol":"Read-only GetLogicalProcessorInformationEx(RelationProcessorCore); this does not change any process or the completed control regime","caller":caller,"physicalCoreGroups":cores,"futureCandidate":{"physicalCoreAndLogicalCpu":candidate,"affinityMaskHex":format!("0x{mask:x}"),"notApplied":true},"completedControlMask":"0xf","completedControlDataUnchanged":true});
    std::fs::write(
        super::root().join("scratchpad/fn4a-whisper-test/windows-core-topology.json"),
        serde_json::to_vec_pretty(&receipt).unwrap(),
    )
    .unwrap();
    println!("{receipt}");
}

// A measurement: it pins this process to four physical cores, and hosted machines have two.
#[cfg(feature = "voice-measurements")]
#[test]
fn fixed_four_physical_regime_applies_and_restores_only_the_owned_caller() {
    let _lock = super::WHISPER_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let regime = CurrentProcessGuard::start_four_distinct_physical(0x55).unwrap();
    assert_eq!(regime.selected_logical_cpus, vec![0, 2, 4, 6]);
    assert_eq!(
        regime
            .selected_physical_core_indices
            .as_ref()
            .unwrap()
            .len(),
        4
    );
    let before = regime.before.clone();
    let actual = regime.inspect_current().unwrap();
    assert_eq!(actual.affinity_mask_hex, "0x55");
    assert_eq!(actual.priority_class, ABOVE_NORMAL);
    let restored = regime.restore().unwrap();
    assert_eq!(restored.affinity_mask_hex, before.affinity_mask_hex);
    assert_eq!(restored.priority_class, before.priority_class);
    let receipt = serde_json::json!({"protocol":"Small owned-process-only setup verification, no Whisper call and no latency measurement","predeclaredMask":"0x55","logicalCpus":[0,2,4,6],"distinctPhysicalCoreValidation":true,"before":before,"actual":actual,"restored":restored});
    std::fs::write(
        super::root().join("scratchpad/fn4a-whisper-test/four-physical-setup.json"),
        serde_json::to_vec_pretty(&receipt).unwrap(),
    )
    .unwrap();
    println!("{receipt}");
}
