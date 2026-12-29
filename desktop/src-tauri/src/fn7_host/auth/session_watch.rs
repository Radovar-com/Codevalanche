//! One watch follows the installed authority, independently of Studio windows.
use super::{AccountAuthority, SessionCookieJar};
use crate::native_composition::shared::LiveSession;
use std::{collections::BTreeMap, sync::Arc, time::Duration};

pub(super) fn start(
    authority: &Arc<AccountAuthority>,
    values: &BTreeMap<String, String>,
    jar: &Arc<SessionCookieJar>,
) -> Result<(), &'static str> {
    let owner = Arc::downgrade(authority);
    let live = LiveSession::new(jar.clone(), values);
    std::thread::Builder::new()
        .name("fn7-session-watch".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_millis(250));
            let Some(current) = owner.upgrade() else {
                return;
            };
            let Some(installed) = super::AUTHORITY.get() else {
                continue;
            };
            if !Arc::ptr_eq(&current, installed) {
                return;
            }
            if let Some((observed, _)) = live.observation() {
                observed.watch(super::session_activity::session_busy);
            }
        })
        .map(|_| ())
        .map_err(|_| "fn7_session_watch_unavailable")
}

pub(crate) fn power_transition() {
    if let Some(store) = super::AUTHORITY.get().and_then(|a| a.custody.as_ref()) {
        store.invalidate_confirmations();
    }
}
