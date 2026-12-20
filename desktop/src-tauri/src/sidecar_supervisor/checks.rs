use super::*;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::time::Instant;

    /// A process that is alive until the test says otherwise. No Node, no port,
    /// no job object — the POLICY is what is under test.
    struct FakeChild {
        pid: u32,
        exit: Arc<Mutex<Option<u32>>>,
        dropped: Arc<AtomicUsize>,
    }

    impl SupervisedChild for FakeChild {
        fn pid(&self) -> u32 {
            self.pid
        }

        fn exit_code(&self) -> Option<u32> {
            *self
                .exit
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        }

        /// What `TerminateJobObject(job, 1)` does to the real child: the
        /// process is gone, with exit code 1, the next time anyone asks.
        fn request_exit(&mut self) -> bool {
            *self
                .exit
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(1);
            true
        }
    }

    impl Drop for FakeChild {
        fn drop(&mut self) {
            self.dropped.fetch_add(1, Ordering::AcqRel);
        }
    }

    /// One fake child's exit slot: `None` while it is "running".
    type ExitSlot = Arc<Mutex<Option<u32>>>;

    struct Fixture {
        /// The exit slot of every child the launcher has produced, in order.
        exits: Arc<Mutex<Vec<ExitSlot>>>,
        launches: Arc<AtomicUsize>,
        dropped: Arc<AtomicUsize>,
        /// When set, the launcher refuses instead of producing a child.
        refuse: Arc<AtomicBool>,
    }

    impl Fixture {
        fn new() -> Self {
            Self {
                exits: Arc::new(Mutex::new(Vec::new())),
                launches: Arc::new(AtomicUsize::new(0)),
                dropped: Arc::new(AtomicUsize::new(0)),
                refuse: Arc::new(AtomicBool::new(false)),
            }
        }

        fn first_child(&self) -> Box<dyn SupervisedChild> {
            self.make(1_000)
        }

        fn make(&self, pid: u32) -> Box<dyn SupervisedChild> {
            let exit = Arc::new(Mutex::new(None));
            self.exits
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(exit.clone());
            Box::new(FakeChild {
                pid,
                exit,
                dropped: self.dropped.clone(),
            })
        }

        fn launcher(&self) -> SidecarLaunch {
            let exits = self.exits.clone();
            let launches = self.launches.clone();
            let dropped = self.dropped.clone();
            let refuse = self.refuse.clone();
            Arc::new(move |_stop: &AtomicBool| {
                let index = launches.fetch_add(1, Ordering::AcqRel) + 1;
                if refuse.load(Ordering::Acquire) {
                    return Err("sidecar_readiness_failed:http_503".to_owned());
                }
                let exit = Arc::new(Mutex::new(None));
                exits
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push(exit.clone());
                Ok(Box::new(FakeChild {
                    pid: 2_000 + index as u32,
                    exit,
                    dropped: dropped.clone(),
                }) as Box<dyn SupervisedChild>)
            })
        }

        /// Kill the n-th child produced so far (0-based).
        fn kill(&self, index: usize, code: u32) {
            let exits = self
                .exits
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *exits[index]
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(code);
        }

        fn children(&self) -> usize {
            self.exits
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .len()
        }
    }

    /// A window far longer than any test that uses this helper can run, so
    /// "inside the window" is what every pre-existing test keeps measuring.
    const LONG_WINDOW: Duration = Duration::from_secs(600);

    /// Short enough to age out between two deliberate sleeps, long enough that
    /// a loaded machine cannot age it out by accident inside one burst of
    /// kills. A burst spends ~2ms polls and ~2ms backoffs, so a whole budget
    /// burns in single-digit milliseconds — the 400ms here is the headroom for
    /// a machine running the rest of this suite in parallel, and it is what
    /// keeps "one burst, one window" from being a coin flip.
    const TEST_WINDOW: Duration = Duration::from_millis(400);

    fn fast_policy() -> SupervisorPolicy {
        windowed_policy(LONG_WINDOW)
    }

    fn windowed_policy(restart_window: Duration) -> SupervisorPolicy {
        SupervisorPolicy {
            poll_interval: Duration::from_millis(2),
            backoff: [Duration::from_millis(2); MAX_SIDECAR_RESTARTS as usize],
            restart_window,
        }
    }

    fn wait_for(mut condition: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if condition() {
                return true;
            }
            thread::sleep(Duration::from_millis(2));
        }
        false
    }

    #[test]
    fn a_crashed_sidecar_is_replaced_and_the_app_becomes_healthy_again() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        assert_eq!(supervisor.snapshot().phase, SidecarPhase::Healthy);
        assert_eq!(supervisor.pid(), 1_000);
        assert_eq!(supervisor.exit_code(), None);

        fixture.kill(0, 7);

        // A LIVE pid that is not the dead one. `!= 1_000` alone would also
        // accept the momentary 0 the supervisor publishes while the old child
        // is being reaped, and this test is about the REPLACEMENT.
        assert!(
            wait_for(|| {
                let snapshot = supervisor.snapshot();
                snapshot.phase == SidecarPhase::Healthy
                    && snapshot.pid != 0
                    && snapshot.pid != 1_000
            }),
            "the crashed sidecar was never replaced: {:?}",
            supervisor.snapshot()
        );
        let snapshot = supervisor.snapshot();
        assert_eq!(snapshot.restart_attempt, 1);
        assert_eq!(snapshot.max_restarts, MAX_SIDECAR_RESTARTS);
        assert_eq!(snapshot.reason, SidecarReason::Ready);
        assert_eq!(fixture.launches.load(Ordering::Acquire), 1);
        // A healthy shell reports no exit code even though one was observed:
        // the process answering right now has not exited.
        assert_eq!(supervisor.exit_code(), None);
    }

    #[test]
    fn the_restart_is_bounded_and_the_shell_says_so_instead_of_looping() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );

        // Kill every child as soon as it appears, MAX + 1 times.
        for generation in 0..=MAX_SIDECAR_RESTARTS as usize {
            assert!(
                wait_for(|| fixture.children() > generation),
                "generation {generation} was never launched"
            );
            fixture.kill(generation, 9);
        }

        assert!(
            wait_for(|| supervisor.snapshot().phase == SidecarPhase::Dead),
            "the supervisor never stopped: {:?}",
            supervisor.snapshot()
        );
        let snapshot = supervisor.snapshot();
        assert_eq!(snapshot.reason, SidecarReason::RestartLimitReached);
        assert_eq!(snapshot.restart_attempt, MAX_SIDECAR_RESTARTS);
        assert_eq!(snapshot.last_exit_code, Some(9));
        assert_eq!(supervisor.exit_code(), Some(9));

        // The ceiling is real: no further launch happens no matter how long we
        // wait, and the counter never runs past the maximum the renderer
        // contract permits.
        let launches = fixture.launches.load(Ordering::Acquire);
        thread::sleep(Duration::from_millis(60));
        assert_eq!(fixture.launches.load(Ordering::Acquire), launches);
        assert_eq!(launches, MAX_SIDECAR_RESTARTS as usize);
        assert!(supervisor.snapshot().restart_attempt <= MAX_SIDECAR_RESTARTS);
    }

    /// A terminal handler that records every call, so "exactly once" is a
    /// counted fact rather than an absence of noise.
    fn recording_handler() -> (
        SidecarTerminalHandler,
        Arc<Mutex<Vec<SidecarStatusSnapshot>>>,
    ) {
        let seen: Arc<Mutex<Vec<SidecarStatusSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = seen.clone();
        let handler: SidecarTerminalHandler = Arc::new(move |snapshot| {
            recorded
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(snapshot);
        });
        (handler, seen)
    }

    fn calls(seen: &Arc<Mutex<Vec<SidecarStatusSnapshot>>>) -> Vec<SidecarStatusSnapshot> {
        seen.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// F-11. The acceptance run's fourth kill left the shell running with zero
    /// sidecar processes and a port refusing connections; the only thing that
    /// happened was a log line. The supervisor now hands that ending to the
    /// shell, which puts it on screen (owner decision 2026-09-21: the window
    /// stays open and offers Help ▸ Restart Sidecar; it used to be a bounded
    /// fatal teardown that exited). Nothing the SUPERVISOR does changed with
    /// it, which is why every assertion below is the one it always was.
    #[test]
    fn exhausting_the_restart_budget_hands_the_shell_a_terminal_ending() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        let (handler, seen) = recording_handler();
        supervisor.set_terminal_handler(handler);
        assert!(
            calls(&seen).is_empty(),
            "a healthy supervisor is not terminal"
        );
        assert!(!supervisor.is_terminal());

        for generation in 0..=MAX_SIDECAR_RESTARTS as usize {
            assert!(
                wait_for(|| fixture.children() > generation),
                "generation {generation} was never launched"
            );
            fixture.kill(generation, 9);
        }

        assert!(
            wait_for(|| !calls(&seen).is_empty()),
            "the shell was never told the sidecar is gone: {:?}",
            supervisor.snapshot()
        );
        let observed = calls(&seen);
        assert_eq!(observed.len(), 1, "the ending fired more than once");
        assert_eq!(observed[0].phase, SidecarPhase::Dead);
        assert_eq!(observed[0].reason, SidecarReason::RestartLimitReached);
        assert_eq!(observed[0].restart_attempt, MAX_SIDECAR_RESTARTS);
        assert_eq!(observed[0].last_exit_code, Some(9));
        // The pid is cleared before the ending, so nothing downstream can be
        // told to wait for a process that is not there.
        assert_eq!(observed[0].pid, 0);
        assert!(supervisor.is_terminal());

        // And it stays once: the monitor has returned, so nothing can fire again.
        thread::sleep(Duration::from_millis(60));
        assert_eq!(calls(&seen).len(), 1);
    }

    /// The OTHER terminal branch — a replacement that never comes up — must end
    /// the same way. Before F-11 these were two separate code paths and neither
    /// of them ended anything.
    #[test]
    fn a_launch_that_never_comes_up_also_reaches_the_shell_as_terminal() {
        let fixture = Fixture::new();
        fixture.refuse.store(true, Ordering::Release);
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        let (handler, seen) = recording_handler();
        supervisor.set_terminal_handler(handler);
        fixture.kill(0, 1);

        assert!(
            wait_for(|| !calls(&seen).is_empty()),
            "a permanently failing launch never reached the shell: {:?}",
            supervisor.snapshot()
        );
        let observed = calls(&seen);
        assert_eq!(observed.len(), 1);
        assert_eq!(observed[0].phase, SidecarPhase::Dead);
        assert_eq!(observed[0].reason, SidecarReason::RestartFailed);
    }

    /// THE EDGE THAT WOULD OTHERWISE BE LOST. The handler is wired when the
    /// Studio window exists, which is later than the supervisor starts, so a
    /// sidecar that dies for good during boot must fire on wiring — not stay
    /// silent, which is the exact zombie shape F-11 measured.
    #[test]
    fn a_supervisor_that_died_before_the_shell_wired_up_fires_on_wiring() {
        let fixture = Fixture::new();
        fixture.refuse.store(true, Ordering::Release);
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        fixture.kill(0, 4);
        assert!(
            wait_for(|| supervisor.snapshot().phase == SidecarPhase::Dead),
            "the supervisor never gave up: {:?}",
            supervisor.snapshot()
        );

        let (handler, seen) = recording_handler();
        supervisor.set_terminal_handler(handler);
        assert!(
            wait_for(|| !calls(&seen).is_empty()),
            "the already-terminal state was dropped"
        );
        let observed = calls(&seen);
        assert_eq!(observed.len(), 1, "the already-terminal state fired twice");
        assert_eq!(observed[0].phase, SidecarPhase::Dead);
        assert_eq!(observed[0].reason, SidecarReason::RestartFailed);
    }

    /// Wiring twice — a re-created window, a second registration — must not
    /// produce two teardowns.
    #[test]
    fn the_terminal_ending_fires_once_however_many_handlers_are_wired() {
        let fixture = Fixture::new();
        fixture.refuse.store(true, Ordering::Release);
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        let (first, first_seen) = recording_handler();
        supervisor.set_terminal_handler(first);
        fixture.kill(0, 5);
        assert!(
            wait_for(|| !calls(&first_seen).is_empty()),
            "the first handler never fired"
        );

        let (second, second_seen) = recording_handler();
        supervisor.set_terminal_handler(second);
        thread::sleep(Duration::from_millis(30));
        assert_eq!(calls(&first_seen).len(), 1);
        assert_eq!(
            calls(&second_seen).len(),
            0,
            "a second wiring re-triggered an ending that already happened"
        );
    }

    /// An ordinary shutdown is not a failure. `Drop` must not report the
    /// terminal ending on its way out — which would have torn the application
    /// down before 2026-09-21, and now would put a "the service stopped" page
    /// over a window that is already closing.
    #[test]
    fn an_ordinary_shutdown_is_not_a_terminal_ending() {
        let fixture = Fixture::new();
        let mut supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        let (handler, seen) = recording_handler();
        supervisor.set_terminal_handler(handler);
        supervisor.shutdown();
        thread::sleep(Duration::from_millis(30));
        assert_eq!(supervisor.snapshot().phase, SidecarPhase::Stopped);
        assert!(!supervisor.is_terminal());
        assert!(
            calls(&seen).is_empty(),
            "closing the window reported a terminal ending"
        );
    }

    /// A restart that succeeds inside the budget is not terminal, so a single
    /// crash must never end the application.
    #[test]
    fn a_recovered_crash_never_reaches_the_terminal_handler() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        let (handler, seen) = recording_handler();
        supervisor.set_terminal_handler(handler);
        fixture.kill(0, 7);
        assert!(
            wait_for(|| {
                let snapshot = supervisor.snapshot();
                snapshot.phase == SidecarPhase::Healthy
                    && snapshot.pid != 0
                    && snapshot.pid != 1_000
            }),
            "the crashed sidecar was never replaced"
        );
        thread::sleep(Duration::from_millis(30));
        assert!(
            calls(&seen).is_empty(),
            "a recovered crash ended the application"
        );
    }

    #[test]
    fn a_launch_that_never_comes_up_ends_as_restart_failed_rather_than_restarting_forever() {
        let fixture = Fixture::new();
        fixture.refuse.store(true, Ordering::Release);
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        fixture.kill(0, 1);

        assert!(
            wait_for(|| supervisor.snapshot().phase == SidecarPhase::Dead),
            "a permanently failing launch never settled: {:?}",
            supervisor.snapshot()
        );
        assert_eq!(supervisor.snapshot().reason, SidecarReason::RestartFailed);
        assert_eq!(
            fixture.launches.load(Ordering::Acquire),
            MAX_SIDECAR_RESTARTS as usize,
            "the failing launch was retried past its ceiling"
        );
    }

    #[test]
    fn every_transition_reaches_the_sidecar_on_event_subscription() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        let frames: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = frames.clone();
        supervisor.set_event_sink(Arc::new(move |frame| {
            recorded
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(frame);
        }));

        let statuses = || -> Vec<String> {
            frames
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .iter()
                .map(|frame| frame["status"].as_str().unwrap_or_default().to_owned())
                .collect()
        };

        // Subscribing publishes the current state immediately, so a renderer
        // that attaches after a restart is not left with a stale read.
        assert_eq!(statuses(), vec!["healthy".to_owned()]);

        fixture.kill(0, 3);
        assert!(
            wait_for(|| statuses().len() >= 3),
            "restart transitions never reached the subscription: {:?}",
            statuses()
        );
        let seen = statuses();
        assert_eq!(seen[1], "restarting");
        assert_eq!(seen[2], "healthy");

        // Every frame is a complete, contract-shaped sidecar state.
        for frame in frames
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
        {
            let object = frame.as_object().expect("frame object");
            assert_eq!(object.len(), 7, "unexpected event shape: {frame}");
            for key in [
                "status",
                "restartAttempt",
                "maxRestarts",
                "reason",
                "proxyState",
                "identityMode",
                "sessionState",
            ] {
                assert!(object.contains_key(key), "{key} missing from {frame}");
            }
            assert!(
                object["restartAttempt"].as_u64().unwrap_or(u64::MAX)
                    <= object["maxRestarts"].as_u64().unwrap_or_default(),
                "a frame reported more restarts than its own ceiling: {frame}"
            );
        }
    }

    /// THE LOCK RULE, PROVEN. `sidecar.getState` and the proxy read the status
    /// while the monitor is holding the child slot. If the status ever moved
    /// behind that mutex this test deadlocks or times out, which is exactly the
    /// failure the module header exists to prevent.
    #[test]
    fn the_status_is_readable_while_the_supervisor_holds_its_child_lock() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        let status = supervisor.status();
        let held = supervisor
            .child
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);

        let reader = {
            let status = status.clone();
            thread::spawn(move || status.snapshot())
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        while !reader.is_finished() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(2));
        }
        assert!(
            reader.is_finished(),
            "reading the sidecar status blocked on the supervisor's own lock"
        );
        let snapshot = reader.join().expect("status reader");
        assert_eq!(snapshot.phase, SidecarPhase::Healthy);
        drop(held);
    }

    #[test]
    fn shutdown_stops_supervising_and_never_launches_a_replacement() {
        let fixture = Fixture::new();
        let mut supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        supervisor.shutdown();
        assert_eq!(supervisor.snapshot().phase, SidecarPhase::Stopped);
        assert_eq!(supervisor.snapshot().reason, SidecarReason::Shutdown);
        // The adopted child was terminated with the supervisor.
        assert_eq!(fixture.dropped.load(Ordering::Acquire), 1);

        // An exit observed after shutdown is not a crash to recover from.
        fixture.kill(0, 0);
        thread::sleep(Duration::from_millis(40));
        assert_eq!(fixture.launches.load(Ordering::Acquire), 0);
        // Idempotent.
        supervisor.shutdown();
        assert_eq!(supervisor.snapshot().phase, SidecarPhase::Stopped);
    }

    #[test]
    fn the_state_frame_is_exactly_the_renderer_contract_shape() {
        let frame = state_frame(&SidecarStatusSnapshot {
            phase: SidecarPhase::Restarting,
            reason: SidecarReason::ProcessExit,
            restart_attempt: 2,
            max_restarts: MAX_SIDECAR_RESTARTS,
            // The budget fields exist on the snapshot and must NOT reach the
            // frame: the bridge validates it as an exact seven-key object on
            // both sides, so a widened frame is a refused frame.
            restarts_total: 9,
            budget_window_started_unix_ms: Some(1_758_000_000_000),
            last_death_reason: Some(SidecarReason::ProcessExit),
            last_exit_code: Some(1),
            pid: 0,
        });
        assert_eq!(
            frame,
            json!({
                "status": "restarting",
                "restartAttempt": 2,
                "maxRestarts": MAX_SIDECAR_RESTARTS,
                "reason": "process_exit",
                "proxyState": "unknown",
                "identityMode": "unknown",
                "sessionState": "unknown",
            })
        );
        // The pid and the exit code are shell diagnostics and never cross the
        // bridge: a renderer that learned the pid could aim at the process.
        let text = frame.to_string();
        assert!(!text.contains("pid"));
        assert!(!text.contains("exitCode"));
        // The budget is shell diagnostics too. It reaches its readers through
        // the snapshot and `main.log`, never through a frame the bridge would
        // refuse for having an eighth key.
        assert!(!text.contains("restartsTotal"));
        assert!(!text.contains("budgetWindow"));
        assert!(!text.contains("lastDeathReason"));
    }

    #[test]
    fn recovery_is_the_only_phase_a_request_should_wait_for() {
        let snapshot = |phase| SidecarStatusSnapshot {
            phase,
            reason: SidecarReason::ProcessExit,
            restart_attempt: 1,
            max_restarts: MAX_SIDECAR_RESTARTS,
            restarts_total: 1,
            budget_window_started_unix_ms: Some(1_758_000_000_000),
            last_death_reason: Some(SidecarReason::ProcessExit),
            last_exit_code: None,
            pid: 0,
        };
        assert!(snapshot(SidecarPhase::Restarting).is_recovering());
        assert!(snapshot(SidecarPhase::Starting).is_recovering());
        assert!(!snapshot(SidecarPhase::Healthy).is_recovering());
        assert!(!snapshot(SidecarPhase::Dead).is_recovering());
        assert!(!snapshot(SidecarPhase::Stopped).is_recovering());
    }

    // ------------------------------------------------------------------
    // THE WINDOW (ZCode audit, 2026-09-21).
    //
    // The budget used to be counted over the life of the process, so three
    // unrelated crashes days apart ended the application. These prove the
    // ceiling still stops a loop, and no longer stops a long uptime.
    // ------------------------------------------------------------------

    /// Drive a supervisor until it has given up, killing each generation the
    /// moment it appears — the shape of a real crash loop.
    fn exhaust_the_budget(fixture: &Fixture, supervisor: &SidecarSupervisor) {
        for generation in 0..=MAX_SIDECAR_RESTARTS as usize {
            assert!(
                wait_for(|| fixture.children() > generation),
                "generation {generation} was never launched"
            );
            fixture.kill(generation, 9);
        }
        assert!(
            wait_for(|| supervisor.snapshot().phase == SidecarPhase::Dead),
            "the supervisor never gave up: {:?}",
            supervisor.snapshot()
        );
    }

    /// A REAL loop still ends the application, and the terminal snapshot now
    /// carries the whole budget rather than a bare "3 of 3".
    #[test]
    fn deaths_inside_one_window_still_end_the_application() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(LONG_WINDOW),
        );
        exhaust_the_budget(&fixture, &supervisor);

        let snapshot = supervisor.snapshot();
        assert_eq!(snapshot.reason, SidecarReason::RestartLimitReached);
        assert_eq!(snapshot.restart_attempt, MAX_SIDECAR_RESTARTS);
        assert_eq!(snapshot.restarts_total, MAX_SIDECAR_RESTARTS);
        assert_eq!(snapshot.last_death_reason, Some(SidecarReason::ProcessExit));
        assert!(
            snapshot.budget_window_started_unix_ms.is_some(),
            "the window that was exhausted is not reported: {snapshot:?}"
        );
        assert_eq!(
            fixture.launches.load(Ordering::Acquire),
            MAX_SIDECAR_RESTARTS as usize
        );
    }

    /// THE DEFECT'S REGRESSION TEST. Five deaths — more than the ceiling — each
    /// one separated by a whole window, are five unrelated crashes and not a
    /// loop. Before the window this bricked the application on the fourth.
    #[test]
    fn deaths_spread_beyond_the_window_never_exhaust_the_budget() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(TEST_WINDOW),
        );

        const DEATHS: usize = 5;
        for generation in 0..DEATHS {
            assert!(
                wait_for(|| fixture.children() > generation),
                "generation {generation} was never launched"
            );
            // A LIVE pid THAT IS NOT THE ONE WE JUST KILLED. Waiting on
            // `healthy` alone is satisfied by the generation still on the
            // status until the monitor's next poll notices the exit, which
            // would read the budget a restart too early.
            let killed = supervisor.pid();
            fixture.kill(generation, 7);
            assert!(
                wait_for(|| {
                    let snapshot = supervisor.snapshot();
                    snapshot.phase == SidecarPhase::Healthy
                        && snapshot.pid != 0
                        && snapshot.pid != killed
                }),
                "death {generation} was not recovered: {:?}",
                supervisor.snapshot()
            );
            // Never more than ONE restart charged at a time: each death opens
            // its own window, because the last one aged out while the sidecar
            // was serving.
            assert!(
                supervisor.snapshot().restart_attempt <= 1,
                "death {generation} was charged to the previous window: {:?}",
                supervisor.snapshot()
            );
            assert!(!supervisor.is_terminal());
            // Longer than the window, so the next death starts a fresh one.
            thread::sleep(TEST_WINDOW + Duration::from_millis(50));
        }

        let snapshot = supervisor.snapshot();
        assert_eq!(snapshot.phase, SidecarPhase::Healthy);
        assert_eq!(
            snapshot.restarts_total, DEATHS as u32,
            "the lifetime count stopped being the honest one"
        );
        assert_eq!(fixture.launches.load(Ordering::Acquire), DEATHS);
    }

    /// THE AMNESTY. Two crashes in a burst spend two thirds of the budget; a
    /// sidecar that then simply serves for a whole window gets it back, and the
    /// snapshot says so without anyone having to ask.
    #[test]
    fn a_healthy_stretch_gives_the_budget_back() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(TEST_WINDOW),
        );

        for generation in 0..2usize {
            assert!(wait_for(|| fixture.children() > generation));
            // The pid of the generation being killed, so the wait below cannot
            // be satisfied by the status this kill has not reached yet.
            let killed = supervisor.pid();
            fixture.kill(generation, 3);
            assert!(wait_for(|| {
                let snapshot = supervisor.snapshot();
                snapshot.phase == SidecarPhase::Healthy
                    && snapshot.pid != 0
                    && snapshot.pid != killed
            }));
        }
        let spent = supervisor.snapshot();
        assert_eq!(
            spent.restart_attempt, 2,
            "the burst was not charged to one window"
        );
        assert!(spent.budget_window_started_unix_ms.is_some());

        assert!(
            wait_for(|| supervisor.snapshot().restart_attempt == 0),
            "a healthy sidecar never got its budget back: {:?}",
            supervisor.snapshot()
        );
        let recovered = supervisor.snapshot();
        assert_eq!(recovered.phase, SidecarPhase::Healthy);
        assert_eq!(recovered.budget_window_started_unix_ms, None);
        // The history is NOT rewritten: the amnesty is about the ceiling, not
        // about pretending the crashes did not happen.
        assert_eq!(recovered.restarts_total, 2);
        assert_eq!(
            recovered.last_death_reason,
            Some(SidecarReason::ProcessExit)
        );
    }

    /// THE SHARP EDGE. `SidecarStatus::publish` bumps the native lifecycle
    /// sequence, and `BackendLifecycleControl::observe_event` REVOKES the
    /// current generation capability on every new sequence. A budget that aged
    /// out is not a process transition: the renderer's frame changes and
    /// nothing native may move, or a healthy sidecar would lose its capability
    /// ten minutes after an unrelated crash.
    #[test]
    fn a_budget_reset_moves_the_renderer_frame_and_no_native_generation() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(TEST_WINDOW),
        );
        let native: Arc<AtomicUsize> = Arc::new(AtomicUsize::new(0));
        let counted = native.clone();
        supervisor
            .status()
            .set_native_lifecycle_observer(Arc::new(move |_event| {
                counted.fetch_add(1, Ordering::AcqRel);
            }));
        let frames: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = frames.clone();
        supervisor.set_event_sink(Arc::new(move |frame| {
            recorded
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(frame);
        }));
        let attempts = || -> Vec<u64> {
            frames
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .iter()
                .map(|frame| frame["restartAttempt"].as_u64().unwrap_or_default())
                .collect()
        };

        fixture.kill(0, 3);
        assert!(wait_for(|| supervisor.snapshot().restart_attempt == 1));
        assert!(wait_for(|| {
            let snapshot = supervisor.snapshot();
            snapshot.phase == SidecarPhase::Healthy && snapshot.pid != 0
        }));
        let native_after_the_restart = native.load(Ordering::Acquire);
        let frames_after_the_restart = attempts().len();

        assert!(
            wait_for(|| supervisor.snapshot().restart_attempt == 0),
            "the budget never aged out"
        );
        assert!(
            wait_for(|| {
                attempts().len() > frames_after_the_restart && attempts().last().copied() == Some(0)
            }),
            "the reset never reached the renderer: {:?}",
            attempts()
        );
        assert_eq!(
            attempts().last().copied(),
            Some(0),
            "the frame did not carry the recovered budget: {:?}",
            attempts()
        );
        // AND NOTHING NATIVE MOVED.
        assert_eq!(
            native.load(Ordering::Acquire),
            native_after_the_restart,
            "a budget reset published a native lifecycle event and would have \
             revoked the running generation's capability"
        );
    }

    /// The budget an operator can read. The bridge frame is a sealed seven-key
    /// object, so the snapshot is where this has to live.
    #[test]
    fn the_snapshot_reports_the_budget_it_is_enforcing() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(LONG_WINDOW),
        );
        let fresh = supervisor.snapshot();
        assert_eq!(fresh.restart_attempt, 0);
        assert_eq!(fresh.restarts_total, 0);
        assert_eq!(fresh.budget_window_started_unix_ms, None);
        assert_eq!(fresh.last_death_reason, None);

        fixture.kill(0, 12);
        assert!(wait_for(|| {
            let snapshot = supervisor.snapshot();
            snapshot.phase == SidecarPhase::Healthy && snapshot.pid != 0 && snapshot.pid != 1_000
        }));

        let snapshot = supervisor.snapshot();
        assert_eq!(snapshot.restart_attempt, 1);
        assert_eq!(snapshot.max_restarts, MAX_SIDECAR_RESTARTS);
        assert_eq!(snapshot.restarts_total, 1);
        assert_eq!(snapshot.last_death_reason, Some(SidecarReason::ProcessExit));
        let started = snapshot
            .budget_window_started_unix_ms
            .expect("an open window reports when it opened");
        // A plausible wall clock, not a monotonic counter that leaked into the
        // field an operator reads: after 2020-01-01 and before 2100.
        assert!(
            (1_577_836_800_000..4_102_444_800_000).contains(&started),
            "the reported window start is not a wall clock: {started}"
        );
    }

    /// "It keeps crashing" and "it will not start" are different incidents and
    /// the exit code cannot tell them apart — a launch that never produced a
    /// process has no exit code at all.
    #[test]
    fn a_launch_that_never_comes_up_is_recorded_as_the_last_death_reason() {
        let fixture = Fixture::new();
        fixture.refuse.store(true, Ordering::Release);
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(LONG_WINDOW),
        );
        fixture.kill(0, 1);
        assert!(wait_for(
            || supervisor.snapshot().phase == SidecarPhase::Dead
        ));
        let snapshot = supervisor.snapshot();
        assert_eq!(snapshot.reason, SidecarReason::RestartFailed);
        assert_eq!(
            snapshot.last_death_reason,
            Some(SidecarReason::RestartFailed)
        );
    }

    // ------------------------------------------------------------------
    // MANUAL RECOVERY. The window covers the crashes that are spread out; this
    // covers the one case it cannot — the supervisor has already given up, and
    // the user knows something changed.
    // ------------------------------------------------------------------

    #[test]
    fn a_manual_restart_clears_the_budget_and_launches_one_replacement() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(LONG_WINDOW),
        );
        exhaust_the_budget(&fixture, &supervisor);
        assert!(supervisor.is_terminal());
        let spent = supervisor.snapshot();
        assert_eq!(spent.restart_attempt, MAX_SIDECAR_RESTARTS);

        assert_eq!(
            supervisor.request_manual_restart(),
            ManualRestartOutcome::Accepted
        );
        assert!(
            wait_for(|| {
                let snapshot = supervisor.snapshot();
                snapshot.phase == SidecarPhase::Healthy && snapshot.pid != 0
            }),
            "the manual restart never produced a sidecar: {:?}",
            supervisor.snapshot()
        );

        let recovered = supervisor.snapshot();
        assert!(!supervisor.is_terminal());
        // The budget was cleared and then ONE attempt was spent on this very
        // restart: a manual restart is a restart, and pretending otherwise
        // would let a user hold a crash loop open one click at a time.
        assert_eq!(recovered.restart_attempt, 1);
        assert_eq!(recovered.restarts_total, MAX_SIDECAR_RESTARTS + 1);
        assert_eq!(recovered.reason, SidecarReason::Ready);
        // EXACTLY ONE replacement.
        assert_eq!(
            fixture.launches.load(Ordering::Acquire),
            MAX_SIDECAR_RESTARTS as usize + 1
        );
        thread::sleep(Duration::from_millis(40));
        assert_eq!(
            fixture.launches.load(Ordering::Acquire),
            MAX_SIDECAR_RESTARTS as usize + 1,
            "the manual restart kept launching"
        );

        // AND THE MONITOR IS REALLY BACK. The one that gave up returned; an
        // unwatched replacement would be the F-11 zombie with extra steps.
        let newest = fixture.children() - 1;
        fixture.kill(newest, 4);
        assert!(
            wait_for(|| {
                let snapshot = supervisor.snapshot();
                snapshot.phase == SidecarPhase::Healthy && snapshot.restart_attempt == 2
            }),
            "the revived supervisor did not watch its own replacement: {:?}",
            supervisor.snapshot()
        );
    }

    #[test]
    fn a_manual_restart_is_refused_while_a_sidecar_is_running_or_the_shell_is_going_away() {
        let fixture = Fixture::new();
        let mut supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(LONG_WINDOW),
        );
        assert_eq!(
            supervisor.request_manual_restart(),
            ManualRestartOutcome::AlreadyRunning
        );
        thread::sleep(Duration::from_millis(30));
        assert_eq!(
            fixture.launches.load(Ordering::Acquire),
            0,
            "a healthy supervisor was given a second sidecar"
        );
        assert_eq!(supervisor.snapshot().phase, SidecarPhase::Healthy);

        supervisor.shutdown();
        assert_eq!(
            supervisor.request_manual_restart(),
            ManualRestartOutcome::Stopped
        );
        assert_eq!(fixture.launches.load(Ordering::Acquire), 0);
    }

    // ------------------------------------------------------------------
    // L2-E: a restart the PERSON confirmed while the sidecar is healthy.
    //
    // Before this, Help ▸ Restart Sidecar on a healthy service was answered
    // `AlreadyRunning` and nothing happened — the test above still pins that
    // for the unconfirmed request. The confirmed one ends the running child
    // through its own containment and lets the monitor's existing replacement
    // path bring the next one up: the same path a crash takes, and the one
    // whose lifecycle edge runs the account-session restore (H95).
    // ------------------------------------------------------------------

    #[test]
    fn a_confirmed_restart_replaces_a_healthy_sidecar_through_the_existing_replacement_path() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        // The edge the shell's account-session restore hangs off.
        let edge = Arc::new(BackendRestartEdge::new());
        let restores = Arc::new(AtomicUsize::new(0));
        {
            let edge = edge.clone();
            let restores = restores.clone();
            assert!(supervisor
                .status()
                .set_native_lifecycle_observer(Arc::new(move |event| {
                    if edge.observe(event) {
                        restores.fetch_add(1, Ordering::AcqRel);
                    }
                })));
        }

        // No confirmation: a healthy sidecar is left exactly as it is.
        assert_eq!(
            supervisor.request_manual_restart(),
            ManualRestartOutcome::AlreadyRunning
        );
        thread::sleep(Duration::from_millis(30));
        assert_eq!(fixture.launches.load(Ordering::Acquire), 0);
        assert_eq!(supervisor.pid(), 1_000);
        assert_eq!(restores.load(Ordering::Acquire), 0);

        // Confirmed: a real restart.
        assert_eq!(
            supervisor.request_restart_while_healthy(),
            ManualRestartOutcome::Accepted
        );
        assert!(
            wait_for(|| {
                let snapshot = supervisor.snapshot();
                snapshot.phase == SidecarPhase::Healthy
                    && snapshot.pid != 0
                    && snapshot.pid != 1_000
            }),
            "the confirmed restart never produced a new sidecar: {:?}",
            supervisor.snapshot()
        );
        assert_eq!(
            fixture.launches.load(Ordering::Acquire),
            1,
            "exactly one replacement, launched by the recipe the boot handed the supervisor"
        );
        assert!(
            wait_for(|| restores.load(Ordering::Acquire) == 1),
            "the replacement did not cross the edge that restores the account session"
        );
        let snapshot = supervisor.snapshot();
        assert_eq!(snapshot.reason, SidecarReason::Ready);
        assert_eq!(snapshot.restart_attempt, 1);
        thread::sleep(Duration::from_millis(30));
        assert_eq!(
            fixture.launches.load(Ordering::Acquire),
            1,
            "the restart kept launching"
        );
        assert_eq!(restores.load(Ordering::Acquire), 1);
    }

    #[test]
    fn confirmed_restarts_never_spend_the_crash_budget() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            fast_policy(),
        );
        // More confirmed restarts than the budget allows crashes: a restart the
        // person asked for is not evidence of a crash loop, so none of them may
        // push a healthy service toward `dead`.
        for round in 1..=(MAX_SIDECAR_RESTARTS as usize + 2) {
            assert_eq!(
                supervisor.request_restart_while_healthy(),
                ManualRestartOutcome::Accepted,
                "round {round}"
            );
            assert!(
                wait_for(|| {
                    let snapshot = supervisor.snapshot();
                    fixture.launches.load(Ordering::Acquire) == round
                        && snapshot.phase == SidecarPhase::Healthy
                        && snapshot.pid == 2_000 + round as u32
                }),
                "round {round} never came back: {:?}",
                supervisor.snapshot()
            );
            assert_eq!(supervisor.snapshot().restart_attempt, 1, "round {round}");
        }
        assert!(!supervisor.is_terminal());
    }

    #[test]
    fn a_confirmed_restart_of_a_service_that_is_down_or_going_away_takes_the_existing_answers() {
        let fixture = Fixture::new();
        let mut supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(LONG_WINDOW),
        );
        // Down: exactly the recovery the unconfirmed request runs.
        exhaust_the_budget(&fixture, &supervisor);
        assert!(supervisor.is_terminal());
        let launches = fixture.launches.load(Ordering::Acquire);
        assert_eq!(
            supervisor.request_restart_while_healthy(),
            ManualRestartOutcome::Accepted
        );
        assert!(
            wait_for(|| {
                let snapshot = supervisor.snapshot();
                snapshot.phase == SidecarPhase::Healthy && snapshot.pid != 0
            }),
            "the recovery never produced a sidecar: {:?}",
            supervisor.snapshot()
        );
        assert_eq!(fixture.launches.load(Ordering::Acquire), launches + 1);

        // Going away: nothing is restarted.
        supervisor.shutdown();
        assert_eq!(
            supervisor.request_restart_while_healthy(),
            ManualRestartOutcome::Stopped
        );
        assert_eq!(fixture.launches.load(Ordering::Acquire), launches + 1);
    }

    #[test]
    fn a_manual_restart_that_is_refused_stays_terminal() {
        let fixture = Fixture::new();
        fixture.refuse.store(true, Ordering::Release);
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(LONG_WINDOW),
        );
        fixture.kill(0, 1);
        assert!(wait_for(
            || supervisor.snapshot().phase == SidecarPhase::Dead
        ));
        let launches = fixture.launches.load(Ordering::Acquire);
        let children = fixture.children();

        assert_eq!(
            supervisor.request_manual_restart(),
            ManualRestartOutcome::Accepted
        );
        assert!(
            wait_for(|| {
                supervisor.snapshot().phase == SidecarPhase::Dead
                    && fixture.launches.load(Ordering::Acquire) > launches
            }),
            "the refused manual restart never settled: {:?}",
            supervisor.snapshot()
        );
        let snapshot = supervisor.snapshot();
        assert_eq!(snapshot.reason, SidecarReason::RestartFailed);
        assert_eq!(
            snapshot.last_death_reason,
            Some(SidecarReason::RestartFailed)
        );
        assert_eq!(
            fixture.children(),
            children,
            "a refused launch produced a child anyway"
        );
        // One try, not a loop: the user asks again if they want another.
        thread::sleep(Duration::from_millis(40));
        assert_eq!(fixture.launches.load(Ordering::Acquire), launches + 1);
    }

    /// A user who buys the supervisor another life has bought the right to a
    /// second honest ending: if the replacement dies in a loop too, the shell
    /// must still be able to say so rather than becoming the F-11 zombie.
    #[test]
    fn a_manual_restart_re_arms_the_terminal_ending_for_the_life_it_bought() {
        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(LONG_WINDOW),
        );
        let (handler, seen) = recording_handler();
        supervisor.set_terminal_handler(handler);
        exhaust_the_budget(&fixture, &supervisor);
        assert!(wait_for(|| calls(&seen).len() == 1));

        assert_eq!(
            supervisor.request_manual_restart(),
            ManualRestartOutcome::Accepted
        );
        assert!(wait_for(|| {
            let snapshot = supervisor.snapshot();
            snapshot.phase == SidecarPhase::Healthy && snapshot.pid != 0
        }));
        // Still ONE: re-arming is not re-firing.
        assert_eq!(calls(&seen).len(), 1);

        // Spend the fresh window the manual restart opened. One attempt is
        // already on it, so MAX more deaths take it past the ceiling.
        let mut generation = fixture.children() - 1;
        loop {
            fixture.kill(generation, 9);
            if !wait_for(|| fixture.children() > generation + 1) {
                break;
            }
            generation += 1;
        }
        assert!(
            wait_for(|| calls(&seen).len() == 2),
            "the second life ended silently: {:?}",
            supervisor.snapshot()
        );
        assert_eq!(calls(&seen)[1].phase, SidecarPhase::Dead);
    }

    /// Every action the two clocks produced, in order.
    fn surface_actions(
        seen: &Arc<Mutex<Vec<crate::window::ServiceStoppedAction>>>,
    ) -> Vec<crate::window::ServiceStoppedAction> {
        seen.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Wire a surface the way `attach_runtime` wires it: ONE piece of state,
    /// reached by the terminal handler and by the event sink, either of which
    /// may see an edge first.
    fn wired_surface(
        supervisor: &SidecarSupervisor,
    ) -> (
        Arc<crate::window::ServiceStoppedSurface>,
        Arc<Mutex<Vec<crate::window::ServiceStoppedAction>>>,
    ) {
        let surface = Arc::new(crate::window::ServiceStoppedSurface::default());
        let actions = Arc::new(Mutex::new(Vec::new()));

        let terminal_surface = surface.clone();
        let terminal_actions = actions.clone();
        supervisor.set_terminal_handler(Arc::new(move |_snapshot| {
            terminal_actions
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(terminal_surface.on_service_stopped());
        }));

        let event_surface = surface.clone();
        let event_actions = actions.clone();
        supervisor.set_event_sink(Arc::new(move |frame: serde_json::Value| {
            let phase = frame
                .get("status")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned();
            event_actions
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(event_surface.observe_phase(&phase));
        }));

        (surface, actions)
    }

    /// TASK 2 (a). OWNER DECISION, 2026-09-21 (approved): "after the restart
    /// budget is exhausted the app stays open with Help ▸ Restart Sidecar".
    ///
    /// F-11 used to turn this edge into `FatalTeardown::trigger_detached`:
    /// four seconds and `exit(1)`. It does not any more. What the shell does
    /// with the edge now is `apply_service_surface`, and its whole vocabulary
    /// is `ServiceStoppedAction` — three values, none of which ends anything.
    /// The fatal teardown is still wired for BOOT failures and is untouched by
    /// this path, which is what the teardown below is here to show.
    #[test]
    fn the_budget_running_out_puts_a_page_on_screen_and_schedules_no_exit() {
        use crate::window::ServiceStoppedAction;

        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(LONG_WINDOW),
        );
        let (surface, actions) = wired_surface(&supervisor);

        // The shell's boot teardown, built the way `run()` builds it. Nothing
        // on the terminal path may reach it.
        let exits = Arc::new(Mutex::new(Vec::new()));
        let recorded_exits = exits.clone();
        let fatal =
            crate::window::teardown::FatalTeardown::new(crate::window::teardown::TeardownSteps {
                show_error: Box::new(|_code| {}),
                tear_down: Box::new(|| {}),
                hold: Duration::ZERO,
                exit: Box::new(move |code| {
                    recorded_exits
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .push(code)
                }),
            });

        exhaust_the_budget(&fixture, &supervisor);
        assert!(
            wait_for(|| surface_actions(&actions).contains(&ServiceStoppedAction::ShowNotice)),
            "the window was never told to show the page: {:?}",
            supervisor.snapshot()
        );
        assert!(supervisor.is_terminal());
        assert!(surface.is_showing());

        // ONE page, however the terminal handler and the event sink
        // interleaved on the same edge.
        thread::sleep(Duration::from_millis(60));
        assert_eq!(
            surface_actions(&actions)
                .iter()
                .filter(|action| **action == ServiceStoppedAction::ShowNotice)
                .count(),
            1
        );
        // And the ending that used to live here did not happen.
        assert!(!fatal.is_started(), "the exhausted budget ran a teardown");
        assert!(
            exits
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_empty(),
            "the application ended itself"
        );
    }

    /// TASK 2 (c). The recovery the owner asked for, end to end at the seam the
    /// shell wires: budget exhausted → the page → the user's Restart Sidecar is
    /// `Accepted` → the sidecar is healthy → the window is sent back to the
    /// workspace.
    #[test]
    fn a_manual_restart_from_the_stopped_state_brings_the_workspace_back() {
        use crate::window::ServiceStoppedAction;

        let fixture = Fixture::new();
        let supervisor = SidecarSupervisor::adopt_with_policy(
            fixture.first_child(),
            fixture.launcher(),
            windowed_policy(LONG_WINDOW),
        );
        let (surface, actions) = wired_surface(&supervisor);

        exhaust_the_budget(&fixture, &supervisor);
        assert!(wait_for(
            || surface_actions(&actions).contains(&ServiceStoppedAction::ShowNotice)
        ));

        assert_eq!(
            supervisor.request_manual_restart(),
            ManualRestartOutcome::Accepted,
            "the menu item must be able to buy one more life"
        );
        assert!(
            wait_for(|| {
                let snapshot = supervisor.snapshot();
                snapshot.phase == SidecarPhase::Healthy && snapshot.pid != 0
            }),
            "the manual restart never produced a healthy sidecar: {:?}",
            supervisor.snapshot()
        );
        assert!(
            wait_for(|| surface_actions(&actions).contains(&ServiceStoppedAction::Recover)),
            "the window was never sent back to the workspace"
        );
        assert!(!surface.is_showing());

        // Once, and only out of a stopped state: the `healthy` frames the
        // earlier recovered crashes published must not have moved anything.
        let observed = surface_actions(&actions);
        assert_eq!(
            observed
                .iter()
                .filter(|action| **action == ServiceStoppedAction::Recover)
                .count(),
            1,
            "{observed:?}"
        );
        assert!(
            observed
                .iter()
                .position(|action| *action == ServiceStoppedAction::ShowNotice)
                < observed
                    .iter()
                    .position(|action| *action == ServiceStoppedAction::Recover),
            "the workspace came back before the page was ever shown: {observed:?}"
        );
    }
}

