//! The renderer's one door to the sidecar recovery the native Help row runs.
//!
//! WHY THIS EXISTS. Owner decision 2026-09-21 (approved): when the sidecar's
//! restart budget is spent the application STAYS OPEN and the loopback proxy
//! answers a navigation with `shell-assets/studio-service-stopped.html`, which
//! tells the user to "Restart it from Help ▸ Restart Sidecar, or close and
//! reopen the app." On Windows the native menu is installed nowhere
//! (`src/lib.rs`: `if cfg!(target_os = "macos")`), so the Help menu a Windows
//! user opens is the renderer's HTML titlebar — and until this command existed,
//! nothing the renderer could call reached `menu::dispatch` or the supervisor.
//! `menu::dispatch` has exactly one caller, the native menu event; the only
//! sidecar command on the bridge, `sidecar_get_state`, reads. The document
//! therefore promised a row that could not exist. This is that row's route.
//!
//! IT IS A SHELL OPERATION, NOT A DesktopHost CONTRACT METHOD — the same
//! category as the three window controls. It has no entry in
//! `lib/desktop/codevalancheDesktopHostContract.ts`, it is not adapted by
//! `commands/*`, and it must stay out of `desktop-host-contract.snapshot.json`;
//! `tests/command_wiring.rs` asserts both halves of that. It is enumerated in
//! `build.rs` and `permissions/desktop-host.toml` like every other command,
//! because an unlisted command is ACL-denied at runtime for the remote origin.
//!
//! ONE BEHAVIOUR, NOT A SECOND COPY OF IT. The body calls
//! `crate::menu::restart_sidecar`, the exact function `ShellAction::RestartSidecar`
//! calls, so the titlebar row and the native Help row cannot drift into two
//! different recoveries. Everything this command adds is the door and the guard.
//!
//! L2-E — A HEALTHY SERVICE IS ASKED ABOUT, NOT IGNORED. Measured in the
//! installed app (lot L2, 2026-09-22): with the service healthy the recovery
//! answers `already-running`, the title bar showed nothing, and a person who
//! used the row because something felt stuck got silence. The command now
//! answers a healthy service with a one-time `confirmation` ticket; the title
//! bar asks "The background service is running normally. Restart it anyway?",
//! and only the person's "Restart now" sends the ticket back. A request that
//! carries a ticket this shell issued — the latest one, unspent, still fresh —
//! is the ONE input that restarts a healthy service
//! (`SidecarSupervisor::request_restart_while_healthy`, which ends the child
//! and lets the supervisor's existing replacement path bring it back). Every
//! other request, the native Help row included, still runs the recovery above
//! and nothing else, so nothing but the person's answer can restart a service
//! that is working.

use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{Manager, State, WebviewWindow};

use super::ShellState;
use crate::host_bridge::authorize_studio_caller;
use crate::sidecar_supervisor::{ManualRestartOutcome, SidecarPhase};

/// The one command this module registers. Named here so
/// `host_bridge::all_registered_command_names` can carry it into the three
/// lists without a second spelling of the name.
pub const SERVICE_RECOVERY_COMMANDS: &[&str] = &["sidecar_request_restart"];

/// The refusal a caller that is not the Studio window on the bound origin gets.
/// The same string every other desktop-host command answers with, so a refusal
/// reads the same wherever it came from.
const UNAUTHORIZED: &str = "unauthorized_sender";

/// The outcome as the renderer sees it.
///
/// A SMALL TYPED VALUE AND NOT `{outcome:?}`. `Debug` on the supervisor's enum
/// is an internal spelling that would become a renderer contract the first time
/// a branch was added; these three strings are the contract, and the exhaustive
/// match below is what makes a fourth variant a compile error rather than a
/// silently unhandled case in the titlebar.
pub fn manual_restart_outcome_name(outcome: ManualRestartOutcome) -> &'static str {
    match outcome {
        ManualRestartOutcome::Accepted => "accepted",
        ManualRestartOutcome::AlreadyRunning => "already-running",
        ManualRestartOutcome::Stopped => "stopped",
    }
}

enum RestartAnswer {
    Refused,
    Finished(ManualRestartOutcome),
    Confirm(String),
}

impl RestartAnswer {
    fn emit(self) -> Value {
        match self {
            Self::Refused => json!({ "ok": false, "error": UNAUTHORIZED }),
            Self::Finished(outcome) => json!({ "ok": true, "outcome": manual_restart_outcome_name(outcome) }),
            Self::Confirm(confirmation) => json!({
                "ok": true,
                "outcome": manual_restart_outcome_name(ManualRestartOutcome::AlreadyRunning),
                "confirmation": confirmation,
            }),
        }
    }
}

