//! The power host process.
//!
//! One line of JSON in, one line of JSON out. The process is the lifetime of the
//! power request: EOF, `shutdown`, a kill, or a crash all end the process, and
//! Windows clears the request when the handle closes with it. There is no path
//! through this file that leaves a request held with nobody alive to clear it.

use codevalanche_windows_power::{
    advance_session, build_hold, build_ready, build_released, build_status, clear_interruption,
    pending_interruption, read_ledger, refusal, write_ledger, HostRequest, PowerHold, PowerLedger,
    SessionEffect,
};
use std::io::{BufRead, Write};
use std::path::PathBuf;

fn main() {
    let state_path = argument("--state").map(PathBuf::from);
    let mut ledger = match state_path.as_deref() {
        Some(path) => read_ledger(path),
        None => PowerLedger::default(),
    };
    // A previous process may have died holding a request; the OS already
    // cleared it, so the ledger's `held` must not be believed across a restart.
    ledger.held = false;
    ledger.active_task_count = 0;

    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    emit(&mut out, &build_ready());

    let mut hold: Option<PowerHold> = None;
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let request: HostRequest = match serde_json::from_str(trimmed) {
            Ok(request) => request,
            Err(_) => {
                emit(&mut out, &refusal("request_invalid"));
                continue;
            }
        };
        let step = advance_session(&ledger, &request);
        match step.effect {
            SessionEffect::AcquireHold { active_task_count } => {
                match PowerHold::acquire(&format!(
                    "Codevalanche is running {active_task_count} task(s) for you"
                )) {
                    Ok(acquired) => {
                        hold = Some(acquired);
                        ledger = step.ledger.clone();
                    }
                    Err(code) => {
                        // The ledger is NOT advanced on a failed acquire: the
                        // product must never read "held" for a request the OS
                        // refused to issue.
                        emit(&mut out, &refusal(&code));
                        persist(state_path.as_deref(), &ledger);
                        continue;
                    }
                }
            }
            SessionEffect::ReleaseHold => {
                hold = None;
                ledger = step.ledger.clone();
            }
            SessionEffect::None => {
                ledger = step.ledger.clone();
            }
        }
        if matches!(
            request,
            HostRequest::NoteSuspendWithActivity { .. }
                | HostRequest::NoteResumeDurable { .. }
                | HostRequest::ReconcileDurable
        ) {
            let durable = if matches!(request, HostRequest::ReconcileDurable) {
                clear_interruption(&ledger)
            } else {
                ledger.clone()
            };
            let written = state_path
                .as_deref()
                .ok_or_else(|| "native_power_ledger_path_missing".to_owned())
                .and_then(|path| codevalanche_windows_power::write_native_ledger(path, &durable));
            if let Err(code) = written {
                emit(&mut out, &refusal(&code));
                continue;
            }
        } else {
            persist(state_path.as_deref(), &ledger);
        }

        match request {
            HostRequest::Hold { .. } => {
                if ledger.held {
                    emit(&mut out, &build_hold(&ledger));
                } else {
                    emit(&mut out, &build_released("no_qualifying_work"));
                }
            }
            HostRequest::Release => emit(&mut out, &build_released("requested")),
            HostRequest::Status => emit(&mut out, &build_status(&ledger)),
            HostRequest::NoteSuspend { .. }
            | HostRequest::NoteSuspendWithActivity { .. }
            | HostRequest::NoteResume { .. }
            | HostRequest::NoteResumeDurable { .. } => emit(&mut out, &build_status(&ledger)),
            HostRequest::Reconcile => match pending_interruption(&ledger) {
                Some(interruption) => {
                    emit(&mut out, &interruption);
                    ledger = clear_interruption(&ledger);
                    persist(state_path.as_deref(), &ledger);
                }
                None => emit(&mut out, &build_status(&ledger)),
            },
            HostRequest::ReconcileDurable => {
                let interruption = pending_interruption(&ledger);
                ledger = clear_interruption(&ledger);
                match interruption {
                    Some(frame) => emit(&mut out, &frame),
                    None => emit(&mut out, &build_status(&ledger)),
                }
            }
            HostRequest::Shutdown => emit(&mut out, &build_released("shutdown")),
        }

        if step.stop {
            break;
        }
    }

    // Explicit, then implicit: dropping the hold clears the request, and the
    // process exiting would clear it even if this line were removed.
    drop(hold);
}

fn persist(path: Option<&std::path::Path>, ledger: &PowerLedger) {
    let Some(path) = path else { return };
    // A ledger write failure is not worth killing a run over; the request state
    // in memory is still correct for this process.
    let _ = write_ledger(path, ledger);
}

fn emit<T: serde::Serialize>(out: &mut impl Write, value: &T) {
    let Ok(text) = serde_json::to_string(value) else {
        return;
    };
    let _ = writeln!(out, "{text}");
    let _ = out.flush();
}

fn argument(name: &str) -> Option<std::ffi::OsString> {
    let args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    args.windows(2).find_map(|pair| match pair {
        [flag, value] if flag == name => Some(value.clone()),
        _ => None,
    })
}
