//! Starting the bridge, supervising it, and the temporary activation watch.

use super::*;

/// A TRIAL ACTIVATION, OWNED HERE AND NOT BY A SETTINGS CARD.
///
/// `enable` from a state with no paired device is the owner saying "let me try",
/// not "keep this open". So it carries a deadline — the pairing window — and this
/// authority is what expires it: at the deadline, with nothing paired, access
/// goes off and OFF is persisted. A phone that pairs first makes the decision
/// durable instead.
///
/// WHY IT MOVED. The renderer owned all of it: `temporaryActivationRef` in
/// `CodevalancheDesktopMobileBridgeSection.tsx` remembered that this visit had
/// enabled with nothing paired, and an effect on the pairing countdown called
/// `disable`. Closing Settings unmounted the ref, the effect and the timer, so
/// the trial never ended: the listener stayed up and `mobileAccessEnabled: true`
/// stayed on disk for a decision nobody had made — exactly the standing transport
/// Lot 2 exists to remove. A lifetime that survives the window that started it
/// cannot live in that window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct TemporaryActivation {
    /// Epoch ms. Stored and published, so it survives nothing being on screen.
    pub(super) expires_at_ms: u64,
    /// The start generation the trial was opened under, so a later decision's
    /// watch cannot be mistaken for this one's.
    pub(super) generation: u64,
}

pub(super) fn paired_device_count(core: &BridgeCore) -> usize {
    read_device_registry(&registry_path(&core.config.user_data_path)).len()
}

/// The watch that makes the deadline real with no renderer awake.
///
/// It exits — without touching anything — when the trial is no longer in force:
/// a `disable` cleared it, a pairing promoted it, a newer decision replaced it,
/// or the shell is going down (a closing window is not an expiry, and the stored
/// trial marker already keeps the next launch inert).
pub(super) fn spawn_temporary_activation_watch(
    core: &Arc<BridgeCore>,
    activation: TemporaryActivation,
) {
    let core = Arc::clone(core);
    std::thread::spawn(move || loop {
        std::thread::sleep(TEMPORARY_ACTIVATION_TICK);
        if core.stopping.load(Ordering::SeqCst) {
            return;
        }
        let current = core.temporary_activation.lock().ok().and_then(|held| *held);
        let Some(current) = current else { return };
        if current != activation {
            return;
        }
        if paired_device_count(&core) > 0 {
            // A phone arrived: this was not a trial after all.
            if let Ok(mut held) = core.temporary_activation.lock() {
                if *held == Some(activation) {
                    *held = None;
                }
            }
            if !write_access_decision(&core.settings_path, true, None) {
                // The transport stays up either way; only the durable record
                // failed, and the next enable rewrites it.
                crate::logging::boot_event("mobile.trial", "durable_persist_failed", None);
            }
            return;
        }
        if now_ms() < current.expires_at_ms {
            continue;
        }
        if let Ok(mut held) = core.temporary_activation.lock() {
            if *held == Some(activation) {
                *held = None;
            } else {
                return;
            }
        }
        crate::logging::boot_event("mobile.trial", "expired", None);
        disable_transport(&core);
        return;
    });
}

