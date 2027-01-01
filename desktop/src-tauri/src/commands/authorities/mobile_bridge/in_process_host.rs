//! THE bridge host: the Rust runtime (`codevalanche-phone-bridge`, its
//! `listener::BlockingBridgeRuntime`) in this process (owner, 17 Dec 2026,
//! option C: the phone bridge in Rust, so the installed app needs no node.exe).
//!
//! It answers the methods and envelopes the retired Node host
//! (`desktop/bridge/host.mjs`, removed) answered over its pipe. Everything above
//! this file (slot, supervisor, leases, the validators in
//! `commands/mobile_bridge.rs`) is shared; `MobileBridgeConfig::in_process_host`
//! is the factory that builds it.

use super::*;

/// One in-process bridge host: what `host.mjs` was behind the pipe.
pub trait InProcessBridgeHost: Send {
    /// One host method (`start`, `getState`, `openPairing`, ...) with the
    /// envelope host.mjs answered. An error is a host-level failure, as a dead
    /// pipe was: `Timeout` or `Exited`.
    fn call(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value, HostProcessError>;
    /// Tears the transport down from any thread, without the `&mut` a running
    /// call holds: shutdown must win every race with a caller, as `kill` did.
    fn kill_switch(&self) -> Arc<dyn Fn() + Send + Sync>;
    /// Stop the transport and release the runtime (stdin EOF of host.mjs).
    fn shutdown(&mut self);
    /// The runtime is gone (a crash the supervisor should restart from).
    fn has_exited(&self) -> bool;
}

/// Builds one in-process host per bring-up (and per registry-only answer).
pub type InProcessBridgeFactory =
    Arc<dyn Fn() -> Result<Box<dyn InProcessBridgeHost>, HostProcessError> + Send + Sync>;

/// What a published slot holds: a child process or the in-process runtime.
pub(super) enum BridgeHost {
    Process(HostProcess),
    InProcess(Box<dyn InProcessBridgeHost>),
}

impl BridgeHost {
    pub(super) fn shutdown(&mut self) {
        match self {
            Self::Process(host) => host.shutdown(),
            Self::InProcess(host) => host.shutdown(),
        }
    }

    pub(super) fn has_exited(&self) -> bool {
        match self {
            Self::Process(host) => host.has_exited(),
            Self::InProcess(host) => host.has_exited(),
        }
    }

    /// The child's PID; the in-process host has none of its own.
    #[cfg(test)]
    pub(super) fn pid(&self) -> Option<u32> {
        match self {
            Self::Process(host) => host.pid(),
            Self::InProcess(_) => None,
        }
    }

    /// The one-shot satellite protocol (`tls_host.rs`); a process only.
    pub(super) fn send_then_close_stdin(&mut self, frame: &Value) -> Result<(), HostProcessError> {
        match self {
            Self::Process(host) => host.send_then_close_stdin(frame),
            Self::InProcess(_) => Err(HostProcessError::WriteFailed),
        }
    }

    pub(super) fn recv(&self, timeout: Duration) -> Result<Value, HostProcessError> {
        match self {
            Self::Process(host) => host.recv(timeout),
            Self::InProcess(_) => Err(HostProcessError::Exited),
        }
    }
}

/// The kill handle the active-host registry keeps, independent of `slot`.
pub(super) enum HostKillHandle {
    Process(HostProcessKillHandle),
    InProcess(Arc<dyn Fn() + Send + Sync>),
}

impl HostKillHandle {
    pub(super) fn terminate(&self, timeout: Duration) -> bool {
        match self {
            Self::Process(handle) => handle.terminate(timeout),
            Self::InProcess(kill) => {
                kill();
                true
            }
        }
    }

    pub(super) fn pid(&self) -> Option<u32> {
        match self {
            Self::Process(handle) => handle.pid(),
            // No child process: nothing for a probe to watch exit.
            Self::InProcess(_) => None,
        }
    }
}