/// Ask the supervisor for one more sidecar, from the Studio window.
///
/// `async` for the same reason every DesktopHost shim is: a sync command runs
/// ON the main thread, and this one takes `ShellState`'s runtime mutex — the
/// mutex `sidecar_get_state` also takes. `request_manual_restart` is documented
/// non-blocking (it publishes the transition and hands the launch to a thread
/// the supervisor owns), so nothing here waits for readiness; running off the
/// main thread anyway means a future change on the supervisor side cannot
/// deadlock the window.
///
/// The guard is `authorize_studio_caller`, unchanged and not re-implemented:
/// the exact `main-studio` label AND the exact runtime-bound proxy origin, both
/// re-checked here rather than trusted from the capability manifest. A
/// user-browser window carrying the Studio's origin fails on the label; the
/// Studio window navigated elsewhere fails on the origin.
///
/// `confirmation` (L2-E) is absent on every request but one: the person's
/// "Restart now" in the title bar's question, which sends back the ticket this
/// command issued when it found the service healthy. See
/// [`answer_restart_request`].
#[tauri::command]
pub async fn sidecar_request_restart(
    window: WebviewWindow,
    state: State<'_, ShellState>,
    confirmation: Option<String>,
) -> Result<Value, ()> {
    if authorize_studio_caller(&window, &state).is_err() {
        return Ok(RestartAnswer::Refused.emit());
    }
    Ok(answer_restart_request(
        confirmation
            .as_deref()
            .filter(|ticket| ticket.len() <= MAX_CONFIRMATION_LEN),
        healthy_restart_tickets(),
        Instant::now(),
        || crate::menu::restart_sidecar(window.app_handle()),
        || sidecar_is_healthy(&state),
        || restart_healthy_sidecar(&state),
    ))
}

/// How long the person may look at the question before their answer stops
/// counting. Generous on purpose — the guard is "one answer, one restart", not
/// a race against the reader — and bounded so a ticket read off a screen hours
/// later authorises nothing.
pub(crate) const HEALTHY_RESTART_CONFIRMATION_TTL: Duration = Duration::from_secs(5 * 60);

/// A ticket is 32 lowercase hex characters; anything longer is not one and is
/// not even compared.
const MAX_CONFIRMATION_LEN: usize = 64;

/// The one outstanding "restart a healthy service" ticket.
///
/// ONE, NOT A SET: issuing a new ticket retires the previous one, so only the
/// question currently in front of the person can be answered. Spent on use, and
/// expired after [`HEALTHY_RESTART_CONFIRMATION_TTL`].
#[derive(Default)]
pub(crate) struct HealthyRestartTickets {
    issued: Mutex<Option<(String, Instant)>>,
}

impl HealthyRestartTickets {
    fn issue(&self, now: Instant) -> String {
        let ticket = uuid::Uuid::new_v4().simple().to_string();
        *self.issued.lock().unwrap_or_else(PoisonError::into_inner) = Some((ticket.clone(), now));
        ticket
    }

    /// `true` exactly once for the latest ticket, while it is fresh. A ticket
    /// that does not match leaves the outstanding one alone: a wrong guess
    /// cannot burn the person's real answer.
    fn redeem(&self, ticket: &str, now: Instant) -> bool {
        let mut issued = self.issued.lock().unwrap_or_else(PoisonError::into_inner);
        let Some((expected, issued_at)) = issued.as_ref() else {
            return false;
        };
        if expected != ticket {
            return false;
        }
        let fresh = now.saturating_duration_since(*issued_at) <= HEALTHY_RESTART_CONFIRMATION_TTL;
        *issued = None;
        fresh
    }
}

fn healthy_restart_tickets() -> &'static HealthyRestartTickets {
    static TICKETS: OnceLock<HealthyRestartTickets> = OnceLock::new();
    TICKETS.get_or_init(HealthyRestartTickets::default)
}

