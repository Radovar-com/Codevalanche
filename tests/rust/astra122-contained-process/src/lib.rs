//! Runs the shell's actual containment owner and monitor without a webview.
#![allow(dead_code)]
// The integration tests link this real-source library normally. --all-targets
// also requests a library unit-test target; that unrelated target must not
// pull in the shell's full webview/business test suite through cfg(test).
#![cfg(not(test))]

#[path = "../../../../desktop/src-tauri/src/contained_process.rs"]
pub mod contained_process;
#[path = "../../../../desktop/src-tauri/src/sidecar_supervisor.rs"]
pub mod sidecar_supervisor;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/backend_owned_process.rs"]
mod backend_owned_process;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/agent_turn_custody.rs"]
mod agent_turn_custody;
pub mod proxy { pub const LIFECYCLE_CONCURRENCY: usize = 8; }
// The shell reaches the process tree through `crate::platform::process_tree`
// (src-tauri/src/platform.rs); the same alias, nothing substituted.
pub mod platform { pub(crate) use crate::contained_process as process_tree; }
// The sidecar monitor notes an unasked exit in the crash box. Like `logging`
// below, that record is the shell's diagnostics, not the process behavior
// under test, so it is a no-op here.
pub mod server_error_journal {
    pub mod crash_box { pub fn note_process_exit(_: &str, _: i64) {} }
}

pub mod logging {
    pub fn info(_: &str, _: Option<serde_json::Value>) {}
    pub fn warn(_: &str, _: Option<serde_json::Value>) {}
    pub fn error(_: &str, _: Option<serde_json::Value>) {}
}

pub fn confirm(child: &mut contained_process::ContainedChild, timeout: std::time::Duration)
    -> Result<(uuid::Uuid, u32), contained_process::ContainmentVerificationError>
{
    child.terminate_and_confirm_empty(timeout).map(|receipt| (receipt.identity(), receipt.root_pid()))
}
pub fn identity(child: &contained_process::ContainedChild) -> uuid::Uuid { child.identity() }
pub fn resume(child: &mut contained_process::ContainedChild) -> Result<(), contained_process::ContainmentError> { child.resume() }

pub struct Backend(std::sync::Arc<backend_owned_process::BackendOwnedProcess>);
impl Backend {
    pub fn new(piped: contained_process::ContainedPipedChild) -> Self {
        Self(backend_owned_process::BackendOwnedProcess::new(piped, std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false))))
    }
    pub fn resume(&self) -> Result<(), String> { self.0.resume() }
    pub fn cancel(&self) { self.0.cancel(); }
    pub fn write(&self, bytes: Vec<u8>) -> Result<(), &'static str> { self.0.write(bytes) }
    pub fn close_input(&self) { self.0.close_input(); }
    pub fn stop(&self) -> Result<(), contained_process::ContainmentVerificationError> { self.0.stop(std::time::Duration::from_secs(1)).map(|_| ()) }
    pub fn settled(&self) -> bool { self.0.physical_settled() }
    pub fn poll(&self, sequence: u64) -> serde_json::Value {
        self.0.io(&backend_owned_process::NativeIoRequest {
            generation: "fixture".into(), operation_id: "fixture".into(), permit_nonce: "fixture".into(),
            process_identity: self.0.identity(), sequence,
            command: backend_owned_process::NativeIoCommand::Poll { wait_ms: 50 },
            lane: backend_owned_process::NativeIoLane::Output,
        })
    }
}
