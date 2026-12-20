//! Compile-time selection of the bounded-probe process lifetime authority.

#[cfg(unix)]
mod posix;
#[cfg(unix)]
pub(crate) use posix::run as run_probe;

#[cfg(windows)]
pub(crate) use crate::bounded_probe::windows::run as run_probe;

#[cfg(not(any(unix, windows)))]
pub(crate) fn run_probe(
    _command: &mut std::process::Command,
    _timeout: std::time::Duration,
    _max_output: usize,
    _cancel: &std::sync::atomic::AtomicBool,
) -> Result<crate::bounded_probe::ProbeOutput, crate::bounded_probe::ProbeError> {
    Err(crate::bounded_probe::ProbeError::Unsupported)
}
