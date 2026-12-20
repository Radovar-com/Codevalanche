//! n10 H2.4 (MANDAT-FINAL, H2): writing the state snapshot of a journal of
//! 200,000 events raises this process's memory by at most 150 MB, and by less
//! than half the state it writes (the whole-buffer write held about six copies
//! of it at once: 2.2 times the state plus three times its compressed form).
//!
//! Its own test binary: the memory read is the whole process's.
#[path = "support/n10_h2_journal.rs"]
mod journal;
use journal::*;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

const MB: u64 = 1024 * 1024;

/// Resident memory on Linux, private bytes on Windows.
fn memory_now() -> u64 {
    #[cfg(windows)]
    {
        #[repr(C)]
        #[derive(Default)]
        struct Counters {
            cb: u32,
            page_fault_count: u32,
            peak_working_set_size: usize,
            working_set_size: usize,
            quota_peak_paged_pool_usage: usize,
            quota_paged_pool_usage: usize,
            quota_peak_non_paged_pool_usage: usize,
            quota_non_paged_pool_usage: usize,
            pagefile_usage: usize,
            peak_pagefile_usage: usize,
            private_usage: usize,
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetCurrentProcess() -> isize;
            fn K32GetProcessMemoryInfo(process: isize, counters: *mut Counters, cb: u32) -> i32;
        }
        let mut counters = Counters { cb: std::mem::size_of::<Counters>() as u32, ..Default::default() };
        // SAFETY: the pseudo handle needs no closing; `counters` is a
        // PROCESS_MEMORY_COUNTERS_EX of the size `cb` names.
        let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) };
        assert!(ok != 0);
        counters.private_usage as u64
    }
    #[cfg(not(windows))]
    {
        let status = std::fs::read_to_string("/proc/self/status").unwrap();
        let kb: u64 = status.lines().find(|l| l.starts_with("VmRSS:")).unwrap().split_whitespace().nth(1).unwrap().parse().unwrap();
        kb * 1024
    }
}

/// Hands the heap that opening freed back to the system, so the start the
/// jump is read from is not padded with pages the write could reuse unseen.
fn release_free_heap() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> i32;
        }
        // SAFETY: glibc's malloc_trim takes a byte count and touches only free heap.
        unsafe { malloc_trim(0) };
    }
}

/// The highest memory seen, sampled every 2 ms, while `work` runs, over the start.
fn jump(work: impl FnOnce()) -> u64 {
    let start = memory_now();
    let peak = Arc::new(AtomicU64::new(start));
    let stop = Arc::new(AtomicBool::new(false));
    let sampler = {
        let (peak, stop) = (peak.clone(), stop.clone());
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                peak.fetch_max(memory_now(), Ordering::Relaxed);
                std::thread::sleep(Duration::from_millis(2));
            }
        })
    };
    work();
    stop.store(true, Ordering::Relaxed);
    sampler.join().unwrap();
    peak.load(Ordering::Relaxed).max(memory_now()).saturating_sub(start)
}

#[test]
fn n10_h2_05_snapshot_memory_jump_under_150mb() {
    let copy = copy();
    let store = open(&copy.root);
    // Settle what opening left behind before measuring.
    let snapshot = copy.root.join("events.state-snapshot.json");
    let before = std::fs::metadata(&snapshot).ok().map(|m| (m.len(), m.modified().unwrap()));
    std::thread::sleep(Duration::from_millis(200));
    release_free_heap();
    let jumped = jump(|| store.drain_for_shutdown().unwrap());
    drop(store);
    let after = std::fs::metadata(&snapshot).ok().map(|m| (m.len(), m.modified().unwrap()));
    assert!(after.is_some() && after != before, "the measured call wrote the snapshot: {before:?} -> {after:?}");
    let file = std::fs::read(&snapshot).unwrap();
    let envelope: Value = serde_json::from_slice(&file).unwrap();
    let raw = envelope["payload"]["rawBytes"].as_u64().unwrap();
    let compressed = envelope["payload"]["compressedBytes"].as_u64().unwrap();
    println!(
        "n10_h2_05: state {} MB ({} MB compressed); snapshot write jump {} MB",
        raw / MB,
        compressed / MB,
        jumped / MB
    );
    assert!(jumped <= 150 * MB, "the snapshot write raised memory by {} MB", jumped / MB);
    assert!(jumped * 2 < raw, "the jump ({} MB) is not below half the state ({} MB)", jumped / MB, raw / MB);
}
