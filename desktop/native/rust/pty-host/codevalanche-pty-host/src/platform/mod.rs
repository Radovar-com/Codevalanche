//! Platform selection for the PTY backend. Windows retains its ConPTY jobs;
//! POSIX uses an independent guardian that owns and reaps each shell.

#[cfg(windows)]
pub use crate::conpty::*;
#[cfg(windows)]
pub use crate::conpty::establish_containment as prepare_host_lifetime;
#[cfg(unix)]
mod posix;
#[cfg(unix)]
pub use posix::*;

#[cfg(windows)]
pub fn run_session_helper() -> bool {
    false
}

pub fn extra_capabilities() -> Vec<String> {
    #[cfg(unix)]
    {
        vec!["pty.posix-guardian-process-group.v1".to_owned()]
    }
    #[cfg(not(unix))]
    {
        Vec::new()
    }
}

pub fn unavailable_fatal_code() -> codevalanche_pty_protocol::FatalCode {
    #[cfg(any(unix, windows))]
    {
        codevalanche_pty_protocol::FatalCode::ContainmentUnavailable
    }
    #[cfg(not(any(unix, windows)))]
    {
        codevalanche_pty_protocol::FatalCode::PlatformUnsupported
    }
}