#[cfg(test)]
mod backend_lifecycle_notice_tests {
    use super::*;
    #[test]
    fn u05_native_supervisor_notice_replays_latest_and_runs_callbacks_outside_lock() {
        let status = Arc::new(SidecarStatus::default());
        status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
        let events = Arc::new(Mutex::new(Vec::new()));
        let observed = events.clone();
        let weak = Arc::downgrade(&status);
        assert!(status.set_native_lifecycle_observer(Arc::new(move |event| {
            let current = weak.upgrade().unwrap();
            assert!(current.native_lifecycle.try_lock().is_ok());
            observed.lock().unwrap().push((event.sequence, event.ready));
        })));
        status.publish(SidecarPhase::Restarting, SidecarReason::ProcessExit);
        status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
        assert_eq!(
            *events.lock().unwrap(),
            vec![(1, true), (2, false), (3, true)]
        );
    }
    #[test]
    fn u05_native_supervisor_sequence_exhaustion_never_publishes_ready() {
        let status = SidecarStatus::default();
        status.native_lifecycle.lock().unwrap().sequence = u64::MAX - 1;
        status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
        let latest = status.native_lifecycle.lock().unwrap().latest.unwrap();
        assert_eq!(latest.sequence, u64::MAX);
        assert!(!latest.ready);
    }
}

