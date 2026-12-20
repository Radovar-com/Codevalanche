use super::*;

/// Start the thread that watches the child slot. One place, because
/// [`SidecarSupervisor::adopt_with_policy`] and a manual recovery must produce
/// the same monitor.
pub(super) fn spawn_monitor(
    status: Arc<SidecarStatus>,
    slot: Arc<Mutex<Option<Box<dyn SupervisedChild>>>>,
    stop: Arc<AtomicBool>,
    events: Arc<Mutex<Option<SidecarEventSink>>>,
    terminal: Arc<TerminalNotice>,
    launch: SidecarLaunch,
    policy: SupervisorPolicy,
    transition: Option<Arc<Mutex<()>>>,
) -> Option<thread::JoinHandle<()>> {
    thread::Builder::new()
        .name("codevalanche-sidecar-supervisor".to_owned())
        .spawn(move || monitor_loop(status, slot, stop, events, terminal, launch, policy, transition))
        .ok()
}

impl SidecarSupervisor {
    /// Take ownership of an already-running, already-ready sidecar and start
    /// watching it.
    ///
    /// The FIRST child is not launched here on purpose: the boot spawns it
    /// inline so the splash can report readiness progress and so a first-launch
    /// failure is a boot error the user sees, not a restart the user never
    /// hears about.
    pub fn adopt(child: Box<dyn SupervisedChild>, launch: SidecarLaunch) -> Self {
        Self::adopt_with_policy(child, launch, SupervisorPolicy::default())
    }

    pub fn adopt_with_policy(
        child: Box<dyn SupervisedChild>,
        launch: SidecarLaunch,
        policy: SupervisorPolicy,
    ) -> Self {
        Self::build(Some(child), launch, policy, None)
    }

    pub(super) fn build(
        child: Option<Box<dyn SupervisedChild>>,
        launch: SidecarLaunch,
        policy: SupervisorPolicy,
        transition: Option<Arc<Mutex<()>>>,
    ) -> Self {
        let status = Arc::new(SidecarStatus::default());
        if let Some(child) = child.as_ref() {
            status.set_owned_process_identity(child.containment_identity());
            status.pid.store(child.pid(), Ordering::Release);
            status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
        } else {
            // The existing public bridge vocabulary stays unchanged. Dormant
            // is a demand-controller phase, not a new renderer status value.
            status.publish(SidecarPhase::Stopped, SidecarReason::Startup);
        }

        let slot: Arc<Mutex<Option<Box<dyn SupervisedChild>>>> = Arc::new(Mutex::new(child));
        let stop = Arc::new(AtomicBool::new(false));
        let events: Arc<Mutex<Option<SidecarEventSink>>> = Arc::new(Mutex::new(None));
        let terminal = Arc::new(TerminalNotice::default());

        // Pin the monotonic origin before anything can open a window against
        // it, so the first window's age is measured from a base that already
        // existed rather than from itself.
        let _ = monotonic_base();
        let monitor = spawn_monitor(
            status.clone(),
            slot.clone(),
            stop.clone(),
            events.clone(),
            terminal.clone(),
            launch.clone(),
            policy,
            transition.clone(),
        );

        Self {
            status,
            child: slot,
            stop,
            events,
            terminal,
            launch,
            policy,
            monitor: Arc::new(Mutex::new(monitor)),
            recovery: Arc::new(Mutex::new(None)),
            recovering: Arc::new(AtomicBool::new(false)),
            demand: None,
            demand_monitor: None,
            demand_transition: transition,
        }
    }

    /// The lock-free status handle. Cloned into the proxy and the
    /// `sidecar.getState` reader.
    pub fn status(&self) -> Arc<SidecarStatus> {
        self.status.clone()
    }

    pub fn snapshot(&self) -> SidecarStatusSnapshot {
        self.status.snapshot()
    }

    /// The pid of the child that is running right now. Changes across a
    /// restart, which is why nothing caches the boot's value.
    pub fn pid(&self) -> u32 {
        self.status.pid.load(Ordering::Acquire)
    }

