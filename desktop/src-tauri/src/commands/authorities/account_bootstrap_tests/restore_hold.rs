use super::{
    account_auth::{
        self, AccountAuthAuthorityImpl, AccountAuthBackend, AccountAuthCapabilities,
        AccountAuthConfig, AuthProgress, AuthorityBinding, CancellationToken,
        RestoredOfflineSession, StateSink,
    },
    node_demand_account_bootstrap::AccountAuthBootstrap,
    sidecar_supervisor::demand::{DemandConfig, IdleObservation, NodeDemand},
    Changes,
};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Condvar, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

/// A stored account whose restore holds until the test releases it.
struct StoredAccount {
    restores: AtomicUsize,
    released: Mutex<bool>,
    release: Condvar,
    changes: Arc<Changes>,
}
impl StoredAccount {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            restores: AtomicUsize::new(0),
            released: Mutex::new(false),
            release: Condvar::new(),
            changes: Arc::new(Changes::default()),
        })
    }
    fn release(&self) {
        *self.released.lock().unwrap() = true;
        self.release.notify_all();
    }
}
impl AccountAuthBackend for StoredAccount {
    fn capabilities(&self) -> AccountAuthCapabilities {
        AccountAuthCapabilities {
            accounts: "configured",
            signup: true,
            google: true,
            apple: false,
            github: false,
            local_fallback: true,
        }
    }
    fn list_accounts(&self) -> Value {
        json!({"ok":true,"accounts":[]})
    }
    fn sign_in(
        &self,
        _: &str,
        _: &CancellationToken,
        _: &mut dyn FnMut(AuthProgress),
    ) -> Result<Value, String> {
        Err("test_no_sign_in".into())
    }
    fn sign_out(&self) -> Result<(), String> {
        Ok(())
    }
    fn restore_session_cancellable(
        &self,
        cancellation: &CancellationToken,
        _: &mut dyn FnMut(RestoredOfflineSession),
    ) -> Result<Option<Value>, String> {
        self.restores.fetch_add(1, Ordering::SeqCst);
        self.changes.bump();
        // The token has no wake-up of its own, so it is looked at whenever the
        // bounded wait for the release returns.
        let mut released = self.released.lock().unwrap();
        while !*released {
            if cancellation.is_cancelled() {
                return Err("operation_canceled".into());
            }
            released = self
                .release
                .wait_timeout(released, Duration::from_millis(50))
                .unwrap()
                .0;
        }
        Ok(Some(
            json!({"userId":"stored-user","tenantId":"stored-tenant","email":"stored@example.test"}),
        ))
    }
    fn switch_account(&self, _: &str, _: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> {
        Err("test_no_switch".into())
    }
}

fn real_authority(
    backend: Arc<StoredAccount>,
    binding: AuthorityBinding,
    sink: StateSink,
) -> Arc<AccountAuthAuthorityImpl> {
    Arc::new(AccountAuthAuthorityImpl::new(AccountAuthConfig {
        executable_path: None,
        binding,
        backend: Some(backend),
        state_sink: sink,
    }))
}

#[test]
fn first_healthy_keeps_the_original_restore_hold_until_stored_identity_is_known() {
    let backend = StoredAccount::new();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let recorded = frames.clone();
    let changes = backend.changes.clone();
    let published = changes.clone();
    let sink: StateSink = Arc::new(move |frame| {
        recorded.lock().unwrap().push(frame);
        published.bump();
    });
    let stored = backend.clone();
    let callback = Arc::new(Mutex::new(None::<StateSink>));
    let captured = callback.clone();
    let account = AccountAuthBootstrap::deferred(
        Arc::new(move |state_sink| {
            *captured.lock().unwrap() = Some(state_sink.clone());
            Ok(real_authority(
                stored.clone(),
                AuthorityBinding::default(),
                state_sink,
            ))
        }),
        sink,
    );
    account.restore_at_boot();
    account.start_for_healthy();
    changes.wait_until(|| backend.restores.load(Ordering::SeqCst) == 1);
    let state = account.invoke("accountAuth.getState", &Value::Null)["state"].clone();
    assert_eq!(state["phase"], "restoring");
    assert_eq!(state["user"], Value::Null);
    assert!(
        frames
            .lock()
            .unwrap()
            .iter()
            .all(|frame| frame["phase"] == "restoring"),
        "the guest escaped before restore settled"
    );
    backend.release();
    changes.wait_until(|| {
        account.invoke("accountAuth.onState", &Value::Null)["state"]["phase"] == "success"
    });
    let state = account.invoke("accountAuth.onState", &Value::Null)["state"].clone();
    assert_eq!(state["user"]["userId"], "stored-user");
    assert_eq!(state["capabilities"]["signup"], true);
    assert_eq!(backend.restores.load(Ordering::SeqCst), 1);
    changes.wait_until(|| {
        frames
            .lock()
            .unwrap()
            .last()
            .is_some_and(|frame| frame["phase"] == "success")
    });
    let delivered = frames.lock().unwrap().len();
    let mut obsolete = state.clone();
    obsolete["phase"] = json!("restoring");
    obsolete["user"] = Value::Null;
    callback.lock().unwrap().as_ref().unwrap()(obsolete);
    assert_eq!(
        frames.lock().unwrap().len(),
        delivered,
        "an obsolete bootstrap frame followed the restored account"
    );
    account.restore_after_backend_restart();
    changes.wait_until(|| backend.restores.load(Ordering::SeqCst) == 2);
}

#[test]
fn durable_guest_is_preserved_when_actual_broker_construction_is_deferred() {
    let profile = tempfile::tempdir().unwrap();
    std::fs::write(
        profile.path().join("account-entry-choice.json"),
        json!({"version":1,"choice":"guest"}).to_string(),
    )
    .unwrap();
    let binding = AuthorityBinding {
        user_data_path: profile.path().to_string_lossy().into_owned(),
        ..AuthorityBinding::default()
    };
    let backend = StoredAccount::new();
    let stored = backend.clone();
    let account = AccountAuthBootstrap::deferred(
        Arc::new(move |state_sink| Ok(real_authority(stored.clone(), binding.clone(), state_sink))),
        backend.changes.sink(),
    );
    let changes = backend.changes.clone();
    account.start_for_healthy();
    changes.wait_until(|| {
        account.invoke("accountAuth.onState", &Value::Null)["state"]["phase"] == "idle"
    });
    let state = account.invoke("accountAuth.onState", &Value::Null)["state"].clone();
    assert_eq!(state["mode"], "skip");
    assert_eq!(state["capabilities"]["accounts"], "configured");
    assert_eq!(backend.restores.load(Ordering::SeqCst), 0);
}

#[test]
fn legacy_ready_wrapper_forwards_the_original_authority_state_and_actions() {
    let backend = StoredAccount::new();
    let original = real_authority(
        backend,
        AuthorityBinding::default(),
        account_auth::null_state_sink(),
    );
    let account = AccountAuthBootstrap::ready(original.clone());
    for path in [
        "accountAuth.getState",
        "accountAuth.onState",
        "accountAuth.listAccounts",
    ] {
        assert_eq!(
            account.invoke(path, &Value::Null),
            original.invoke(path, &Value::Null)
        );
    }
    assert_eq!(account.invoke("accountAuth.skip", &Value::Null)["ok"], true);
    assert_eq!(
        account.invoke("accountAuth.onState", &Value::Null),
        original.invoke("accountAuth.onState", &Value::Null)
    );
    account.start_for_healthy();
    assert_eq!(
        account.invoke("accountAuth.onState", &Value::Null),
        original.invoke("accountAuth.onState", &Value::Null)
    );
}

#[test]
fn pending_native_action_holds_demand_before_waiting_and_shutdown_releases_it() {
    let release = Arc::new((Mutex::new(false), Condvar::new()));
    let construction = Arc::new(AtomicBool::new(false));
    let changes = Arc::new(Changes::default());
    let (released, started, constructing) =
        (release.clone(), construction.clone(), changes.clone());
    let account = AccountAuthBootstrap::deferred(
        Arc::new(move |_state_sink| {
            started.store(true, Ordering::SeqCst);
            constructing.bump();
            let (lock, changed) = &*released;
            let mut allow = lock.lock().unwrap();
            while !*allow {
                allow = changed.wait(allow).unwrap();
            }
            Ok(Arc::new(AccountAuthAuthorityImpl::new(
                AccountAuthConfig::unavailable(),
            )))
        }),
        account_auth::null_state_sink(),
    );
    let wake_account = account.clone();
    let demand = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::ZERO,
            wait_timeout: Duration::from_secs(1),
        },
        false,
        Arc::new(move || {
            wake_account.start_for_healthy();
            Ok(())
        }),
        Arc::new(|| Ok(())),
    );
    demand.set_observer(Arc::new(|| IdleObservation::Idle));
    let gate_demand = demand.clone();
    account.set_demand_gate(Arc::new(move || {
        gate_demand
            .acquire()
            .map(|lease| Box::new(lease) as Box<dyn Send>)
    }));
    let pending = account.clone();
    let action = thread::spawn(move || pending.invoke("accountAuth.skip", &Value::Null));
    changes.wait_until(|| construction.load(Ordering::SeqCst));
    assert!(
        !demand.try_sleep(Instant::now()).unwrap(),
        "pending native action lost its demand reservation"
    );
    account.stop();
    assert_eq!(
        action.join().unwrap()["error"],
        "host_authority_unavailable"
    );
    assert!(
        demand.try_sleep(Instant::now()).unwrap(),
        "stopped action retained its reservation"
    );
    let (lock, changed) = &*release;
    *lock.lock().unwrap() = true;
    changed.notify_all();
}

