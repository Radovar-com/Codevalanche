//! Non-Windows process selection remains inside PLATFORM.
#[cfg(unix)]
#[path = "contained_spawn_posix.rs"]
mod implementation;

#[cfg(not(unix))]
mod implementation {
    pub use std::process::{Child, ChildStdout};
    #[derive(Debug)]
    pub struct ContainmentJob;
    pub fn spawn(_: &std::process::Command)
        -> std::io::Result<(Child, ContainmentJob)>
    {
        Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "owned process groups unavailable"))
    }
}
pub use implementation::{spawn, Child, ChildStdout, ContainmentJob};
