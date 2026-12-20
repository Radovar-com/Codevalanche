//! Isolated Windows fixture for the TypeScript priority transport test.
//! Exercise the shipping control reader and supervisor without desktop access.
#[cfg(windows)]
pub(crate) use codevalanche_computer_use_host as native_host;
#[cfg(windows)]
#[path = "../src/control_pipe.rs"]
mod control_pipe;
#[cfg(windows)]
#[path = "../src/control_protocol.rs"]
mod control_protocol;
#[cfg(windows)]
#[path = "../src/control_supervisor.rs"]
mod control_supervisor;

#[cfg(windows)]
fn main() -> std::io::Result<()> {
    use native_host::{NativeControl, OwnedInputCleanup};
    use std::io::{self, BufRead, Write};

    let (reader, writer) = control_pipe::inherited_control_pipes()?
        .ok_or_else(|| io::Error::other("expected test control pipes"))?;
    let mut epoch = [0u8; 32];
    getrandom::fill(&mut epoch).map_err(|_| io::Error::other("missing entropy"))?;
    let port = NativeControl::new(epoch.iter().map(|b| format!("{b:02x}")).collect(), || {
        OwnedInputCleanup::Complete
    });
    let worker = control_supervisor::ControlSupervisor::new(port);
    let mut thread = control_pipe::ControlThread::start(reader, writer, worker.clone())?;
    for line in io::stdin().lock().lines() {
        match line?.as_str() {
            "block" => {
                worker.worker_started();
                println!("blocked");
            }
            "release" => {
                worker.worker_finished();
                println!("drained");
            }
            _ => break,
        }
        io::stdout().flush()?;
    }
    thread.finish()
}

#[cfg(not(windows))]
fn main() {}