    /// The last observed exit code, or `None` while a child is alive.
    ///
    /// Read from the published status rather than by probing the handle: the
    /// monitor already owns that question, and a second reader of the process
    /// handle is a second answer waiting to disagree.
    pub fn exit_code(&self) -> Option<u32> {
        let snapshot = self.status.snapshot();
        match snapshot.phase {
            SidecarPhase::Healthy | SidecarPhase::Starting => None,
            _ => snapshot.last_exit_code,
        }
    }

    /// Wire the declared `sidecar.onEvent` subscription.
    ///
    /// Called after the Studio window exists, because that is when there is
    /// somewhere to publish to. The current state is pushed immediately so a
    /// renderer that subscribes after a restart is not left with whatever it
    /// last read.
    pub fn set_event_sink(&self, sink: SidecarEventSink) {
        let snapshot = self.status.snapshot();
        if let Ok(mut guard) = self.events.lock() {
            *guard = Some(sink.clone());
        }
        sink(state_frame(&snapshot));
    }

    /// Wire what happens when the supervisor gives up (F-11).
    ///
    /// Called at the same moment as [`Self::set_event_sink`] — once the Studio
    /// window exists — and, like it, does not lose an edge that already
    /// happened: a supervisor that is ALREADY `dead` fires the handler on this
    /// call rather than staying silent forever.
    ///
    /// The handler runs at most once for the life of the supervisor, whatever
    /// order the wiring and the failure arrive in.
    pub fn set_terminal_handler(&self, handler: SidecarTerminalHandler) {
        self.terminal.arm(handler);
    }

    /// Whether the supervisor has given up. `sidecar.getState` reads this so a
    /// renderer can distinguish "restarting" from "not coming back" without
    /// having to interpret a phase string.
    pub fn is_terminal(&self) -> bool {
        self.snapshot().phase == SidecarPhase::Dead
    }

