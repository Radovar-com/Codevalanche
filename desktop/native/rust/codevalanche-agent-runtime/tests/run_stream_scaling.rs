// The fixture owners remain the same; the regression samples the actual sink caller.
include!("run_admission.rs");
struct AllocationObserver;
thread_local! {static RUN_ALLOCATIONS:std::cell::Cell<Option<usize>>=const{std::cell::Cell::new(None)};}
fn count_allocation(n: usize) {
    let _ = RUN_ALLOCATIONS.try_with(|c| {
        if let Some(total) = c.get() {
            c.set(Some(total.saturating_add(n)))
        }
    });
}
// SAFETY: System retains all allocation and deallocation ownership. The counter
// only updates a non-allocating thread-local Cell on this test's actor thread.
unsafe impl std::alloc::GlobalAlloc for AllocationObserver {
    unsafe fn alloc(&self, l: std::alloc::Layout) -> *mut u8 {
        let p = unsafe { std::alloc::System.alloc(l) };
        count_allocation(l.size());
        p
    }
    unsafe fn alloc_zeroed(&self, l: std::alloc::Layout) -> *mut u8 {
        let p = unsafe { std::alloc::System.alloc_zeroed(l) };
        count_allocation(l.size());
        p
    }
    unsafe fn realloc(&self, p: *mut u8, l: std::alloc::Layout, n: usize) -> *mut u8 {
        let p = unsafe { std::alloc::System.realloc(p, l, n) };
        count_allocation(n);
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, l: std::alloc::Layout) {
        unsafe { std::alloc::System.dealloc(p, l) }
    }
}
#[global_allocator]
static ALLOCATIONS: AllocationObserver = AllocationObserver;
struct MeasuringActor(Arc<Mutex<Vec<usize>>>);
impl ActorFactory for MeasuringActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let samples = self.0.clone();
        std::thread::spawn(move || {
            for i in 0..42 {
                let event = json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"same fixed streamed fragment"}});
                let sample = i == 4 || i == 40;
                if sample {
                    RUN_ALLOCATIONS.with(|c| c.set(Some(0)));
                }
                resources.sink.commit(event).unwrap();
                if sample {
                    let bytes = RUN_ALLOCATIONS.with(|c| c.replace(None).unwrap());
                    samples.lock().unwrap().push(bytes);
                }
            }
            done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            })
            .unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}
#[test]
fn native_stream_append_work_does_not_scale_with_prior_run_history() {
    let samples = Arc::new(Mutex::new(vec![]));
    let (_temp, rt, ctx, run, _) =
        execution_fixture(Arc::new(MeasuringActor(samples.clone())), false);
    rt.execute(&ctx, &run).unwrap();
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.publication_error.is_none(), "{status:?}");
    let samples = samples.lock().unwrap();
    assert_eq!(samples.len(), 2);
    assert!(
        samples[1] <= samples[0] * 3 + 4096,
        "stream append allocation grew with history: {samples:?}"
    );
}
