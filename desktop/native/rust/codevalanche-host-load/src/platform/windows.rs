//! The Windows probe: processor and memory from the kernel's counters, free
//! space per fixed volume, disk activity from PDH's `% Idle Time` per
//! physical disk. The app's and the runs' processes are read through
//! `codevalanche-own-processes`.
use std::collections::HashSet;
use std::path::PathBuf;

use windows_sys::Win32::Foundation::FILETIME;
use windows_sys::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumePathNameW};
use windows_sys::Win32::System::Performance::{
    PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW, PdhOpenQueryW, PDH_FMT_COUNTERVALUE_ITEM_W,
    PDH_FMT_DOUBLE, PDH_MORE_DATA,
};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::GetSystemTimes;

use codevalanche_own_processes::CpuSampler;

use crate::attribution::{self, RunRoot};
use crate::model::{DiskActivity, RawSample, VolumeReading};
use crate::sampler::Probe;
use crate::snapshot::Memory;

const DRIVE_FIXED: u32 = 3;

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn ticks(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

fn memory() -> Memory {
    let mut status = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    // SAFETY: `dwLength` is set as the call requires.
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
        return Memory::default();
    }
    let limit = status.ullTotalPageFile;
    let commit_percent = (limit > 0).then(|| {
        let used = limit.saturating_sub(status.ullAvailPageFile) as f64 * 100.0 / limit as f64;
        (used * 10.0).round() / 10.0
    });
    Memory { available_bytes: status.ullAvailPhys, total_bytes: status.ullTotalPhys, commit_percent }
}

fn volumes() -> Vec<VolumeReading> {
    // SAFETY: no arguments.
    let mask = unsafe { GetLogicalDrives() };
    let mut out = Vec::new();
    for (bit, letter) in ('A'..='Z').enumerate() {
        if mask & (1 << bit) == 0 {
            continue;
        }
        let mount = format!("{letter}:\\");
        if let Some(reading) = volume(&mount, true) {
            out.push(reading);
        }
    }
    out
}

fn volume(mount: &str, fixed_only: bool) -> Option<VolumeReading> {
    let path = wide(mount);
    // SAFETY: a NUL-terminated path.
    if fixed_only && unsafe { GetDriveTypeW(path.as_ptr()) } != DRIVE_FIXED {
        return None;
    }
    let (mut available, mut total) = (0u64, 0u64);
    // SAFETY: valid out-pointers; the last may be null.
    let ok = unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut available, &mut total, std::ptr::null_mut()) } != 0;
    (ok && total > 0).then(|| VolumeReading { mount: mount.to_owned(), free_bytes: available, total_bytes: total })
}

/// The volume a folder is on (`C:\`, or a mounted folder's root).
fn mount_of(path: &std::path::Path) -> Option<String> {
    let text = wide(&path.to_string_lossy());
    let mut buffer = [0u16; 1024];
    // SAFETY: a NUL-terminated path and a buffer of the length passed.
    let ok = unsafe { GetVolumePathNameW(text.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) } != 0;
    if !ok {
        return crate::model::mount_of_prefix(path);
    }
    let end = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
    Some(String::from_utf16_lossy(buffer.get(..end).unwrap_or_default()))
}

/// PDH `\PhysicalDisk(*)\% Idle Time`, English names (any Windows language).
struct DiskCounters {
    query: isize,
    counter: isize,
}

// SAFETY: PDH handles may be used from the thread that owns the probe; the
// probe moves into the sampling thread once and stays there.
unsafe impl Send for DiskCounters {}

impl DiskCounters {
    fn open() -> Option<Self> {
        let mut query = std::ptr::null_mut();
        // SAFETY: a live query (null data source) into a valid out-pointer.
        if unsafe { PdhOpenQueryW(std::ptr::null(), 0, &mut query) } != 0 {
            return None;
        }
        let path = wide("\\PhysicalDisk(*)\\% Idle Time");
        let mut counter = std::ptr::null_mut();
        // SAFETY: the query is open; the path is NUL-terminated.
        if unsafe { PdhAddEnglishCounterW(query, path.as_ptr(), 0, &mut counter) } != 0 {
            // SAFETY: closing the query just opened.
            unsafe { PdhCloseQuery(query) };
            return None;
        }
        // SAFETY: the first collection only sets the baseline.
        unsafe { PdhCollectQueryData(query) };
        Some(Self { query: query as isize, counter: counter as isize })
    }