/// Runs one bring-up attempt on its own thread.
///
/// THE INSTALL IS CONDITIONAL. `shutdown` or `disable` can land while this is
/// still minting or binding, and at that moment there is no process for either
/// to kill. Installing the result afterwards would leave a Node child holding
/// an HTTPS socket on the LAN for an application the user closed — or for a
/// feature the user just turned off — and holding the port, so the next attempt
/// reports it in use. The lease is re-read here, under the same lock the
/// installation takes.
pub(super) fn spawn_start(core: &Arc<BridgeCore>, origin: StartOrigin, lease: StartLease) {
    let core = Arc::clone(core);
    let first = origin == StartOrigin::BootRestore;
    std::thread::spawn(move || {
        let outcome = bring_up(&core, &lease);
        // Audit B, D12: an explicit enable (and a supervisor recovery) used to
        // leave nothing in main.log — only the boot-restore attempt did — while
        // the Connections card told the user to look for "mobile bridge start
        // failed". The line is decided by a pure function so it is testable.
        if !lease.cancelled() {
            let summary = match &outcome {
                Ok(_) => Ok(()),
                Err((error, detail)) => Err((*error, detail.as_deref())),
            };
            if let Some(line) = describe_bridge_start_log(origin, summary, core.port) {
                if line.warn {
                    crate::logging::warn(line.message, Some(line.details));
                } else {
                    crate::logging::info(line.message, Some(line.details));
                }
            }
        }
        let discard = |outcome: Result<PublishedHost, _>| {
            if let Ok(mut published) = outcome {
                published.host.shutdown();
                if let Ok(mut active) = core.active_host.lock() {
                    active.clear_owned(published.lease);
                }
            }
        };
        if lease.cancelled() {
            discard(outcome);
            core.reset_bound_host();
            return;
        }
        let Ok(mut slot) = core.slot.lock() else {
            return;
        };
        // The publication linearization point. A cancel that reached the
        // generation before this lock wins permanently.
        if lease.cancelled() {
            drop(slot);
            discard(outcome);
            core.reset_bound_host();
            return;
        }
        *slot = match outcome {
            Ok(published) => {
                if first {
                    crate::logging::boot_event(
                        "mobile.ready",
                        "ok",
                        Some(json!({ "port": core.port })),
                    );
                }
                Slot::Ready(published)
            }
            Err((error, detail)) => {
                if first {
                    // WHY, NOT JUST "DEGRADED".
                    //
                    // Six boots of an isolated profile in
                    // WORKER2-ACCEPTANCE-E2E-20260903.md reported
                    // `mobile.ready: degraded` and the audit could not say
                    // what was wrong from the timeline. The cause was
                    // `port_in_use` -- the owner's own installed
                    // Codevalanche was holding 7788 -- and the one fact a
                    // reader needs to act on, WHICH PORT, was the one this
                    // event did not carry. It carries the port, the detail
                    // and a sentence now, so a field log answers the
                    // question without a second investigation.
                    crate::logging::boot_event(
                        "mobile.ready",
                        "degraded",
                        Some(json!({
                            "code": error,
                            "detail": detail,
                            "port": core.port,
                            "reason": describe_bridge_bring_up_failure(error, core.port),
                        })),
                    );
                }
                Slot::Blocked { error, detail }
            }
        };
    });
}

/// Who asked for a bring-up. The boot-restore attempt already writes the
/// `boot.mobile.ready` timeline event; the other two write a plain line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum StartOrigin {
    /// The standing decision was ON at launch.
    BootRestore,
    /// The owner pressed "Connect your phone".
    Enable,
    /// The supervisor brought a blocked transport back.
    Supervisor,
}

/// One main.log line about a bring-up.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct BridgeStartLogLine {
    pub(super) warn: bool,
    pub(super) message: &'static str,
    pub(super) details: Value,
}

/// What an explicit start leaves in main.log (audit B, D12).
///
/// * Enable, success: `mobile bridge started`.
/// * Enable, failure: `mobile bridge start failed` — the exact words
///   `settings.connections.error.unknown` tells the user to look for — with the
///   code, the port and the same sentence the boot event carries.
/// * Supervisor, success: `mobile bridge started` (a recovery is news).
/// * Supervisor, failure: nothing here. It retries on a backoff for as long as
///   the condition lasts, and the bind failures it retries are already logged,
///   rate-limited, as "mobile bridge did not bind".
/// * Boot restore: nothing here; `boot.mobile.ready` already says it.
pub(super) fn describe_bridge_start_log(
    origin: StartOrigin,
    outcome: Result<(), (&str, Option<&str>)>,
    port: u16,
) -> Option<BridgeStartLogLine> {
    let origin_label = match origin {
        StartOrigin::BootRestore => return None,
        StartOrigin::Enable => "enable",
        StartOrigin::Supervisor => "retry",
    };
    match outcome {
        Ok(()) => Some(BridgeStartLogLine {
            warn: false,
            message: "mobile bridge started",
            details: json!({ "origin": origin_label, "port": port }),
        }),
        Err(_) if origin == StartOrigin::Supervisor => None,
        Err((code, detail)) => Some(BridgeStartLogLine {
            warn: true,
            message: "mobile bridge start failed",
            details: json!({
                "origin": origin_label,
                "code": code,
                "detail": detail,
                "port": port,
                "reason": describe_bridge_bring_up_failure(code, port),
            }),
        }),
    }
}

