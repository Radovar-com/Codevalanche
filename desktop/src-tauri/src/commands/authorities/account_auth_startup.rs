//! Attach the account observer before restore and defer guest sync to the live account state.

use super::AccountAuthBootstrap;
use crate::proxy::cookies::SessionCookieJar;
use serde_json::Value;
use std::sync::{Arc, Mutex, Weak};

pub(super) fn attach(
    account_auth: &Arc<AccountAuthBootstrap>,
    account_for_observer: &Mutex<Weak<AccountAuthBootstrap>>,
    session_jar: &SessionCookieJar,
) {
    if let Ok(mut held) = account_for_observer.lock() {
        *held = Arc::downgrade(account_auth);
    }
    // The stored account comes back on its own at boot; the sidecar is already
    // answering here (registration runs after `sidecar_ready`), so the session
    // cookie can be re-established before the renderer asks who is signed in.
    account_auth.restore_at_boot();
    // A provisional local cookie does not settle the destination of a catch-up.
    // Read the same current state as the native subscribers, without retaining the broker.
    let import_account = Arc::downgrade(account_auth);
    let _ = session_jar.guest_autosync.set(Box::new(move || {
        let Some(account) = import_account.upgrade() else { return Some(false) };
        let reply = account.invoke("accountAuth.onState", &Value::Null);
        if reply["ok"] != true { return Some(false); }
        let state = &reply["state"];
        match state["phase"].as_str() {
            Some("restoring") => None,
            Some("idle") => Some(state["errorCode"].is_null()),
            Some("success") => Some(state["mode"] == "skip"),
            _ => Some(false),
        }
    }));
}