#[test]
fn stopped_pending_actions_do_not_request_a_node_wake() {
    let account = AccountAuthBootstrap::deferred(
        Arc::new(|_| panic!("stopped constructor ran")),
        account_auth::null_state_sink(),
    );
    let wakes = Arc::new(AtomicUsize::new(0));
    let requested = wakes.clone();
    account.set_demand_gate(Arc::new(move || {
        requested.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(()))
    }));
    account.stop();
    account.start_for_healthy();
    assert_eq!(
        account.invoke("accountAuth.skip", &Value::Null)["error"],
        "host_authority_unavailable"
    );
    assert_eq!(wakes.load(Ordering::SeqCst), 0);
}

#[test]
fn pending_and_stopped_responses_use_the_existing_account_ipc_error_codes() {
    let account = AccountAuthBootstrap::deferred(
        Arc::new(|_| panic!("state-only contract checks must not construct the broker")),
        account_auth::null_state_sink(),
    );
    assert_eq!(
        account.invoke("accountAuth.skip", &Value::Null)["error"],
        "account_auth_not_ready"
    );
    account.set_demand_gate(Arc::new(|| Err("node_demand_launch_failed".to_owned())));
    assert_eq!(
        account.invoke("accountAuth.skip", &Value::Null)["error"],
        "account_auth_not_ready"
    );
    account.stop();
    assert_eq!(
        account.invoke("accountAuth.skip", &Value::Null)["error"],
        "host_authority_unavailable"
    );
}
