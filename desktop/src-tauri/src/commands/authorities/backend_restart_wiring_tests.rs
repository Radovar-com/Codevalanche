use super::*;
use std::sync::atomic::{AtomicU32, Ordering as AtomicOrdering};
use std::time::{Duration, Instant};

use crate::sidecar_supervisor::{
    SidecarLaunch, SidecarPhase, SidecarSupervisor, SupervisedChild, SupervisorPolicy,
    MAX_SIDECAR_RESTARTS,
};

type ExitSlot = Arc<Mutex<Option<u32>>>;

/// A supervised child that is "running" until the test puts an exit code in
/// its slot, and that answers the containment questions the way the real
/// `ContainedChild` does: its own identity, and a receipt on termination.
/// Without the receipt the monitor keeps the handle and polls again forever,
/// so a fake with an identity and no receipt could never be restarted â€” and
/// the identity is exactly what the restart edge reads.
struct FakeSidecar {
    pid: u32,
    identity: uuid::Uuid,
    exit: ExitSlot,
}

impl SupervisedChild for FakeSidecar {
    fn containment_identity(&self) -> Option<uuid::Uuid> {
        Some(self.identity)
    }
    fn terminate_and_confirm_empty(
        &mut self,
        _timeout: Duration,
    ) -> Result<
        crate::contained_process::ContainmentReceipt,
        crate::contained_process::ContainmentVerificationError,
    > {
        Ok(crate::contained_process::ContainmentReceipt::for_fake_child(self.identity, self.pid))
    }
    fn pid(&self) -> u32 {
        self.pid
    }
    fn exit_code(&self) -> Option<u32> {
        *self
            .exit
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn fast_policy() -> SupervisorPolicy {
    SupervisorPolicy {
        poll_interval: Duration::from_millis(2),
        backoff: [Duration::from_millis(2); MAX_SIDECAR_RESTARTS as usize],
        restart_window: Duration::from_secs(600),
    }
}

fn wait_for(mut condition: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if condition() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    false
}

/// A real lifecycle control with no proxy and no packaged payload behind it.
/// Its `observe_native_process_event` is the call the observer returns early
/// on, which is the whole point of these tests.
fn real_control() -> Arc<backend_lifecycle_control::BackendLifecycleControl> {
    Arc::new(backend_lifecycle_control::BackendLifecycleControl::new(
        Arc::new(update::UpdateAuthorityImpl::new(update::UpdateConfig {
            proxy_origin: String::new(),
            user_data_path: PathBuf::new(),
            current_version: "fixture".to_owned(),
            handoff: None,
        })),
    ))
}

/// THE TEST THAT WOULD HAVE CAUGHT 0.2.7776.
///
/// The owner killed the sidecar by pid on the installed build; `main.log`
/// recorded `sidecar exited; restarting {restartAttempt:1}` and then
/// `sidecar restarted {pid:41648}`, and no account-restore line ever
/// followed â€” the replacement answered `401 central-account-session-expired`
/// 49 times in the next minute.
///
/// The cause is visible only through the real observer:
/// `BackendLifecycleControl::observe_native_process_event` answers the
/// FRAME'S OWN `ready` flag, not "this frame was fresh", so the observer's
/// `if !â€¦ { return; }` swallowed every not-ready frame and a restart
/// decision sitting after it could only ever see a sidecar coming up.
#[test]
fn a_supervised_restart_asks_for_the_account_session_exactly_once() {
    let restarts = Arc::new(AtomicU32::new(0));
    let counted = restarts.clone();
    let observer = backend_lifecycle_observer_for(
        real_control(),
        // No bootstrap config: this test is about the restart decision, and
        // a bootstrap would put a loopback request on a thread.
        None,
        Arc::new(move || {
            counted.fetch_add(1, AtomicOrdering::SeqCst);
        }),
    );

    let spawned: Arc<Mutex<Vec<ExitSlot>>> = Arc::new(Mutex::new(Vec::new()));
    let launch: SidecarLaunch = {
        let spawned = spawned.clone();
        Arc::new(move |_stop: &std::sync::atomic::AtomicBool| {
            let exit: ExitSlot = Arc::new(Mutex::new(None));
            let mut slots = spawned
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            slots.push(exit.clone());
            Ok(Box::new(FakeSidecar {
                pid: 2_000 + slots.len() as u32,
                // A fresh Job identity per spawn, exactly as `spawn_contained`
                // mints one. This is what tells a replacement from the boot.
                identity: uuid::Uuid::new_v4(),
                exit,
            }) as Box<dyn SupervisedChild>)
        })
    };

    let boot_exit: ExitSlot = Arc::new(Mutex::new(None));
    let supervisor = SidecarSupervisor::adopt_with_policy(
        Box::new(FakeSidecar {
            pid: 1_000,
            identity: uuid::Uuid::new_v4(),
            exit: boot_exit.clone(),
        }),
        launch,
        fast_policy(),
    );
    // Attaching replays the boot's own `ready` frame. It is not a restart.
    assert!(supervisor.status().set_native_lifecycle_observer(observer));
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(
        restarts.load(AtomicOrdering::SeqCst),
        0,
        "the boot's replayed ready frame was taken for a restart"
    );

    // THE DEATH. The real monitor loop reaps the child and launches a
    // replacement, publishing every frame the packaged shell publishes.
    *boot_exit
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(1);
    assert!(
        wait_for(|| {
            let snapshot = supervisor.snapshot();
            snapshot.phase == SidecarPhase::Healthy && snapshot.pid != 0 && snapshot.pid != 1_000
        }),
        "the killed sidecar was never replaced: {:?}",
        supervisor.snapshot()
    );
    assert!(
        wait_for(|| restarts.load(AtomicOrdering::SeqCst) >= 1),
        "the restarted sidecar was never handed the account session (H95)"
    );
    // â€¦and exactly once, however many frames one restart publishes.
    std::thread::sleep(Duration::from_millis(80));
    assert_eq!(
        restarts.load(AtomicOrdering::SeqCst),
        1,
        "one restart cost more than one account restore"
    );

    // A SECOND DEATH COSTS A SECOND RESTORE, AND NO MORE.
    let replaced_pid = supervisor.pid();
    let second_slot = spawned
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .first()
        .cloned()
        .expect("the replacement's exit slot");
    *second_slot
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(1);
    assert!(
        wait_for(|| {
            let snapshot = supervisor.snapshot();
            snapshot.phase == SidecarPhase::Healthy
                && snapshot.pid != 0
                && snapshot.pid != replaced_pid
        }),
        "the second sidecar was never replaced: {:?}",
        supervisor.snapshot()
    );
    assert!(wait_for(|| restarts.load(AtomicOrdering::SeqCst) >= 2));
    std::thread::sleep(Duration::from_millis(80));
    assert_eq!(restarts.load(AtomicOrdering::SeqCst), 2);
}

/// The identity rule on its own, stated in the terms the stream carries.
///
/// The `down` frame is a fallback for a platform that names no process; the
/// rule that fires in the packaged shell is "this ready frame names a
/// different process than the last ready one", which holds however many
/// frames another consumer has already eaten.
#[test]
fn a_ready_frame_naming_a_new_process_is_a_restart_even_with_no_down_frame() {
    let restarts = Arc::new(AtomicU32::new(0));
    let counted = restarts.clone();
    let observer = backend_lifecycle_observer_for(
        real_control(),
        None,
        Arc::new(move || {
            counted.fetch_add(1, AtomicOrdering::SeqCst);
        }),
    );
    let boot = uuid::Uuid::new_v4();
    let replacement = uuid::Uuid::new_v4();
    let frame = |sequence: u64, ready: bool, identity: uuid::Uuid| {
        crate::sidecar_supervisor::NativeSidecarLifecycleEvent {
            sequence,
            ready,
            process_identity: Some(identity),
            containment: None,
        }
    };

    // The boot, and the replay of it.
    observer(frame(1, true, boot));
    std::thread::sleep(Duration::from_millis(30));
    assert_eq!(restarts.load(AtomicOrdering::SeqCst), 0);

    // A ready frame for a DIFFERENT process, with nothing in between.
    observer(frame(2, true, replacement));
    assert!(wait_for(|| restarts.load(AtomicOrdering::SeqCst) == 1));

    // The same process saying ready again is not a second restart.
    observer(frame(3, true, replacement));
    std::thread::sleep(Duration::from_millis(30));
    assert_eq!(restarts.load(AtomicOrdering::SeqCst), 1);

    // A stale or replayed frame decides nothing.
    observer(frame(2, true, boot));
    std::thread::sleep(Duration::from_millis(30));
    assert_eq!(restarts.load(AtomicOrdering::SeqCst), 1);
}
