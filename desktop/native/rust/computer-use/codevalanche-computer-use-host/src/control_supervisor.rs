// Transport/liveness adapter. All fencing, effects and owned cleanup belong
// exclusively to Sol09 NativeControl. No parallel epoch, ticket or latch.
use super::control_protocol::ControlView;
use crate::native_host::{ControlRequest, ControlScope, NativeControl, StopAck};
use codevalanche_computer_use_protocol::{ComputerUseError, StopReason};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering::SeqCst},
    Arc,
};
pub struct ControlSupervisor {
    port: NativeControl,
    worker_active: AtomicBool,
    last_native_seq: AtomicU64,
    controller_lost: AtomicBool,
}
impl ControlSupervisor {
    pub fn new(port: NativeControl) -> Arc<Self> {
        Arc::new(Self {
            port,
            worker_active: AtomicBool::new(false),
            last_native_seq: AtomicU64::new(0),
            controller_lost: AtomicBool::new(false),
        })
    }
    pub fn boot_id(&self) -> &str {
        self.port.host_epoch()
    }
    pub fn port(&self) -> NativeControl {
        self.port.clone()
    }
    pub fn worker_started(&self) {
        self.worker_active.store(true, SeqCst)
    }
    pub fn worker_finished(&self) {
        self.worker_active.store(false, SeqCst)
    }
    pub fn control(&self, request: ControlRequest) -> Result<StopAck, ComputerUseError> {
        self.last_native_seq.fetch_max(request.control_seq, SeqCst);
        self.port.control(request)
    }
    pub fn view(&self, receipt_seqs: &[u64]) -> ControlView {
        let snapshot = self.port.snapshot();
        // Host finalization can win before the next poll. The native epoch
        // retains its withdrawal reason even after its owner was retired.
        let reason = self.port.withdrawal_reason(snapshot.authority_epoch);
        let drained = !self.worker_active.load(SeqCst) && snapshot.owner.is_none();
        ControlView {
            snapshot,
            worker_drained: drained,
            withdrawal_reason: reason,
            receipts: receipt_seqs
                .iter()
                .filter_map(|seq| self.port.receipt(*seq))
                .collect(),
        }
    }
    pub fn controller_lost(&self) {
        self.controller_lost.store(true, SeqCst);
        self.tick();
    }
    /// Periodic, independent of SDK/worker. Only the same native authority is called.
    pub fn tick(&self) {
        if self.controller_lost.load(SeqCst) {
            let snapshot = self.port.snapshot();
            if !snapshot.admission_closed {
                let seq = self.last_native_seq.fetch_add(1, SeqCst) + 1;
                let _ = self.port.control(ControlRequest {
                    control_seq: seq,
                    scope: ControlScope {
                        host_epoch: snapshot.host_epoch,
                        generation: None,
                        run_id: None,
                        turn_id: None,
                        session_id: None,
                    },
                    authority_epoch: snapshot.authority_epoch,
                    reason: StopReason::OwnerExited,
                    deadline: 0,
                });
            }
        }
        self.port.wake_cleanup();
    }
}