/// Whether a blocked transport may be brought back now.
///
/// Only a HOST-level failure is retried, and only while consent stands. A
/// build with no Node, a refused configuration or a refused permission will not
/// start however many times it is asked, and retrying those would mint a
/// certificate and spawn a process on a loop for a condition no restart fixes.
pub(super) fn may_retry(core: &BridgeCore, error: &str) -> bool {
    if !matches!(error, "unknown" | "port_in_use" | "registry_unreadable")
        || core.stopping.load(Ordering::SeqCst)
        || !core.access_enabled.load(Ordering::SeqCst)
    {
        return false;
    }
    let Ok(mut after) = core.restart_after.lock() else {
        return false;
    };
    let now = Instant::now();
    if after.is_some_and(|earliest| now < earliest) {
        return false;
    }
    *after = Some(now + RESTART_BACKOFF);
    true
}

/// The consent-gated supervisor.
///
/// THE RETRY USED TO LIVE IN `invoke`, which meant a status READ could mint a
/// certificate and spawn a helper — the settings card polling a stopped bridge
/// was, by itself, enough to bring the LAN back up. Retrying is still right
/// (a port that frees must be picked up without a relaunch) but it belongs to
/// the thing that holds the consent, not to whoever happened to ask a question.
/// This thread exists only while access is enabled and exits when it is not.
pub(super) fn spawn_supervisor(core: &Arc<BridgeCore>) {
    if core.supervisor_running.swap(true, Ordering::SeqCst) {
        return;
    }
    let core = Arc::clone(core);
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(SUPERVISOR_TICK);
            if core.stopping.load(Ordering::SeqCst) || !core.access_enabled.load(Ordering::SeqCst) {
                break;
            }
            // A phone reconnecting to a dead listener cannot make a desktop
            // pipe call expose the failure. Observe child death here, even
            // while no settings card is polling the bridge.
            let dead = {
                let Ok(mut slot) = core.slot.lock() else {
                    break;
                };
                if let Slot::Ready(published) = &*slot {
                    if published.host.has_exited() {
                        let lease = published.lease;
                        match std::mem::replace(&mut *slot, Slot::Calling(lease)) {
                            Slot::Ready(published) => Some(published),
                            _ => unreachable!(),
                        }
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(mut published) = dead {
                // Finish process custody outside the slot lock, then publish
                // only if disable/shutdown or a newer enable has not won.
                published.host.shutdown();
                if let Ok(mut active) = core.active_host.lock() {
                    active.clear_owned(published.lease);
                }
                let Ok(mut slot) = core.slot.lock() else {
                    break;
                };
                if matches!(&*slot, Slot::Calling(lease) if *lease == published.lease)
                    && !core.stopping.load(Ordering::SeqCst)
                    && core.access_enabled.load(Ordering::SeqCst)
                {
                    core.reset_bound_host();
                    *slot = Slot::Blocked {
                        error: "unknown",
                        detail: Some("host_exited".to_owned()),
                    };
                }
            }
            let retry = {
                let Ok(mut slot) = core.slot.lock() else {
                    break;
                };
                match &*slot {
                    Slot::Blocked { error, .. } if may_retry(&core, error) => {
                        let lease = core.open_attempt();
                        *slot = Slot::Starting;
                        Some(lease)
                    }
                    _ => None,
                }
            };
            if let Some(lease) = retry {
                spawn_start(&core, StartOrigin::Supervisor, lease);
            }
        }
        core.supervisor_running.store(false, Ordering::SeqCst);
    });
}