/// The command's whole decision, with its three doors handed in so it can be
/// tested without a window.
///
/// * A request carrying the latest, unspent, fresh ticket restarts the healthy
///   service (`restart_while_healthy`) and nothing else.
/// * Every other request runs the recovery (`recover`) exactly as it always
///   has — a service that is DOWN comes back at once, with no question.
/// * When the recovery answers `already-running` AND the service is healthy
///   (not merely coming back), the answer carries a fresh ticket, which is the
///   title bar's cue to ask.
pub(crate) fn answer_restart_request(
    confirmation: Option<&str>,
    tickets: &HealthyRestartTickets,
    now: Instant,
    recover: impl FnOnce() -> ManualRestartOutcome,
    is_healthy: impl FnOnce() -> bool,
    restart_while_healthy: impl FnOnce() -> ManualRestartOutcome,
) -> Value {
    if confirmation.is_some_and(|ticket| tickets.redeem(ticket, now)) {
        let outcome = restart_while_healthy();
        return RestartAnswer::Finished(outcome).emit();
    }
    let outcome = recover();
    if outcome == ManualRestartOutcome::AlreadyRunning && is_healthy() {
        return RestartAnswer::Confirm(tickets.issue(now)).emit();
    }
    RestartAnswer::Finished(outcome).emit()
}

/// Whether the service is running normally right now — not starting, not
/// coming back, not stopped. The runtime lock is taken for one read, after the
/// recovery above has already released it.
fn sidecar_is_healthy(state: &ShellState) -> bool {
    let Ok(runtime) = state.runtime.lock() else {
        return false;
    };
    runtime
        .as_ref()
        .and_then(|runtime| runtime.sidecar_status())
        .is_some_and(|snapshot| snapshot.phase == SidecarPhase::Healthy)
}

