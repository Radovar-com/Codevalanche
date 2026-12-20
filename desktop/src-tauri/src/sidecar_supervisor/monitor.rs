use super::*;

/// Sleep, but wake early when shutdown is requested.
pub(super) fn interruptible_sleep(total: Duration, stop: &AtomicBool) -> bool {
    let started = Instant::now();
    loop {
        if stop.load(Ordering::Acquire) {
            return false;
        }
        let remaining = total.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return true;
        }
        thread::park_timeout(remaining);
    }
}

/// Publish the terminal phase, log it, push the state frame, and hand the
/// application's ending to whoever wired [`SidecarSupervisor::set_terminal_handler`].
///
/// BOTH terminal branches go through here so there is exactly one place that
/// decides what "the supervisor gave up" means. Before F-11 there were two, and
/// neither of them did anything but write a log line.
pub(super) fn enter_terminal(
    status: &SidecarStatus,
    events: &Mutex<Option<SidecarEventSink>>,
    terminal: &TerminalNotice,
    reason: SidecarReason,
    exit_code: u32,
) {
    status.publish(SidecarPhase::Dead, reason);
    let snapshot = status.snapshot();
    // The whole budget goes into the log, because `main.log` is the only
    // surface that CAN carry it: the renderer frame is a sealed seven-key
    // object. An incident that reads "3 of 3 restarts, window opened at
    // 09:41:02, 11 restarts today, last death restart_failed" is diagnosable;
    // "attempt 3 of 3" is not.
    crate::logging::error(
        "sidecar restart limit reached; the application cannot continue",
        Some(json!({
            "exitCode": exit_code,
            "restartAttempt": snapshot.restart_attempt,
            "maxRestarts": snapshot.max_restarts,
            "restartsTotal": snapshot.restarts_total,
            "budgetWindowStartedUnixMs": snapshot.budget_window_started_unix_ms,
            "windowSeconds": SIDECAR_RESTART_WINDOW.as_secs(),
            "lastDeathReason": snapshot.last_death_reason.map(SidecarReason::as_str),
            "reason": reason.as_str(),
        })),
    );
    publish_event(events, &snapshot);
    terminal.reach(snapshot);
}

