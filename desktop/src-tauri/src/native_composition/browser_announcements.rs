//! The profile's state stream, as the rest of the app reaches it: the agents' browser tells the
//! page over it that something waits, and Safe Reset stops it from watching the folders it deletes.
use crate::proxy::state_notifications::{StateNotifications, BROWSER_COMMANDS, BROWSER_CONSENT};
use codevalanche_browser_runtime::BrowserAuthority;
use std::{collections::BTreeMap, path::Path, sync::{Arc, Mutex, Weak}, time::Duration};

static STREAM: Mutex<Weak<StateNotifications>> = Mutex::new(Weak::new());

fn stream() -> Option<Arc<StateNotifications>> {
    STREAM.lock().unwrap_or_else(|p| p.into_inner()).upgrade()
}

/// Before Safe Reset deletes: false when the app still watches its folders.
pub fn let_folders_go() -> bool {
    stream().is_none_or(|stream| stream.let_folders_go(Duration::from_secs(15)))
}
/// After one that deleted nothing.
pub fn watch_folders() {
    if let Some(stream) = stream() { stream.watch_folders() }
}

/// The profile's state stream, told of every command queued for the page.
pub fn for_profile(environment: &BTreeMap<String, String>, settings_path: &Path) -> Option<Arc<StateNotifications>> {
    let notifications = StateNotifications::for_profile(environment, settings_path).ok()?;
    *STREAM.lock().unwrap_or_else(|p| p.into_inner()) = Arc::downgrade(&notifications);
    let queued = notifications.clone();
    super::agents_owners_browser::broker().on_queued(move || queued.announce(BROWSER_COMMANDS));
    Some(notifications)
}

/// Tells the stream of every question the browser has for the person.
pub fn of_consent(notifications: Option<&Arc<StateNotifications>>, authority: &BrowserAuthority) {
    if let Some(notifications) = notifications.cloned() {
        authority.consent_store().on_change(move || notifications.announce(BROWSER_CONSENT));
    }
}
