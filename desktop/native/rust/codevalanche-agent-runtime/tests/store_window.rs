use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
use serde_json::json;
struct Allocations;
thread_local! {static COUNT:std::cell::Cell<Option<usize>>=const{std::cell::Cell::new(None)};}
fn observe(size: usize) {
    let _ = COUNT.try_with(|count| {
        if let Some(total) = count.get() {
            count.set(Some(total.saturating_add(size)));
        }
    });
}
// SAFETY: System retains all allocation ownership; the counter only touches a thread-local Cell.
unsafe impl std::alloc::GlobalAlloc for Allocations {
    unsafe fn alloc(&self, layout: std::alloc::Layout) -> *mut u8 {
        let pointer = unsafe { std::alloc::System.alloc(layout) };
        observe(layout.size());
        pointer
    }
    unsafe fn alloc_zeroed(&self, layout: std::alloc::Layout) -> *mut u8 {
        let pointer = unsafe { std::alloc::System.alloc_zeroed(layout) };
        observe(layout.size());
        pointer
    }
    unsafe fn realloc(&self, pointer: *mut u8, layout: std::alloc::Layout, size: usize) -> *mut u8 {
        let pointer = unsafe { std::alloc::System.realloc(pointer, layout, size) };
        observe(size);
        pointer
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: std::alloc::Layout) {
        unsafe { std::alloc::System.dealloc(pointer, layout) }
    }
}
#[global_allocator]
static ALLOCATIONS: Allocations = Allocations;
const NOW: &str = "2026-10-29T00:00:00.000Z";
#[test]
fn bounded_wire_window_reports_full_pending_range_without_copying_old_payloads() {
    let root = std::env::var_os("FN3_TEST_ROOT")
        .expect("FN3_TEST_ROOT must identify an owned temporary directory");
    let temp = tempfile::tempdir_in(root).unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "window-fixture".into(),
        external_key: None,
        created_at: NOW.into(),
    })
    .unwrap();
    store.append("run-window","run.started",&json!({"actor":{"id":"fixture-user","kind":"local_user"},"workspace":{"id":"fixture-workspace"},"permissionSnapshot":[]}),NOW).unwrap();
    for _ in 0..4 {
        store
            .append(
                "run-window",
                "run.checkpointed",
                &json!({"padding":"x".repeat(512*1024)}),
                NOW,
            )
            .unwrap();
    }
    for n in 0..70 {
        store
            .append("run-window", "run.checkpointed", &json!({"n":n}), NOW)
            .unwrap();
    }
    COUNT.with(|count| count.set(Some(0)));
    let result = store.read_window_for_wire("run-window", 5, 3);
    let allocated = COUNT.with(|count| count.replace(None).unwrap());
    let window = result.unwrap().unwrap();
    assert!(
        allocated < 128 * 1024,
        "small tail allocated {allocated} bytes after2MiB history"
    );
    assert_eq!(window.pending_count, 70);
    assert_eq!(window.head_sequence, 75);
    assert_eq!(
        window
            .events
            .iter()
            .map(|event| event.try_value().unwrap()["seq"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        vec![6, 7, 8]
    );
    assert_eq!(window.started_at.as_deref(), Some(NOW));
    assert!(!window.terminal);
    let empty = store
        .read_window_for_wire("run-window", 75, 64)
        .unwrap()
        .unwrap();
    assert_eq!(empty.pending_count, 0);
    assert!(empty.events.is_empty());
    let pressure = store
        .read_window_for_wire("run-window", 5, 0)
        .unwrap()
        .unwrap();
    assert_eq!(pressure.pending_count, 70);
    assert!(pressure.events.is_empty());
    store
        .append("run-window", "run.finished", &json!({}), NOW)
        .unwrap();
    assert!(
        store
            .read_window_for_wire("run-window", 75, 64)
            .unwrap()
            .unwrap()
            .terminal
    );
    assert!(store
        .read_window_for_wire("run-missing", 0, 64)
        .unwrap()
        .is_none());
}