    fn read(&mut self) -> Option<Vec<DiskActivity>> {
        let query = self.query as *mut std::ffi::c_void;
        let counter = self.counter as *mut std::ffi::c_void;
        // SAFETY: the query is open.
        if unsafe { PdhCollectQueryData(query) } != 0 {
            return None;
        }
        let (mut bytes, mut count) = (0u32, 0u32);
        // SAFETY: asking for the buffer size with a null buffer.
        let status = unsafe { PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut bytes, &mut count, std::ptr::null_mut()) };
        if status != PDH_MORE_DATA || bytes == 0 {
            return None;
        }
        // u64 storage keeps the items aligned.
        let mut buffer = vec![0u64; (bytes as usize).div_ceil(8)];
        let items = buffer.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>();
        // SAFETY: the buffer holds `bytes` bytes, as PDH asked.
        if unsafe { PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut bytes, &mut count, items) } != 0 {
            return None;
        }
        let mut out = Vec::new();
        for i in 0..count as usize {
            // SAFETY: PDH wrote `count` items into the buffer; names point inside it.
            let item = unsafe { &*items.add(i) };
            if item.FmtValue.CStatus != 0 {
                continue;
            }
            // SAFETY: a NUL-terminated name PDH wrote.
            let name = unsafe {
                let mut len = 0;
                while *item.szName.add(len) != 0 {
                    len += 1;
                }
                String::from_utf16_lossy(std::slice::from_raw_parts(item.szName, len))
            };
            if name == "_Total" {
                continue;
            }
            // "0 C: D:" -> ['C', 'D']
            let letters = name
                .split_whitespace()
                .filter_map(|part| {
                    let mut chars = part.chars();
                    let letter = chars.next()?;
                    (letter.is_ascii_alphabetic() && chars.next() == Some(':')).then(|| letter.to_ascii_uppercase())
                })
                .collect();
            // SAFETY: PDH_FMT_DOUBLE fills `doubleValue`.
            let idle = unsafe { item.FmtValue.Anonymous.doubleValue }.clamp(0.0, 100.0);
            out.push(DiskActivity { letters, active_percent: ((100.0 - idle) * 10.0).round() / 10.0 });
        }
        Some(out)
    }
}

impl Drop for DiskCounters {
    fn drop(&mut self) {
        // SAFETY: the query was opened by `open` and is closed once.
        unsafe { PdhCloseQuery(self.query as *mut std::ffi::c_void) };
    }
}

pub struct WindowsProbe {
    disks: Option<DiskCounters>,
    app_pid: u32,
    processes: CpuSampler,
}

impl WindowsProbe {
    pub fn new() -> Self {
        Self { disks: DiskCounters::open(), app_pid: std::process::id(), processes: CpuSampler::new() }
    }
}

impl Default for WindowsProbe {
    fn default() -> Self {
        Self::new()
    }
}

impl Probe for WindowsProbe {
    fn sample(&mut self, roots: &[RunRoot], used_paths: &[PathBuf]) -> RawSample {
        let (mut idle, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default());
        // SAFETY: three valid out-pointers.
        let ok = unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } != 0;
        let (cpu_idle, cpu_total) = if ok { (ticks(idle), ticks(kernel) + ticks(user)) } else { (0, 0) };

        let mut used_mounts: Vec<String> = Vec::new();
        let mut seen = HashSet::new();
        for path in used_paths {
            if let Some(mount) = mount_of(path) {
                if seen.insert(mount.to_ascii_lowercase()) {
                    used_mounts.push(mount);
                }
            }
        }
        let mut volumes = volumes();
        for mount in &used_mounts {
            if !volumes.iter().any(|v| v.mount.eq_ignore_ascii_case(mount)) {
                volumes.extend(volume(mount, false));
            }
        }

        let processes = attribution::read(&mut self.processes, roots, self.app_pid);

        RawSample {
            cpu_idle,
            cpu_total,
            memory: memory(),
            volumes,
            used_mounts,
            disks: self.disks.as_mut().and_then(DiskCounters::read),
            processes,
        }
    }
}