/// The confirmed restart, through the runtime the shell owns. Non-blocking,
/// like the recovery: see `SidecarSupervisor::request_restart_while_healthy`.
fn restart_healthy_sidecar(state: &ShellState) -> ManualRestartOutcome {
    let Ok(runtime) = state.runtime.lock() else {
        return ManualRestartOutcome::Stopped;
    };
    match runtime.as_ref() {
        Some(runtime) => runtime.request_sidecar_restart_while_healthy(),
        None => ManualRestartOutcome::Stopped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_outcome_has_exactly_one_wire_spelling() {
        assert_eq!(
            manual_restart_outcome_name(ManualRestartOutcome::Accepted),
            "accepted"
        );
        assert_eq!(
            manual_restart_outcome_name(ManualRestartOutcome::AlreadyRunning),
            "already-running"
        );
        assert_eq!(
            manual_restart_outcome_name(ManualRestartOutcome::Stopped),
            "stopped"
        );

        // Distinct, lower-case, hyphenated — the shapes a renderer compares
        // against string literals. Two variants sharing a spelling would make
        // the titlebar unable to tell "coming back" from "going away".
        let names = [
            manual_restart_outcome_name(ManualRestartOutcome::Accepted),
            manual_restart_outcome_name(ManualRestartOutcome::AlreadyRunning),
            manual_restart_outcome_name(ManualRestartOutcome::Stopped),
        ];
        let mut unique = names.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), names.len(), "two outcomes share a spelling");
        for name in names {
            assert!(!name.is_empty());
            assert_eq!(name, name.to_ascii_lowercase());
            assert!(name.chars().all(|c| c.is_ascii_lowercase() || c == '-'));
        }
    }

    // ------------------------------------------------------------------
    // L2-E: Help ▸ Restart Sidecar on a service that is running normally.
    // ------------------------------------------------------------------

    /// The three doors the command body opens, recorded.
    struct Door {
        recover: ManualRestartOutcome,
        healthy: bool,
        recovered: std::cell::Cell<u32>,
        restarted: std::cell::Cell<u32>,
    }

    impl Door {
        fn new(recover: ManualRestartOutcome, healthy: bool) -> Self {
            Self {
                recover,
                healthy,
                recovered: std::cell::Cell::new(0),
                restarted: std::cell::Cell::new(0),
            }
        }

        fn ask(
            &self,
            tickets: &HealthyRestartTickets,
            confirmation: Option<&str>,
            now: std::time::Instant,
        ) -> Value {
            answer_restart_request(
                confirmation,
                tickets,
                now,
                || {
                    self.recovered.set(self.recovered.get() + 1);
                    self.recover
                },
                || self.healthy,
                || {
                    self.restarted.set(self.restarted.get() + 1);
                    ManualRestartOutcome::Accepted
                },
            )
        }
    }

    fn ticket_of(answer: &Value) -> String {
        let ticket = answer["confirmation"]
            .as_str()
            .unwrap_or_else(|| panic!("a healthy service is answered with a ticket: {answer}"))
            .to_owned();
        assert_eq!(ticket.len(), 32, "{ticket}");
        assert!(ticket.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)), "{ticket}");
        ticket
    }

    #[test]
    fn a_healthy_service_is_not_restarted_without_the_persons_confirmation() {
        let door = Door::new(ManualRestartOutcome::AlreadyRunning, true);
        let tickets = HealthyRestartTickets::default();
        let now = std::time::Instant::now();

        let answer = door.ask(&tickets, None, now);
        assert_eq!(answer["ok"], json!(true));
        assert_eq!(answer["outcome"], json!("already-running"));
        ticket_of(&answer);
        assert_eq!(door.restarted.get(), 0, "an unconfirmed request restarted a healthy service");

        // A ticket the shell never issued authorises nothing: it is answered
        // exactly as a request without one.
        let forged = door.ask(&tickets, Some(&"0".repeat(32)), now);
        assert_eq!(forged["outcome"], json!("already-running"));
        assert_eq!(door.restarted.get(), 0, "a forged ticket restarted a healthy service");
    }

    #[test]
    fn a_confirmed_request_restarts_a_healthy_service_exactly_once() {
        let door = Door::new(ManualRestartOutcome::AlreadyRunning, true);
        let tickets = HealthyRestartTickets::default();
        let now = std::time::Instant::now();

        let ticket = ticket_of(&door.ask(&tickets, None, now));
        let recovered_before = door.recovered.get();
        let confirmed = door.ask(&tickets, Some(&ticket), now);
        assert_eq!(confirmed, json!({ "ok": true, "outcome": "accepted" }));
        assert_eq!(door.restarted.get(), 1);
        assert_eq!(
            door.recovered.get(),
            recovered_before,
            "the confirmed request must go to the restart, not to the recovery"
        );

        // Spent on use: the same ticket twice is one restart, and the second
        // request is simply asked about again.
        let replayed = door.ask(&tickets, Some(&ticket), now);
        assert_eq!(door.restarted.get(), 1, "a spent ticket restarted the service again");
        assert_ne!(ticket_of(&replayed), ticket);
    }

    #[test]
    fn a_confirmation_is_honoured_only_while_it_is_fresh_and_only_the_latest_one() {
        let door = Door::new(ManualRestartOutcome::AlreadyRunning, true);
        let tickets = HealthyRestartTickets::default();
        let now = std::time::Instant::now();

        let old = ticket_of(&door.ask(&tickets, None, now));
        let latest = ticket_of(&door.ask(&tickets, None, now));
        assert_ne!(old, latest);
        door.ask(&tickets, Some(&old), now);
        assert_eq!(door.restarted.get(), 0, "a superseded ticket restarted the service");

        let fresh = ticket_of(&door.ask(&tickets, None, now));
        let late = now + HEALTHY_RESTART_CONFIRMATION_TTL + std::time::Duration::from_secs(1);
        door.ask(&tickets, Some(&fresh), late);
        assert_eq!(door.restarted.get(), 0, "an expired ticket restarted the service");
    }

    #[test]
    fn a_service_that_is_down_is_recovered_at_once_without_a_question() {
        let door = Door::new(ManualRestartOutcome::Accepted, false);
        let tickets = HealthyRestartTickets::default();
        let answer = door.ask(&tickets, None, std::time::Instant::now());
        assert_eq!(answer, json!({ "ok": true, "outcome": "accepted" }));
        assert_eq!(door.recovered.get(), 1);
        assert_eq!(door.restarted.get(), 0);
    }

    #[test]
    fn a_service_already_coming_back_is_neither_restarted_nor_asked_about() {
        let door = Door::new(ManualRestartOutcome::AlreadyRunning, false);
        let tickets = HealthyRestartTickets::default();
        let answer = door.ask(&tickets, None, std::time::Instant::now());
        assert_eq!(answer, json!({ "ok": true, "outcome": "already-running" }));
        assert_eq!(door.restarted.get(), 0);

        let stopped = Door::new(ManualRestartOutcome::Stopped, false);
        assert_eq!(
            stopped.ask(&tickets, None, std::time::Instant::now()),
            json!({ "ok": true, "outcome": "stopped" })
        );
    }

    #[test]
    fn the_command_is_named_once_and_is_not_a_contract_path() {
        assert_eq!(SERVICE_RECOVERY_COMMANDS, &["sidecar_request_restart"]);
        // It is not adapted by any `commands/*` group, so it must never be
        // mistaken for a DesktopHost method; `tests/command_wiring.rs` asserts
        // the same thing against the contract table and the snapshot.
        assert!(!crate::commands::adapted_command_paths().contains(&"sidecar.requestRestart"));
    }
}
