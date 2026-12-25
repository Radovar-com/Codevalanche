//! The deferred account bootstrap does no construction work before the first
//! healthy demand, constructs once, and retries a failed construction a
//! bounded number of times, then again on a later healthy.
//!
//! These tests counted HTTP requests to a fake sidecar's OIDC route until
//! 51b52b3871 moved the broker configuration into the native account
//! authority; they now count calls of the same authority factory.
use super::{
    account_auth::{AccountAuthAuthorityImpl, AccountAuthConfig, AuthorityBinding},
    node_demand_account_bootstrap::{AccountAuthBootstrap, AuthorityFactory},
    Changes,
};
use serde_json::Value;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};

/// The authority factory as registration builds it, without an account
/// backend (accounts disabled); `available` decides whether construction
/// succeeds, as the broker configuration did.
fn factory(
    calls: Arc<AtomicUsize>,
    available: Arc<AtomicBool>,
    changes: Arc<Changes>,
) -> AuthorityFactory {
    Arc::new(move |state_sink| {
        calls.fetch_add(1, Ordering::SeqCst);
        changes.bump();
        if !available.load(Ordering::SeqCst) {
            return Err("account_auth_native_authority_unavailable".into());
        }
        Ok(Arc::new(AccountAuthAuthorityImpl::new(AccountAuthConfig {
            executable_path: None,
            binding: AuthorityBinding::default(),
            backend: None,
            state_sink,
        })))
    })
}

#[test]
fn the_account_authority_is_constructed_once_and_only_after_first_healthy_demand() {
    let calls = Arc::new(AtomicUsize::new(0));
    let changes = Arc::new(Changes::default());
    let account = AccountAuthBootstrap::deferred(
        factory(
            calls.clone(),
            Arc::new(AtomicBool::new(true)),
            changes.clone(),
        ),
        changes.sink(),
    );

    assert_eq!(
        calls.load(Ordering::SeqCst),
        0,
        "registration constructed the account authority before first demand"
    );
    account.restore_at_boot();
    account.restore_after_backend_restart();
    for path in ["accountAuth.getState", "accountAuth.onState"] {
        assert_eq!(
            account.invoke(path, &Value::Null)["state"]["phase"],
            "restoring"
        );
    }
    assert_eq!(calls.load(Ordering::SeqCst), 0);

    account.start_for_healthy();
    account.start_for_healthy();
    changes.wait_until(|| {
        account.invoke("accountAuth.onState", &Value::Null)["state"]["phase"] == "idle"
    });
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "first Healthy constructs the original authority once"
    );
    assert_eq!(
        account.invoke("accountAuth.onState", &Value::Null)["state"]["capabilities"]["accounts"],
        "disabled"
    );
}

#[test]
fn unavailable_broker_configuration_keeps_restore_pending_and_a_later_healthy_can_retry() {
    let calls = Arc::new(AtomicUsize::new(0));
    let configured = Arc::new(AtomicBool::new(false));
    let changes = Arc::new(Changes::default());
    let account = AccountAuthBootstrap::deferred(
        factory(calls.clone(), configured.clone(), changes.clone()),
        changes.sink(),
    );
    account.start_for_healthy();
    changes.wait_until(|| {
        let state = account.invoke("accountAuth.onState", &Value::Null)["state"].clone();
        state["phase"] != "restoring" || state["errorCode"].is_string()
    });
    let state = account.invoke("accountAuth.onState", &Value::Null)["state"].clone();
    assert_eq!(
        state["phase"], "restoring",
        "unknown broker configuration became Guest"
    );
    assert!(state["user"].is_null());
    assert!(
        state["errorCode"].is_string(),
        "bounded failures need a visible bootstrap error"
    );
    account.set_demand_gate(Arc::new(|| Ok(Box::new(()))));
    assert_eq!(
        account.invoke("accountAuth.skip", &Value::Null)["error"],
        "account_auth_not_ready"
    );
    let failed_attempts = calls.load(Ordering::SeqCst);
    assert!(
        (1..=3).contains(&failed_attempts),
        "configuration retry was not bounded"
    );
    configured.store(true, Ordering::SeqCst);
    account.start_for_healthy();
    changes.wait_until(|| {
        account.invoke("accountAuth.onState", &Value::Null)["state"]["phase"] == "idle"
    });
    assert!(
        calls.load(Ordering::SeqCst) > failed_attempts,
        "failed bootstrap permanently consumed the factory"
    );
    assert_eq!(
        account.invoke("accountAuth.onState", &Value::Null)["state"]["capabilities"]["accounts"],
        "disabled"
    );
}