    /// Hand the budget back and try once more, because the user asked.
    ///
    /// Before this the ONLY way out of `dead` was relaunching the application
    /// by hand. The window (see the module header) means a healthy stretch
    /// gives the budget back on its own, so this is the case the window cannot
    /// cover: the supervisor has already given up, and the user has a reason to
    /// believe a fresh sidecar would work — the disk filled and was emptied,
    /// the port was taken and was freed, the machine woke up.
    ///
    /// NON-BLOCKING, AND THAT IS NOT AN OPTIMISATION. Every caller reaches this
    /// through `ShellState`'s runtime mutex, and the `sidecar.getState` reader
    /// takes that same mutex. A launch that waits for readiness can take
    /// seconds; holding a UI read behind it for that long is precisely the
    /// background-worker-blocks-the-Studio shape this module's header exists to
    /// prevent. So the transition is published here, the launch happens on a
    /// thread this supervisor owns, and the outcome arrives the way every other
    /// sidecar transition does — on the phase, and on `sidecar.onEvent`.
    ///
    /// Refuses to stack: a second request while one is in flight, or while a
    /// sidecar is running or already coming back, is [`ManualRestartOutcome::AlreadyRunning`]
    /// and not a second child.
    pub fn request_manual_restart(&self) -> ManualRestartOutcome {
        if self.stop.load(Ordering::Acquire) {
            return ManualRestartOutcome::Stopped;
        }
        if self.status.snapshot().phase != SidecarPhase::Dead {
            return ManualRestartOutcome::AlreadyRunning;
        }
        if self.recovering.swap(true, Ordering::AcqRel) {
            return ManualRestartOutcome::AlreadyRunning;
        }

        // The previous recovery's thread, if any, has finished — `recovering`
        // is false — so this only reaps its handle.
        let previous = self
            .recovery
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        drop(previous);

        self.status.clear_restart_budget();
        self.terminal.rearm();
        self.status
            .publish(SidecarPhase::Restarting, SidecarReason::Startup);
        let restarting = self.status.snapshot();
        crate::logging::warn(
            "sidecar restart requested",
            Some(json!({
                "restartsTotal": restarting.restarts_total,
                "lastExitCode": restarting.last_exit_code,
                "lastDeathReason": restarting.last_death_reason.map(SidecarReason::as_str),
            })),
        );
        publish_event(&self.events, &restarting);

        let status = self.status.clone();
        let slot = self.child.clone();
        let stop = self.stop.clone();
        let events = self.events.clone();
        let terminal = self.terminal.clone();
        let launch = self.launch.clone();
        let policy = self.policy;
        let monitor = self.monitor.clone();
        let recovering = self.recovering.clone();
        let transition = self.demand_transition.clone();
        let spawned = thread::Builder::new()
            .name("codevalanche-sidecar-recovery".to_owned())
            .spawn(move || {
                let _transition = transition.as_ref().map(|transition|
                    transition.lock().unwrap_or_else(std::sync::PoisonError::into_inner));
                // One attempt out of the FRESH window: a manual restart is a
                // restart, and pretending otherwise would let a user hold a
                // crash loop open one click at a time.
                let attempt = status.consume_attempt(policy.restart_window);
                match launch(&stop) {
                    Ok(child) => {
                        status.set_owned_process_identity(child.containment_identity());
                        let pid = child.pid();
                        // The shutdown check is INSIDE the slot lock, so a
                        // `shutdown` that already took the slot cannot have a
                        // replacement land in it afterwards.
                        let adopted = {
                            let mut guard = slot
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                            if stop.load(Ordering::Acquire) {
                                false
                            } else {
                                *guard = Some(child);
                                true
                            }
                        };
                        if !adopted {
                            recovering.store(false, Ordering::Release);
                            return;
                        }
                        status.pid.store(pid, Ordering::Release);
                        status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
                        let healthy = status.snapshot();
                        crate::logging::info(
                            "sidecar restarted by request",
                            Some(json!({
                                "pid": healthy.pid,
                                "restartAttempt": attempt,
                                "restartsTotal": healthy.restarts_total,
                            })),
                        );
                        publish_event(&events, &healthy);
                        // THE MONITOR HAS TO COME BACK. The one that gave up
                        // returned; without a new one the replacement would be
                        // unwatched, which is the F-11 zombie with extra steps.
                        let revived = spawn_monitor(
                            status.clone(),
                            slot,
                            stop,
                            events.clone(),
                            terminal,
                            launch,
                            policy,
                            transition.clone(),
                        );
                        let stale = monitor
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .replace(revived.expect("monitor thread"));
                        // The handle of the monitor that already returned.
                        // Joining it is immediate and keeps the OS thread from
                        // being leaked for the life of the application.
                        if let Some(stale) = stale {
                            let _ = stale.join();
                        }
                    }
                    Err(error) => {
                        crate::logging::error(
                            "sidecar restart by request failed",
                            Some(json!({ "error": error, "restartAttempt": attempt })),
                        );
                        if !stop.load(Ordering::Acquire) {
                            status.note_death(SidecarReason::RestartFailed);
                            let code = status.snapshot().last_exit_code.unwrap_or_default();
                            enter_terminal(
                                &status,
                                &events,
                                &terminal,
                                SidecarReason::RestartFailed,
                                code,
                            );
                        }
                    }
                }
                recovering.store(false, Ordering::Release);
            })
            .ok();
        match spawned {
            Some(handle) => {
                *self
                    .recovery
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(handle);
                ManualRestartOutcome::Accepted
            }
            None => {
                // A process that cannot spawn a thread cannot recover. Put the
                // terminal phase back rather than leaving `restarting` forever.
                self.status
                    .publish(SidecarPhase::Dead, SidecarReason::RestartFailed);
                self.recovering.store(false, Ordering::Release);
                ManualRestartOutcome::Stopped
            }
        }
    }

