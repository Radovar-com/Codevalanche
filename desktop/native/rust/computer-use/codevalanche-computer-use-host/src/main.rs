pub(crate) use codevalanche_computer_use_host as native_host;
use std::io;
mod control_protocol {
    include!("control_protocol.rs");
}
mod control_supervisor {
    include!("control_supervisor.rs");
}
mod control_pipe {
    include!("control_pipe.rs");
}

mod stdio_lifecycle {
    include!("stdio_lifecycle.rs");
}

#[cfg(target_os = "macos")]
use codevalanche_computer_use_host::MacosBackend;
#[cfg(not(any(windows, target_os = "macos")))]
use codevalanche_computer_use_host::UnavailableBackend;
#[cfg(windows)]
use codevalanche_computer_use_host::WindowsBackend;
use codevalanche_computer_use_host::{ComputerUseBackend, ComputerUseGrantStore, ComputerUseHost};

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let state_root = std::env::var_os("CODEVALANCHE_COMPUTER_USE_STATE_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("codevalanche-computer-use"));
    let grants = match ComputerUseGrantStore::load(state_root.join("app-rules.json")) {
        Ok(grants) => grants,
        Err(error) => {
            eprintln!("computer_use_grant_store_failed:{error}");
            std::process::exit(1);
        }
    };
    #[cfg(windows)]
    let backend = match WindowsBackend::new() {
        Ok(backend) => backend,
        Err(error) => {
            eprintln!("computer_use_windows_backend_failed:{error}");
            std::process::exit(1);
        }
    };
    #[cfg(target_os = "macos")]
    let backend = match MacosBackend::new() {
        Ok(backend) => backend,
        Err(error) => {
            eprintln!("computer_use_macos_backend_failed:{error}");
            std::process::exit(1);
        }
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let backend = UnavailableBackend::new();
    #[cfg(windows)]
    let native_control = backend.control_port();
    #[cfg(windows)]
    let priority_supervisor = control_supervisor::ControlSupervisor::new(native_control.clone());
    #[cfg(windows)]
    let mut control_thread = match control_pipe::inherited_control_pipes() {
        Ok(Some((reader, writer))) => {
            match control_pipe::ControlThread::start(reader, writer, priority_supervisor.clone()) {
                Ok(thread) => Some(thread),
                Err(error) => {
                    eprintln!("computer_use_control_start_failed:{error}");
                    std::process::exit(1);
                }
            }
        }
        Ok(None) => None,
        Err(error) => {
            eprintln!("computer_use_control_pipe_failed:{error}");
            std::process::exit(1);
        }
    };
    #[cfg(windows)]
    let mut host = ComputerUseHost::new(backend, grants)
        .with_control_port(native_control)
        .with_lease_root(state_root);
    #[cfg(not(windows))]
    let mut host = ComputerUseHost::new(backend, grants).with_lease_root(state_root);
    #[cfg(windows)]
    let supervisor_arg = Some(priority_supervisor);
    #[cfg(not(windows))]
    let supervisor_arg = None;
    let result = stdio_lifecycle::run_stdio_lifecycle(
        std::io::BufReader::new(stdin),
        stdout.lock(),
        &mut host,
        supervisor_arg,
    );
    #[cfg(windows)]
    let control_result = control_thread
        .as_mut()
        .map(|thread| thread.finish())
        .transpose();
    #[cfg(windows)]
    if let Err(error) = control_result {
        eprintln!("computer_use_control_join_failed:{error}");
        std::process::exit(1);
    }
    if let Err(error) = result {
        eprintln!("computer_use_stdio_failed:{error}");
        std::process::exit(1);
    }
}
