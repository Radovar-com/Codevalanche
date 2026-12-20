//! A worker's own conversation starts every `external_agent.run` in the
//! checkout its host assigned, the owner's direct messages included. A
//! checkout the host can no longer vouch for refuses the run: it never falls
//! back to the project's main folder. An explicit foreign folder keeps the
//! root-mismatch refusal.
include!("support/run_runtime.rs");
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};

const NONE: u8 = 0;
const ASSIGNED: u8 = 1;
const BROKEN: u8 = 2;

struct AssigningHost { inner: Arc<dyn NativeRunHost>, mode: Arc<AtomicU8>, checkout: PathBuf }
impl NativeRunHost for AssigningHost {
    fn lock_admission(&self, c: &AgentContext, s: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> { self.inner.lock_admission(c, s) }
    fn reserve(&self, c: &AgentContext, r: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> { self.inner.reserve(c, r) }
    fn recover(&self, c: &AgentContext, s: &RunScope, b: &Value) -> AgentResult<Arc<dyn RunReservation>> { self.inner.recover(c, s, b) }
    fn retained_handoff(&self, c: &AgentContext, a: &dyn RunReservation, b: &dyn RunReservation) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>> { self.inner.retained_handoff(c, a, b) }
    fn admits_checkout(&self, _: &AgentContext, _: &RunScope, folder: &std::path::Path) -> bool {
        self.mode.load(Ordering::Acquire) == ASSIGNED && folder == self.checkout
    }
    fn assigned_checkout(&self, _: &AgentContext, _: &RunScope) -> AgentResult<Option<PathBuf>> {
        match self.mode.load(Ordering::Acquire) {
            ASSIGNED => Ok(Some(self.checkout.clone())),
            BROKEN => Err(AgentError::new(409, "missions_checkout_invalid", "The worker's checkout is unavailable.")),
            _ => Ok(None),
        }
    }
}

fn fixture(initial: u8) -> (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String, Arc<AtomicU8>, PathBuf) {
    let mode = Arc::new(AtomicU8::new(initial));
    let checkout_dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap();
    let checkout = checkout_dir.path().to_path_buf();
    let (temp, rt, ctx, run, _) = execution_fixture_with_host(Arc::new(CompletedActor), false, {
        let mode = mode.clone();
        let checkout = checkout.clone();
        move |inner| Arc::new(AssigningHost { inner, mode, checkout })
    });
    std::mem::forget(checkout_dir);
    (temp, rt, ctx, run, mode, checkout)
}

fn requested_roots(rt: &NativeRuntime, run: &str) -> Vec<Value> {
    rt.store.read_run(run).unwrap().into_iter()
        .filter(|e| e["kind"] == "tool.requested" && e["payload"]["capabilityId"] == "external_agent.run")
        .map(|e| e["payload"]["input"]["workspaceRoot"].clone())
        .collect()
}

fn direct(rt: &NativeRuntime, ctx: &AgentContext, run: &str, id: &str, root: Option<&str>) -> AgentResult<()> {
    let mut input = json!({"prompt":"Direct owner message","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}});
    if let Some(root) = root { input["workspaceRoot"] = json!(root); }
    rt.request_tool(ctx, run, &json!({"toolCallId":id,"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":input})).map(|_| ())
}

#[test]
fn a_worker_conversation_without_a_folder_starts_in_its_assigned_checkout() {
    let (_temp, rt, _ctx, run, _mode, checkout) = fixture(ASSIGNED);
    assert_eq!(requested_roots(&rt, &run), vec![json!(checkout.display().to_string())]);
}

#[test]
fn a_direct_message_carrying_the_main_root_is_redirected_to_the_checkout() {
    let (temp, rt, ctx, run, mode, checkout) = fixture(NONE);
    // Without an assigned checkout the run keeps its own folder.
    assert_eq!(requested_roots(&rt, &run), vec![Value::Null]);
    mode.store(ASSIGNED, Ordering::Release);
    let main = temp.path().display().to_string();
    direct(&rt, &ctx, &run, "tool_direct_main", Some(&main)).unwrap();
    assert_eq!(requested_roots(&rt, &run)[1], json!(checkout.display().to_string()));
}

#[test]
fn a_checkout_the_host_cannot_vouch_for_refuses_instead_of_using_main() {
    let (temp, rt, ctx, run, mode, _checkout) = fixture(NONE);
    mode.store(BROKEN, Ordering::Release);
    let main = temp.path().display().to_string();
    let refused = direct(&rt, &ctx, &run, "tool_direct_broken", Some(&main)).unwrap_err();
    assert_eq!(refused.code, "missions_checkout_invalid");
    let refused = direct(&rt, &ctx, &run, "tool_direct_broken_implicit", None).unwrap_err();
    assert_eq!(refused.code, "missions_checkout_invalid");
    assert_eq!(requested_roots(&rt, &run).len(), 1, "a refused request journals nothing");
}

#[test]
fn an_explicit_foreign_folder_keeps_the_root_mismatch_refusal() {
    let (_temp, rt, ctx, run, mode, _checkout) = fixture(NONE);
    mode.store(ASSIGNED, Ordering::Release);
    let foreign = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let refused = direct(&rt, &ctx, &run, "tool_direct_foreign", Some(&foreign.path().display().to_string())).unwrap_err();
    assert_eq!(refused.code, "codevalanche_agent_run_workspace_root_mismatch");
}

/// 1.1.70.4 Astra #3: a conversation from 1.1.70.2 saved its copy's root;
/// resumed now, it runs in the project's subfolder inside that copy.
#[test]
fn n10_r10_03_a_saved_copy_root_resumes_in_the_assigned_subfolder() {
    struct SubfolderHost { inner: Arc<dyn NativeRunHost>, copy: PathBuf, assigned: Arc<std::sync::Mutex<Option<PathBuf>>> }
    impl NativeRunHost for SubfolderHost {
        fn lock_admission(&self, c: &AgentContext, s: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> { self.inner.lock_admission(c, s) }
        fn reserve(&self, c: &AgentContext, r: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> { self.inner.reserve(c, r) }
        fn recover(&self, c: &AgentContext, s: &RunScope, b: &Value) -> AgentResult<Arc<dyn RunReservation>> { self.inner.recover(c, s, b) }
        fn retained_handoff(&self, c: &AgentContext, a: &dyn RunReservation, b: &dyn RunReservation) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>> { self.inner.retained_handoff(c, a, b) }
        fn admits_checkout(&self, _: &AgentContext, _: &RunScope, folder: &std::path::Path) -> bool {
            folder.starts_with(&self.copy)
        }
        fn assigned_checkout(&self, _: &AgentContext, _: &RunScope) -> AgentResult<Option<PathBuf>> { Ok(self.assigned.lock().unwrap().clone()) }
    }
    let copy_dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap();
    let copy = copy_dir.path().to_path_buf();
    let sub = copy.join("app");
    std::fs::create_dir_all(&sub).unwrap();
    let assigned = Arc::new(std::sync::Mutex::new(None));
    let (_temp, rt, ctx, run, _) = execution_fixture_with_host(Arc::new(CompletedActor), false, {
        let (copy, assigned) = (copy.clone(), assigned.clone());
        move |inner| Arc::new(SubfolderHost { inner, copy, assigned })
    });
    *assigned.lock().unwrap() = Some(sub.clone());
    direct(&rt, &ctx, &run, "tool_resumed_from_1_1_70_2", Some(&copy.display().to_string())).unwrap();
    assert_eq!(requested_roots(&rt, &run).last().unwrap(), &json!(sub.display().to_string()), "the project's subfolder, not the copy's root");
    let ancestor = copy.parent().unwrap().display().to_string();
    let refused = direct(&rt, &ctx, &run, "tool_foreign_ancestor", Some(&ancestor)).unwrap_err();
    assert_eq!(refused.code, "codevalanche_agent_run_workspace_root_mismatch");
}