    /// Restart a sidecar that is running normally, because the person asked for
    /// it and then CONFIRMED it (L2-E).
    ///
    /// Before this, Help ▸ Restart Sidecar on a healthy service reached
    /// [`Self::request_manual_restart`], which refuses to stack a second child
    /// and answers `AlreadyRunning` — right for the recovery it is, and silence
    /// for a person who used the row because something felt stuck.
    ///
    /// NOT A SECOND LAUNCHER. The running child is ended through its own
    /// containment ([`SupervisedChild::request_exit`], non-blocking, so the slot
    /// lock is held for one call exactly as it is to read an exit code), and the
    /// monitor that is already watching it sees the exit on its next poll and
    /// runs the one replacement path a crash takes: reap and confirm the job
    /// empty, publish `restarting`, launch from the boot's recipe, publish
    /// `healthy`. That `healthy` frame names a new process, which is the edge
    /// the shell's account-session restore listens for (H95) — so the person
    /// keeps their session exactly as they do after a crash.
    ///
    /// The budget is handed back FIRST, as the recovery does: a restart the
    /// person asked for is not evidence of a crash loop and must never push a
    /// healthy service toward `dead`. Cleared before the child is ended, so the
    /// monitor's `consume_attempt` for this very restart lands in the fresh
    /// window rather than being wiped after it was counted.
    ///
    /// Only `commands::service_recovery` calls this, and only with the one-time
    /// ticket the shell issued when it answered that the service was healthy.
    /// The native Help row and the stopped-service page keep calling
    /// [`Self::request_manual_restart`]. A sidecar that is down is recovered
    /// exactly as that recovers it; one already coming back is left to finish.
    pub fn request_restart_while_healthy(&self) -> ManualRestartOutcome {
        if self.stop.load(Ordering::Acquire) {
            return ManualRestartOutcome::Stopped;
        }
        let _transition = if let Some(transition) = self.demand_transition.as_ref() {
            match transition.try_lock() {
                Ok(guard) => Some(guard),
                Err(_) => return ManualRestartOutcome::AlreadyRunning,
            }
        } else { None };
        match self.status.snapshot().phase {
            SidecarPhase::Dead => return self.request_manual_restart(),
            SidecarPhase::Healthy => {}
            _ => return ManualRestartOutcome::AlreadyRunning,
        }
        self.status.clear_restart_budget();
        let ended = {
            let mut guard = self
                .child
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.as_mut().is_some_and(|child| child.request_exit())
        };
        if !ended {
            return ManualRestartOutcome::AlreadyRunning;
        }
        let snapshot = self.status.snapshot();
        crate::logging::warn(
            "sidecar restart requested while healthy",
            Some(json!({
                "pid": snapshot.pid,
                "restartsTotal": snapshot.restarts_total,
            })),
        );
        ManualRestartOutcome::Accepted
    }

    /// Stop supervising and terminate the child.
    ///
    /// Idempotent, and called from `Drop`. The order matters: the flag first, so
    /// a monitor that is mid-backoff or mid-launch abandons its work rather than
    /// spawning a sidecar for an application that is going away.
    pub fn shutdown(&mut self) {
        if self.stop.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Some(demand) = self.demand.as_ref() {
            demand.stop();
        }
        if let Some(monitor) = self.demand_monitor.take() {
            monitor.thread().unpark();
            let _ = monitor.join();
        }
        self.status
            .publish(SidecarPhase::Stopped, SidecarReason::Shutdown);
        let monitor = self
            .monitor
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(monitor) = monitor {
            // Unpark also retains a token if shutdown wins the race with the
            // next wait. The launcher receives the same stop flag.
            monitor.thread().unpark();
            let _ = monitor.join();
        }
        // A manual recovery in flight is handed the same flag and abandons its
        // launch; joined so no launcher outlives the supervisor that asked.
        let recovery = self
            .recovery
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(recovery) = recovery {
            let _ = recovery.join();
        }
        // Dropping the containment handle terminates the job object, which is
        // what actually kills the tree.
        let taken = self
            .child
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        drop(taken);
        self.status.pid.store(0, Ordering::Release);
    }
}

impl Drop for SidecarSupervisor {
    fn drop(&mut self) {
        self.shutdown();
    }
}
