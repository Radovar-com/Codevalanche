//! This binary deliberately contains just one test. Count requested Rust
//! allocations, independently of platform heap retention and other suites.
use codevalanche_agent_durable_writer::Journal;
use serde_json::json;
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

struct CountingSystem;
static LIVE: AtomicUsize = AtomicUsize::new(0);

#[global_allocator]
static ALLOC: CountingSystem = CountingSystem;

// SAFETY: all allocations and frees are forwarded to System with the original
// layout. The counters never allocate and record no addresses or contents.
unsafe impl GlobalAlloc for CountingSystem {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            LIVE.fetch_add(layout.size(), Relaxed);
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) };
        LIVE.fetch_sub(layout.size(), Relaxed);
    }
}

#[test]
fn archive_masks_live_only_as_long_as_the_last_verifier() {
    let dir = tempfile::tempdir().unwrap();
    let journal = Journal::open(&dir.path().join("journal"), "2026-01-01T00:00:00Z", "archive-test").unwrap();
    let event = |size| json!({"kind":"tool.stdout", "payload":{
        "chunk":format!("{} password=synthetic-value-001", " ".repeat(size))
    }});
    let inputs = [event(12), event(65537)];
    let before = LIVE.load(Relaxed);
    let first = journal.record_verifier();
    let other = first.clone();
    let masked = inputs.each_ref().map(|event| first.mask_event(event).unwrap());
    assert!(masked.iter().all(|v| !v["payload"]["chunk"].as_str().unwrap().contains("synthetic-value")));
    drop(first);
    let warm = LIVE.load(Relaxed);
    for (event, expected) in inputs.iter().zip(&masked) {
        assert_eq!(&other.mask_event(event).unwrap(), expected);
    }
    drop(other);
    let released = LIVE.load(Relaxed);
    eprintln!("archive masks before={before} warm={warm} after={released}");
    // Allow the small shared trigger and both returned strings.
    assert!(released <= before + 2 * 1024 * 1024, "archive-only patterns retained");
    let next = journal.record_verifier();
    for (event, expected) in inputs.iter().zip(&masked) {
        assert_eq!(&next.mask_event(event).unwrap(), expected);
    }
}
