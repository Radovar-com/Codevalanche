//! Allocation counts on the production Undo planner. This test binary has
//! its own allocator, independent of the application and the other tests.
use codevalanche_agent_runtime::workspace::undo;
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::time::Instant;

thread_local! {
    static COST: Cell<Option<(usize, usize)>> = const { Cell::new(None) };
}
fn charge(bytes: usize) {
    let _ = COST.try_with(|cost| {
        if let Some((n, total)) = cost.get() {
            cost.set(Some((n.saturating_add(1), total.saturating_add(bytes))));
        }
    });
}

struct Counter;
// SAFETY: all requests go unchanged to System. Counting uses only a
// non-allocating thread-local cell on the thread making the request.
unsafe impl GlobalAlloc for Counter {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        charge(layout.size());
        unsafe { System.alloc(layout) }
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        charge(layout.size());
        unsafe { System.alloc_zeroed(layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        charge(size);
        unsafe { System.realloc(ptr, layout, size) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}
#[global_allocator]
static COUNTER: Counter = Counter;

fn measured(call: impl FnOnce() -> Value) -> (Value, usize, usize, u128) {
    COST.with(|c| c.set(Some((0, 0))));
    let start = Instant::now();
    let result = call();
    let micros = start.elapsed().as_micros();
    let (n, bytes) = COST.with(|c| c.replace(None).unwrap());
    (result, n, bytes, micros)
}

#[test]
fn undo_preparation_scoped_plan_avoids_allocating_unrelated_groups() {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("projects"), profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"), tenant_id: "local-dev".into(), owner_id: "local-user".into(),
        now: "2026-12-19T00:00:00.000Z".into(), authorization: None,
    };
    std::fs::create_dir_all(&ctx.home_dir).unwrap();
    let m = registry::handle(&ctx, "POST", None, &Default::default(), &json!({"name":"Undo fixture"})).unwrap()["workspace"].clone();
    let file = ctx.metadata_root(&m).unwrap().join(".creator/operation-history.json");
    for size in [1, 1000] {
        let entries: Vec<_> = (0..size).map(|i| json!({
            "id":format!("entry-{i}"), "workspaceId":m["id"], "operationRunId":format!("external_turn-{i}"),
            "operationKind":"EditText", "path":"file.txt", "status":"applied", "reason":"Edit",
            "createdAt":ctx.now, "inverseOperations":[{"kind":"RestoreFile","path":"file.txt","content":"x".repeat(4096)}],
            "postOperationState":[{"path":"file.txt","contentSha256":"a".repeat(64)}]
        })).collect();
        let data = serde_json::to_vec_pretty(&json!({"version":1,"entries":entries})).unwrap();
        std::fs::write(&file, &data).unwrap();
        let mut savings = vec![];
        for i in 0..if std::env::var_os("UNDO_TIMINGS").is_some() { 7 } else { 1 } {
            let measure = |run| measured(|| undo::plan(&ctx, &m, run).unwrap());
            let (all, scoped) = if i % 2 == 0 {
                (measure(None), measure(Some("turn-0")))
            } else {
                let scoped = measure(Some("turn-0"));
                (measure(None), scoped)
            };
            assert_eq!(all.0, scoped.0);
            assert_eq!(scoped.0["operationRunId"], "external_turn-0");
            eprintln!("undo_plan size={size} source={} all_alloc={} all_bytes={} all_us={} scoped_alloc={} scoped_bytes={} scoped_us={}",
                data.len(), all.1, all.2, all.3, scoped.1, scoped.2, scoped.3);
            savings.push(all.1.saturating_sub(scoped.1));
        }
        if size == 1000 {
            assert!(savings.iter().all(|n| *n >= 999), "expected to skip at least one allocation per unrelated group: {savings:?}");
        }
    }
}
