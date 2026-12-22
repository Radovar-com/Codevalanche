//! The shell's side of the in-process runtime: the same call shape the Node
//! host had (`call(method, params, timeout) -> envelope`), from plain threads.
//!
//! The runtime owns its own small tokio runtime, so the shell's synchronous
//! authority (which used to write a frame and wait on a pipe) needs no async
//! context. A call is spawned onto that runtime and waited for on a channel
//! with a deadline: it works from any thread, including one that is itself
//! inside some other tokio runtime, where `block_on` would panic.

use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use super::components::BridgeComponents;
use super::interfaces::NetworkInterfaces;
use super::runtime::BridgeRuntime;
use super::server::ListenerLimits;

/// Why a call produced no envelope; codes from the shell's closed set
/// (`STATE_ERROR_DETAILS` in commands/mobile_bridge.rs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallError {
    /// No answer within the deadline (the work goes on in the background).
    Timeout,
    /// The runtime is gone or the call panicked.
    Exited,
    /// The worker threads could not be started.
    Unavailable,
}

impl CallError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Timeout => "host_timeout",
            Self::Exited => "host_exited",
            Self::Unavailable => "host_unavailable",
        }
    }
}

/// [`BridgeRuntime`] plus the threads it runs on.
pub struct BlockingBridgeRuntime {
    runtime: Option<tokio::runtime::Runtime>,
    bridge: Arc<BridgeRuntime>,
}

/// How long `Drop` gives `stop` to close the socket before the worker threads
/// are torn down anyway (which closes it too).
const DROP_STOP_BUDGET: Duration = Duration::from_secs(2);

impl BlockingBridgeRuntime {
    pub fn new(
        components: Arc<dyn BridgeComponents>,
        interfaces: Arc<dyn NetworkInterfaces>,
    ) -> Result<Self, CallError> {
        Self::with_limits(components, interfaces, ListenerLimits::default())
    }

    pub fn with_limits(
        components: Arc<dyn BridgeComponents>,
        interfaces: Arc<dyn NetworkInterfaces>,
        limits: ListenerLimits,
    ) -> Result<Self, CallError> {
        Self::from_bridge(BridgeRuntime::with_limits(components, interfaces, limits))
    }

    /// The PC experiment advertises only the address it actually binds.
    pub fn new_loopback(components: Arc<dyn BridgeComponents>) -> Result<Self, CallError> {
        let interfaces = super::interfaces::FixedInterfaces(vec![crate::pairing::InterfaceAddress {
            name: "local".into(),
            address: std::net::Ipv4Addr::LOCALHOST.into(),
            internal: false,
        }]);
        Self::from_bridge(BridgeRuntime::new(components, Arc::new(interfaces)).loopback_only())
    }

    /// A blocking host over a runtime built by the caller (tests use it with
    /// [`BridgeRuntime::lan_sockets_on_loopback_for_tests`]).
    pub fn from_runtime(bridge: BridgeRuntime) -> Result<Self, CallError> {
        Self::from_bridge(bridge)
    }

    fn from_bridge(bridge: BridgeRuntime) -> Result<Self, CallError> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("phone-bridge")
            .enable_all()
            .build()
            .map_err(|_| CallError::Unavailable)?;
        Ok(Self {
            runtime: Some(runtime),
            bridge: Arc::new(bridge),
        })
    }

    pub fn bridge(&self) -> &Arc<BridgeRuntime> {
        &self.bridge
    }

    /// One host method, as `host_bring_up::call` sent it over the pipe.
    pub fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, CallError> {
        let Some(runtime) = self.runtime.as_ref() else {
            return Err(CallError::Exited);
        };
        let (sender, receiver) = mpsc::sync_channel(1);
        let bridge = Arc::clone(&self.bridge);
        let method = method.to_owned();
        runtime.spawn(async move {
            let answer = bridge.dispatch(&method, params).await;
            let _ = sender.send(answer);
        });
        match receiver.recv_timeout(timeout) {
            Ok(answer) => Ok(answer),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(CallError::Timeout),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(CallError::Exited),
        }
    }

    /// Stops the transport from any thread, even while a `call` is running:
    /// what the shell's kill handle does to a child process. Bounded wait.
    pub fn kill_switch(&self) -> Arc<dyn Fn() + Send + Sync> {
        let handle = self.runtime.as_ref().map(|runtime| runtime.handle().clone());
        let bridge = Arc::clone(&self.bridge);
        Arc::new(move || {
            let Some(handle) = handle.as_ref() else {
                return;
            };
            let (sender, receiver) = mpsc::sync_channel(1);
            let bridge = Arc::clone(&bridge);
            handle.spawn(async move {
                let _ = sender.send(bridge.stop().await);
            });
            let _ = receiver.recv_timeout(DROP_STOP_BUDGET);
        })
    }

    /// The threads are gone (after `shutdown`).
    pub fn is_closed(&self) -> bool {
        self.runtime.is_none()
    }

    /// Stop the transport and release the threads (the stdin-EOF path of host.mjs).
    pub fn shutdown(mut self) {
        self.close();
    }

    fn close(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            let (sender, receiver) = mpsc::sync_channel(1);
            let bridge = Arc::clone(&self.bridge);
            runtime.spawn(async move {
                let _ = sender.send(bridge.stop().await);
            });
            let _ = receiver.recv_timeout(DROP_STOP_BUDGET);
            // Aborts whatever is left; every socket task goes with it.
            runtime.shutdown_background();
        }
    }
}

impl Drop for BlockingBridgeRuntime {
    fn drop(&mut self) {
        self.close();
    }
}