pub(super) fn monitor_loop(
    status: Arc<SidecarStatus>,
    slot: Arc<Mutex<Option<Box<dyn SupervisedChild>>>>,
    stop: Arc<AtomicBool>,
    events: Arc<Mutex<Option<SidecarEventSink>>>,
    terminal: Arc<TerminalNotice>,
    launch: SidecarLaunch,
    policy: SupervisorPolicy,
    transition: Option<Arc<Mutex<()>>>,
) {
    loop {
        if !interruptible_sleep(policy.poll_interval, &stop) {
            return;
        }

        // Reserve ownership BEFORE observing an exit, through cleanup and any
        // replacement. A sleep cannot consume the observed child and leave
        // this monitor launching a second owner from a stale exit observation.
        let _transition = transition.as_ref().map(|transition|
            transition.lock().unwrap_or_else(std::sync::PoisonError::into_inner));

        // THE LOCK IS HELD FOR ONE QUESTION. Everything below happens outside it.
        let observed = {
            let guard = slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.as_ref().and_then(|child| child.exit_code())
        };
        let Some(code) = observed else {
            // THE AMNESTY, and the only place it is evaluated. The sidecar is
            // alive; if it has been alive long enough for the window to age
            // out, the deaths inside it stop counting against the process
            // running now. Costs one monotonic comparison per poll and answers
            // the question the lifetime counter got wrong.
            //
            // `publish_event` and NOT `publish`: `publish` bumps the native
            // lifecycle sequence, and `BackendLifecycleControl::observe_event`
            // revokes the current generation capability on every new sequence.
            // A budget that aged out is not a process transition and must
            // revoke nothing — only the renderer's frame changes, because its
            // `restartAttempt` drops to zero.
            if SidecarPhase::from_code(status.phase.load(Ordering::Acquire))
                == SidecarPhase::Healthy
                && status.expire_window_if_stale(policy.restart_window)
            {
                let reset = status.snapshot();
                crate::logging::info(
                    "sidecar restart budget reset",
                    Some(json!({
                        "restartsTotal": reset.restarts_total,
                        "windowSeconds": policy.restart_window.as_secs(),
                    })),
                );
                publish_event(&events, &reset);
            }
            continue;
        };

        if stop.load(Ordering::Acquire) {
            return;
        }

        status
            .last_exit_code
            .store(i64::from(code), Ordering::Release);
        crate::server_error_journal::crash_box::note_process_exit("sidecar", i64::from(code));
        status.note_death(SidecarReason::ProcessExit);
        // The phase moves off `healthy` BEFORE the pid is cleared, so a reader
        // never catches `healthy` with no pid. The reverse order left a window
        // in which the app looked alive with nothing running behind it.
        status.publish(SidecarPhase::Restarting, SidecarReason::ProcessExit);
        status.pid.store(0, Ordering::Release);
        // The dead handle goes BEFORE the backoff, not after: it owns the job
        // object, and a replacement must not race a job that still holds the
        // port the proxy in front of it is bound to.
        {
            let taken = slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            if let Some(mut child) = taken {
                match child.terminate_and_confirm_empty(Duration::from_secs(2)) {
                    Ok(receipt) => status.publish_containment(receipt),
                    Err(error) if child.containment_identity().is_some() => {
                        // Keep the same owned Job handle for the next monitor
                        // pass. A transient query failure must not discard the
                        // only evidence source or permit replacement admission.
                        crate::logging::warn(
                            "sidecar_containment_verification_pending",
                            Some(json!({"reason":error.to_string()})),
                        );
                        *slot
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(child);
                        status
                            .reason
                            .store(SidecarReason::RuntimeFailure.code(), Ordering::Release);
                        continue;
                    }
                    Err(_) => {} // Unowned fixture/non-Windows: no receipt, no reconciliation.
                }
                drop(child);
            }
        }

        // THE BOUNDED RETRY. Every pass consumes one attempt, whether the
        // sidecar failed to spawn or failed to answer, so a launch that never
        // comes up cannot loop forever any more than a process that keeps
        // crashing can.
        //
        // Bounded INSIDE ONE WINDOW: `consume_attempt` opens a fresh one when
        // the open one has aged out, so the comparison below is unchanged and
        // `dead` still ends a genuine loop — it just no longer ends a long
        // uptime that happened to contain three unrelated crashes.
        loop {
            let attempt = status.consume_attempt(policy.restart_window);
            if attempt > MAX_SIDECAR_RESTARTS {
                enter_terminal(
                    &status,
                    &events,
                    &terminal,
                    SidecarReason::RestartLimitReached,
                    code,
                );
                return;
            }

            let reason = if attempt == 1 {
                SidecarReason::ProcessExit
            } else {
                SidecarReason::RestartFailed
            };
            status.publish(SidecarPhase::Restarting, reason);
            let restarting = status.snapshot();
            crate::logging::warn(
                "sidecar exited; restarting",
                Some(json!({
                    "exitCode": code,
                    "restartAttempt": restarting.restart_attempt,
                    "maxRestarts": restarting.max_restarts,
                    "restartsTotal": restarting.restarts_total,
                    "budgetWindowStartedUnixMs": restarting.budget_window_started_unix_ms,
                })),
            );
            publish_event(&events, &restarting);

            let backoff = policy.backoff[(attempt as usize - 1).min(policy.backoff.len() - 1)];
            if !interruptible_sleep(backoff, &stop) {
                return;
            }

            match launch(&stop) {
                Ok(child) => {
                    if stop.load(Ordering::Acquire) {
                        // Shutdown won the race. Terminate what we just made
                        // rather than leaving a sidecar behind an application
                        // that is already gone.
                        drop(child);
                        return;
                    }
                    status.set_owned_process_identity(child.containment_identity());
                    status.pid.store(child.pid(), Ordering::Release);
                    {
                        let mut guard = slot
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        *guard = Some(child);
                    }
                    status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
                    let healthy = status.snapshot();
                    crate::logging::info(
                        "sidecar restarted",
                        Some(json!({
                            "pid": healthy.pid,
                            "restartAttempt": healthy.restart_attempt,
                        })),
                    );
                    publish_event(&events, &healthy);
                    break;
                }
                Err(error) => {
                    if stop.load(Ordering::Acquire) {
                        return;
                    }
                    crate::logging::error(
                        "sidecar restart failed",
                        Some(json!({ "error": error, "restartAttempt": attempt })),
                    );
                    // A replacement that never answered is a different incident
                    // from a process that died, and the exit code cannot say
                    // which: this branch has no process and therefore no code.
                    status.note_death(SidecarReason::RestartFailed);
                    if attempt >= MAX_SIDECAR_RESTARTS {
                        enter_terminal(
                            &status,
                            &events,
                            &terminal,
                            SidecarReason::RestartFailed,
                            code,
                        );
                        return;
                    }
                    // Round again: the next pass consumes the next attempt.
                }
            }
        }
    }
}
