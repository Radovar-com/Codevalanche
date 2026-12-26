//! Account registration waits for actual Node demand in the optional mode.
//!
//! Broker configuration requires private HTTP, so even constructing the real
//! authority before the first wake would launch Node during static navigation.
//! Keep the first-paint restore hold until the original constructor and restore
//! can run against a health-ready process. The account state machine, broker,
//! credentials and capability discovery remain the original implementations.
use super::account_auth::{AccountAuthAuthorityImpl, StateSink};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex,
    },
    time::{Duration, Instant},
};

pub type AuthorityFactory =
    Arc<dyn Fn(StateSink) -> Result<Arc<AccountAuthAuthorityImpl>, String> + Send + Sync>;
pub type DemandGate = Arc<dyn Fn() -> Result<Box<dyn Send>, String> + Send + Sync>;
const BOOTSTRAP_TIMEOUT: Duration = Duration::from_secs(60);
const BOOTSTRAP_ATTEMPTS: usize = 3;
const BOOTSTRAP_RETRY_PAUSE: Duration = Duration::from_millis(100);

/// Registration's bridge observers read the same view for legacy and demand
/// authorities. The original authority remains directly usable by its tests.
pub trait AccountAuthView {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

impl AccountAuthView for AccountAuthAuthorityImpl {
    fn invoke(&self, path: &str, request: &Value) -> Value {
        AccountAuthAuthorityImpl::invoke(self, path, request)
    }
}

impl<T: AccountAuthView + ?Sized> AccountAuthView for Arc<T> {
    fn invoke(&self, path: &str, request: &Value) -> Value {
        (**self).invoke(path, request)
    }
}

pub struct AccountAuthBootstrap {
    authority: Mutex<Option<Arc<AccountAuthAuthorityImpl>>>,
    factory: Mutex<Option<AuthorityFactory>>,
    gate: Mutex<Option<DemandGate>>,
    changed: Condvar,
    stopped: AtomicBool,
    initializing: AtomicBool,
    bootstrap_failed: AtomicBool,
    sink: StateSink,
    publication: Mutex<()>,
}

impl AccountAuthBootstrap {
    /// The flag-off path retains the already constructed, original authority.
    pub fn ready(authority: Arc<AccountAuthAuthorityImpl>) -> Arc<Self> {
        Arc::new(Self {
            authority: Mutex::new(Some(authority)),
            factory: Mutex::new(None),
            gate: Mutex::new(None),
            changed: Condvar::new(),
            stopped: AtomicBool::new(false),
            initializing: AtomicBool::new(false),
            bootstrap_failed: AtomicBool::new(false),
            sink: Arc::new(|_| {}),
            publication: Mutex::new(()),
        })
    }

    /// Stores construction work without running it or starting a worker.
    pub fn deferred(factory: AuthorityFactory, sink: StateSink) -> Arc<Self> {
        Arc::new(Self {
            authority: Mutex::new(None),
            factory: Mutex::new(Some(factory)),
            gate: Mutex::new(None),
            changed: Condvar::new(),
            stopped: AtomicBool::new(false),
            initializing: AtomicBool::new(false),
            bootstrap_failed: AtomicBool::new(false),
            sink,
            publication: Mutex::new(()),
        })
    }

    fn current(&self) -> Option<Arc<AccountAuthAuthorityImpl>> {
        self.authority.lock().ok()?.clone()
    }

    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        if let Some(authority) = self.current() {
            return authority.invoke(path, request);
        }
        if matches!(path, "accountAuth.getState" | "accountAuth.onState") {
            return json!({"ok":true,"state":self.restoring_state()});
        }
        if self.stopped.load(Ordering::Acquire) {
            return unavailable("account_auth_bootstrap_stopped");
        }
        // An actual native account action may be the first operation needing
        // Node. Reserve demand before waiting; getters never take this path.
        let gate = self.gate.lock().ok().and_then(|gate| gate.clone());
        let Some(gate) = gate else {
            return unavailable("account_auth_restoring");
        };
        let _lease = match gate() {
            Ok(lease) => lease,
            Err(error) => return unavailable(&error),
        };
        match self.wait_for_authority() {
            Ok(authority) => authority.invoke(path, request),
            Err(error) => unavailable(error),
        }
    }

