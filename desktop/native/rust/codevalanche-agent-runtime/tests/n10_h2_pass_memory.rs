//! n10 H2.4: a compaction pass that runs on its own never holds two indexes
//! at once. On the owner's copy the PC's pass jumped 3.2 GiB: after the swap
//! the store rebuilt its index while the old one was still held. Here the
//! pass's jump stays under half of what the opened store holds (one index)
//! and under 200 MB on the 200,000-event journal (it was 713 MB). Each step is
//! printed.
//!
//! Its own test binary: the memory read is the whole process's.
#[path = "support/n10_h2_journal.rs"]
mod journal;
use journal::*;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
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
fn n10_h2_08_a_pass_never_holds_two_indexes() {
    let copy = copy();
    release_free_heap();
    let bare = memory_now();
    let store = open(&copy.root);
    std::thread::sleep(Duration::from_millis(200));
    release_free_heap();
    let opened = memory_now().saturating_sub(bare) / MB;
    println!("n10_h2_08: opened store holds +{opened} MB");
    std::thread::sleep(Duration::from_millis(200));
    release_free_heap();
    let start = memory_now();
    let peak = Arc::new(AtomicU64::new(start));
    let steps = Arc::new(Mutex::new(Vec::<(String, u64, u128)>::new()));
    let began = std::time::Instant::now();
    let hook = {
        let (peak, steps) = (peak.clone(), steps.clone());
        Arc::new(move |step: &str| {
            let now = memory_now();
            let top = peak.swap(now, Ordering::Relaxed).max(now);
            steps.lock().unwrap().push((step.to_owned(), top.saturating_sub(start) / MB, began.elapsed().as_millis()));
            false
        })
    };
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
    let result = store.compact_journal(codevalanche_agent_runtime::journal_compaction::CompactionOptions { fault: Some(hook), ..options() }).unwrap();
    stop.store(true, Ordering::Relaxed);
    sampler.join().unwrap();
    let end = peak.load(Ordering::Relaxed).max(memory_now()).saturating_sub(start) / MB;
    println!("n10_h2_08: {} / {}; before {} MB after {:?}", result.outcome, result.reason, result.before_bytes / MB, result.after_bytes.map(|b| b / MB));
    for (step, mb, ms) in steps.lock().unwrap().iter() {
        println!("n10_h2_08: peak up to {step}: +{mb} MB, at {ms} ms");
    }
    println!("n10_h2_08: peak after the last step: +{end} MB");
    assert_eq!((result.outcome, result.reason.as_str()), ("committed", "archived"));
    assert!(end * 2 < opened, "the pass raised memory by {end} MB, the opened store holds {opened} MB");
    assert!(end <= 200, "the pass raised memory by {end} MB");
}
