//! What the Android runtime asks of the machine. Node's `defaults` object of
//! `createAndroidDeviceRuntime`, as a trait: the real ports live beside it
//! (`process`, `java`), the tests supply fakes.
use super::contracts::{Frame, Result};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

pub type Env = BTreeMap<String, String>;

/// An `AbortSignal`: its own flag, the signals it follows (`AbortSignal.any`)
/// and a deadline (`AbortSignal.timeout`).
#[derive(Clone, Default)]
pub struct Cancel {
    own: Arc<AtomicBool>,
    parents: Vec<Cancel>,
    deadline: Option<Instant>,
}

impl Cancel {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn abort(&self) {
        self.own.store(true, Ordering::SeqCst);
    }
    pub fn any(parents: &[&Cancel]) -> Self {
        Self { parents: parents.iter().map(|p| (*p).clone()).collect(), ..Self::default() }
    }
    pub fn timeout(duration: Duration) -> Self {
        Self { deadline: Some(Instant::now() + duration), ..Self::default() }
    }
    pub fn with_timeout(mut self, duration: Duration) -> Self {
        self.deadline = Some(Instant::now() + duration);
        self
    }
    pub fn is_set(&self) -> bool {
        self.own.load(Ordering::SeqCst) || self.deadline.is_some_and(|d| Instant::now() >= d) || self.parents.iter().any(Cancel::is_set)
    }
    /// `throwIfAborted`: an abort is a failure that is not an `AndroidDeviceError`.
    pub fn check(&self) -> Result<()> {
        if self.is_set() { Err(super::contracts::Failure::Other) } else { Ok(()) }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ports {
    pub console: u32,
    pub grpc: u32,
    pub adb: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Java {
    pub executable: String,
    pub version: u32,
    pub source: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Discovery {
    pub token: String,
    pub pid: u32,
}

/// A child the runtime owns.
pub trait Process: Send + Sync {
    fn pid(&self) -> u32;
    /// Waits for the exit; `None` waits without limit. True when it exited.
    fn wait_exit(&self, limit: Option<Duration>) -> bool;
    /// Ends the process and everything it started.
    fn kill(&self);
}

/// The emulator's gRPC control (`createAndroidGrpc`).
pub trait Grpc: Send + Sync {
    fn call(&self, method: &str, request: &Value, cancel: Option<&Cancel>) -> Result<()>;
    fn screenshot(&self, cancel: &Cancel) -> Result<Frame>;
    fn stream(&self, receive: &mut dyn FnMut(Frame), cancel: &Cancel) -> Result<()>;
    fn close(&self);
}

/// A private copy of an APK; dropping it removes the copy.
pub struct Snapshot {
    pub file: PathBuf,
    pub dispose: Box<dyn FnOnce() + Send>,
}

pub trait Deps: Send + Sync {
    fn run(&self, executable: &str, args: &[String], env: &Env, cancel: Option<&Cancel>, stdin: &str) -> Result<String>;
    fn spawn(&self, executable: &str, args: &[String], env: &Env) -> Arc<dyn Process>;
    fn allocate(&self) -> Result<Ports>;
    fn discovery(&self, pid: u32, grpc_port: u32, avd: &str, cancel: &Cancel) -> Result<Discovery>;
    fn verify(&self, pids: &[u32], ports: &Ports) -> Result<bool>;
    fn connect(&self, port: u32, token: &str, proto_path: &Path) -> Result<Arc<dyn Grpc>>;
    fn free_bytes(&self, directory: &Path) -> Result<u64>;
    fn java(&self, cancel: &Cancel) -> Result<Option<Java>>;
    fn private_directory(&self, directory: &Path) -> Result<()>;
    fn sleep(&self, ms: f64, cancel: Option<&Cancel>) -> Result<()>;
    fn snapshot_apk(&self, root: &Path, expected_root: &Path, apk: &str, directory: &Path, cancel: &Cancel) -> Result<Snapshot>;
}