    fn wait_for_authority(&self) -> Result<Arc<AccountAuthAuthorityImpl>, &'static str> {
        let deadline = Instant::now() + BOOTSTRAP_TIMEOUT;
        let mut slot = self
            .authority
            .lock()
            .map_err(|_| "account_auth_bootstrap_unavailable")?;
        loop {
            if self.stopped.load(Ordering::Acquire) {
                return Err("account_auth_bootstrap_stopped");
            }
            if let Some(authority) = slot.as_ref() {
                return Ok(authority.clone());
            }
            if self.bootstrap_failed.load(Ordering::Acquire)
                && !self.initializing.load(Ordering::Acquire)
            {
                return Err("account_auth_bootstrap_unavailable");
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("account_auth_bootstrap_timeout");
            }
            slot = self
                .changed
                .wait_timeout(slot, remaining)
                .map_err(|_| "account_auth_bootstrap_unavailable")?
                .0;
        }
    }

    pub fn set_demand_gate(&self, gate: DemandGate) {
        if let Ok(mut slot) = self.gate.lock() {
            *slot = Some(gate);
        }
    }

    pub fn restore_at_boot(&self) {
        if let Some(authority) = self.current() {
            authority.restore_at_boot();
        } else {
            self.publish(self.restoring_state());
        }
    }

    pub fn restore_after_backend_restart(&self) {
        if let Some(authority) = self.current() {
            authority.restore_after_backend_restart();
        }
    }

    /// Called only by the supervisor's Healthy lifecycle event. Replayed or
    /// repeated ready frames cannot run concurrent constructors. Exhausted
    /// configuration failures retain the restore hold and can retry on a later
    /// Healthy event; successful construction remains one-time.
    pub fn start_for_healthy(self: &Arc<Self>) {
        if self.stopped.load(Ordering::Acquire)
            || self.current().is_some()
            || self
                .initializing
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
        {
            return;
        }
        if self.current().is_some() {
            self.initializing.store(false, Ordering::Release);
            return;
        }
        let factory = self.factory.lock().ok().and_then(|factory| factory.clone());
        let Some(factory) = factory else {
            self.initializing.store(false, Ordering::Release);
            return;
        };
        self.bootstrap_failed.store(false, Ordering::Release);
        let bootstrap = self.clone();
        let spawned = std::thread::Builder::new()
            .name("codevalanche-demand-account-bootstrap".into())
            .spawn(move || {
                if bootstrap.stopped.load(Ordering::Acquire) {
                    return;
                }
                let recipient = Arc::downgrade(&bootstrap);
                let sink: StateSink = Arc::new(move |frame| {
                    if let Some(recipient) = recipient.upgrade() {
                        recipient.publish(frame);
                    }
                });
                for attempt in 0..BOOTSTRAP_ATTEMPTS {
                    if bootstrap.stopped.load(Ordering::Acquire) {
                        return;
                    }
                    let constructed =
                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            factory(sink.clone())
                        }));
                    if let Ok(Ok(authority)) = constructed {
                        if bootstrap.stopped.load(Ordering::Acquire) {
                            return;
                        }
                        // A configuration error is never converted to a
                        // guest-only authority. Only the real successful
                        // constructor may decide the account capabilities.
                        authority.restore_at_boot();
                        if let Ok(mut slot) = bootstrap.authority.lock() {
                            if bootstrap.stopped.load(Ordering::Acquire) {
                                return;
                            }
                            *slot = Some(authority.clone());
                            bootstrap.initializing.store(false, Ordering::Release);
                            bootstrap.changed.notify_all();
                        }
                        if let Ok(mut factory) = bootstrap.factory.lock() {
                            factory.take();
                        }
                        bootstrap.publish(
                            authority.invoke("accountAuth.onState", &Value::Null)["state"].clone(),
                        );
                        return;
                    }
                    if attempt + 1 < BOOTSTRAP_ATTEMPTS {
                        let slot = bootstrap
                            .authority
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        let _ = bootstrap.changed.wait_timeout_while(
                            slot,
                            BOOTSTRAP_RETRY_PAUSE,
                            |_| !bootstrap.stopped.load(Ordering::Acquire),
                        );
                    }
                }
                bootstrap.record_failure();
            });
        if spawned.is_err() {
            self.record_failure();
        }
    }

    fn record_failure(&self) {
        {
            let slot = self
                .authority
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if slot.is_some() || self.stopped.load(Ordering::Acquire) {
                return;
            }
            self.bootstrap_failed.store(true, Ordering::Release);
            self.initializing.store(false, Ordering::Release);
            self.changed.notify_all();
        }
        self.publish(self.restoring_state());
    }

    fn restoring_state(&self) -> Value {
        let mut state = restoring_state();
        if self.bootstrap_failed.load(Ordering::Acquire) {
            state["errorCode"] = json!("account_auth_bootstrap_unavailable");
        }
        state
    }

    pub fn stop(&self) {
        // The same mutex used by wait_timeout closes the check-to-wait race:
        // shutdown cannot notify just before a waiter goes to sleep.
        let _slot = self
            .authority
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.stopped.store(true, Ordering::Release);
        self.changed.notify_all();
    }

    fn publish(&self, frame: Value) {
        let Ok(_publication) = self.publication.lock() else {
            return;
        };
        // Use the same serialization for original state-machine publications
        // and the bootstrap snapshot. A completed restore or subsequent native
        // action cannot be followed by an obsolete initial restoring frame.
        if self.invoke("accountAuth.onState", &Value::Null)["state"] == frame {
            (self.sink)(frame);
        }
    }
}

impl AccountAuthView for AccountAuthBootstrap {
    fn invoke(&self, path: &str, request: &Value) -> Value {
        AccountAuthBootstrap::invoke(self, path, request)
    }
}

fn unavailable(error: &str) -> Value {
    // IPC failures use the existing account contract. Bootstrap diagnostics
    // belong in the state's bounded errorCode, never a new top-level variant.
    let error = match error {
        "account_auth_bootstrap_stopped" | "node_demand_stopped" | "node_demand_stopping" => {
            "host_authority_unavailable"
        }
        _ => "account_auth_not_ready",
    };
    json!({"ok":false,"error":error})
}

fn restoring_state() -> Value {
    json!({
        "phase":"restoring", "mode":"restore", "errorCode":Value::Null,
        "user":Value::Null, "offline":Value::Null,
        "capabilities":{
            "accounts":"disabled", "signup":false, "google":false,
            "apple":false, "github":false, "localFallback":true,
        },
    })
}

#[cfg(test)]
#[path = "account_bootstrap_tests/mod.rs"]
mod account_bootstrap_tests;