/// H95 — the account session across a sidecar restart.
#[cfg(test)]
mod backend_restart_session_tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    /// A child that is "running" until the test puts an exit code in its slot.
    /// Deliberately its own, rather than the neighbouring module's `Fixture`:
    /// these two tests are about the LAUNCH RECIPE and the lifecycle edge, and
    /// a fake that only has to answer `pid`/`exit_code` keeps them readable.
    struct FakeSidecar {
        pid: u32,
        exit: Arc<Mutex<Option<u32>>>,
    }

    impl SupervisedChild for FakeSidecar {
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
            thread::sleep(Duration::from_millis(2));
        }
        false
    }

    /// Which `ready` frames mean "a DIFFERENT process is answering now", read
    /// off the real supervisor's own event stream rather than a hand-written
    /// one.
    ///
    /// The boot's frame is the trap: `set_native_lifecycle_observer` replays the
    /// latest event to every observer that attaches, so an observer that acted
    /// on `ready` alone would run the account restore against a sidecar that had
    /// never died — once per attach, on every launch.
    ///
    /// A bare `SidecarStatus` names no process (nothing has called
    /// `set_owned_process_identity`), so this is the FALLBACK half of the rule:
    /// a ready frame that follows a death this edge saw. The identity half — the
    /// one that fires in the packaged shell — is
    /// `an_identity_change_is_a_restart_even_when_no_down_frame_arrives` below,
    /// and its wiring is pinned in `commands::authorities`.
    #[test]
    fn only_a_ready_frame_that_follows_a_down_frame_is_a_restart() {
        let status = Arc::new(SidecarStatus::default());
        status.publish(SidecarPhase::Healthy, SidecarReason::Ready);

        let edge = Arc::new(BackendRestartEdge::new());
        let restarts = Arc::new(Mutex::new(Vec::new()));
        let seen = restarts.clone();
        let watch = edge.clone();
        assert!(status.set_native_lifecycle_observer(Arc::new(move |event| {
            if watch.observe(event) {
                seen.lock().unwrap().push(event.sequence);
            }
        })));

        // The replay of the boot's own `ready` frame is not a restart.
        assert!(restarts.lock().unwrap().is_empty());

        // One automatic restart: the monitor publishes `restarting` and then
        // `healthy`, and only the second of those is the edge.
        status.publish(SidecarPhase::Restarting, SidecarReason::ProcessExit);
        status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
        assert_eq!(*restarts.lock().unwrap(), vec![3]);

        // A budget frame — `healthy` published again with no death in between —
        // must not spend a second restore on a process that never changed.
        status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
        assert_eq!(*restarts.lock().unwrap(), vec![3]);

        // Several not-ready frames in one restart (the monitor publishes a
        // containment frame as well) still cost exactly one restore.
        status.publish(SidecarPhase::Restarting, SidecarReason::ProcessExit);
        status.publish(SidecarPhase::Restarting, SidecarReason::RuntimeFailure);
        status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
        assert_eq!(*restarts.lock().unwrap(), vec![3, 7]);

        // A terminal ending is not a restart, and the manual restart that
        // recovers from it is.
        status.publish(SidecarPhase::Dead, SidecarReason::RestartLimitReached);
        status.publish(SidecarPhase::Restarting, SidecarReason::Startup);
        status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
        assert_eq!(*restarts.lock().unwrap(), vec![3, 7, 10]);
    }

    /// THE HALF THAT FIRES IN THE PACKAGED SHELL (follow-up 2, 0.2.7776).
    ///
    /// Every real child carries a Job identity, set on the status before
    /// `healthy` is published, and the previous rule ignored it. That mattered
    /// because the shell's only observer of this stream returns early on
    /// `BackendLifecycleControl::observe_native_process_event`, which answers
    /// the frame's own `ready` flag — so a consumer downstream of it never sees
    /// a death, and a down-only rule can never fire. A ready frame naming a
    /// different process is a restart on its own evidence, whatever else ate
    /// the frames before it.
    #[test]
    fn an_identity_change_is_a_restart_even_when_no_down_frame_arrives() {
        let boot = uuid::Uuid::new_v4();
        let replacement = uuid::Uuid::new_v4();
        let third = uuid::Uuid::new_v4();
        let edge = BackendRestartEdge::new();

        // The boot's frame, and the replay of it on a second attach.
        assert!(!edge.observe_frame(1, true, Some(boot)));
        assert!(!edge.observe_frame(1, true, Some(boot)));

        // A ready frame for a different process, with NOTHING in between.
        assert!(edge.observe_frame(2, true, Some(replacement)));
        // The same process saying ready again is not a second restart.
        assert!(!edge.observe_frame(3, true, Some(replacement)));
        // A stale frame decides nothing, even when it names another process.
        assert!(!edge.observe_frame(2, true, Some(boot)));
        // The full frame set of one restart still costs exactly one restore.
        assert!(!edge.observe_frame(4, false, Some(replacement)));
        assert!(!edge.observe_frame(5, false, Some(replacement)));
        assert!(edge.observe_frame(6, true, Some(third)));
        assert!(!edge.observe_frame(7, true, Some(third)));
    }

    fn sidecar_config() -> crate::sidecar::SidecarConfig {
        crate::sidecar::SidecarConfig {
            app_root: PathBuf::from(if cfg!(windows) { r"C:\repo" } else { "/repo" }),
            user_data_path: PathBuf::from(if cfg!(windows) {
                r"C:\Users\owner\AppData\Roaming\CodevalancheDesktop"
            } else {
                "/home/owner/.codevalanche"
            }),
            port: 43120,
            launch_token: "a".repeat(64),
            admission_secret: "c".repeat(64),
            session_secret: "b".repeat(64),
            session_cookie: "signed.session".into(),
            settings_path: None,
            packaged_resources: None,
            env_file_overlay: BTreeMap::new(),
            session_mode: "local-owner",
            update_publisher_pins: None,
            app_provided_credentials: Vec::new(),
        }
    }

    /// THE HALF OF H95 THAT WAS NOT BROKEN, pinned so nobody looks here twice.
    ///
    /// The obvious suspicion about a restarted sidecar that refuses the account
    /// session is that it was started with different material — a session secret
    /// minted per launch, a port that moved, a token the replacement never got.
    /// It was not: `bootstrap.rs` captures ONE environment map in the relaunch
    /// recipe and the supervisor invokes that recipe unchanged, so attempt 1 is
    /// spawned with the identical bytes attempt 0 was, `CODEVALANCHE_SESSION_SECRET`
    /// included — which is exactly why the COOKIE still verifies after a restart.
    ///
    /// What the replacement does not inherit is the sidecar's own in-process
    /// session store (`supabaseDesktopAccount.ts`), and no environment variable
    /// could carry it. This test states the negative result so the real fix —
    /// running the boot's restore again for the new process — is not mistaken
    /// for a workaround.
    #[test]
    fn a_restarted_sidecar_is_spawned_with_the_environment_the_first_one_got() {
        let environment =
            crate::sidecar::build_sidecar_environment(&sidecar_config(), BTreeMap::new())
                .expect("boot environment");
        assert_eq!(environment["CODEVALANCHE_SESSION_SECRET"], "b".repeat(64));

        let spawned: Arc<Mutex<Vec<BTreeMap<String, String>>>> = Arc::new(Mutex::new(Vec::new()));

        // The shape `bootstrap.rs` builds: the map is cloned INTO the closure
        // once, and every relaunch spawns from that clone.
        let launch: SidecarLaunch = {
            let environment = environment.clone();
            let spawned = spawned.clone();
            Arc::new(move |_stop: &AtomicBool| {
                let mut recorded = spawned
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                recorded.push(environment.clone());
                Ok(Box::new(FakeSidecar {
                    pid: 2_000 + recorded.len() as u32,
                    exit: Arc::new(Mutex::new(None)),
                }) as Box<dyn SupervisedChild>)
            })
        };

        let first_exit = Arc::new(Mutex::new(None));
        let supervisor = SidecarSupervisor::adopt_with_policy(
            Box::new(FakeSidecar {
                pid: 1_000,
                exit: first_exit.clone(),
            }),
            launch,
            fast_policy(),
        );
        // Attempt 0 is the child the boot spawned and the supervisor adopted; its
        // environment is the map above, by construction of the recipe.
        *first_exit
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(7);
        assert!(
            wait_for(|| {
                let snapshot = supervisor.snapshot();
                snapshot.phase == SidecarPhase::Healthy
                    && snapshot.pid != 0
                    && snapshot.pid != 1_000
            }),
            "the crashed sidecar was never replaced: {:?}",
            supervisor.snapshot()
        );

        let spawns = spawned
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        assert_eq!(spawns.len(), 1, "the replacement was never launched");
        assert_eq!(
            spawns[0], environment,
            "the replacement was spawned with a different environment than the boot"
        );
        assert_eq!(spawns[0]["CODEVALANCHE_SESSION_SECRET"], "b".repeat(64));
        assert_eq!(spawns[0]["PORT"], "43120");
    }
}

#[cfg(test)]
mod astra41_characterization {
    use super::*;
    #[test]
    fn native_observer_can_read_status_during_delivery() {
        let status = Arc::new(SidecarStatus::default());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let target = status.clone();
        let output = seen.clone();
        assert!(status.set_native_lifecycle_observer(Arc::new(move |event| {
            let snapshot = target.snapshot();
            output.lock().unwrap().push((event.ready, snapshot.phase));
        })));
        status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
        status.publish(SidecarPhase::Restarting, SidecarReason::ProcessExit);
        let output = seen.lock().unwrap();
        assert_eq!(output.last(), Some(&(false, SidecarPhase::Restarting)));
        assert!(output.contains(&(true, SidecarPhase::Healthy)));
    }
    #[test]
    fn stale_ready_frame_cannot_consume_restart_edge() {
        let edge = BackendRestartEdge::new();
        assert!(!edge.observe_frame(5, true, None));
        assert!(!edge.observe_frame(7, false, None));
        assert!(!edge.observe_frame(6, true, None));
        assert!(edge.observe_frame(8, true, None));
        assert!(!edge.observe_frame(9, true, None));
    }
}
