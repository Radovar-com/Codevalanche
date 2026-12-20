//! Which plugin MCP servers did not start in the latest run, for the Plugins
//! page (Node `codevalancheDesktopPluginMcpHealth.ts`, 1.1.19). A server that
//! failed on every run was said once on that run's timeline and then
//! forgotten, so Settings > Plugins showed it on and healthy. This is only a
//! process-wide note of the last answer per provider and server name: a failure sets it, a
//! later successful start clears it, nothing is written to disk.
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

type Entry = (Option<&'static str>, i64);
type Observations = HashMap<String, Entry>;
fn latest() -> &'static Mutex<Observations> {
    static LATEST: OnceLock<Mutex<Observations>> = OnceLock::new();
    LATEST.get_or_init(Default::default)
}
fn key_of(provider: &str, name: &str) -> String {
    format!("{provider}:{}", name.trim().to_lowercase())
}

/// `noteCodevalancheDesktopPluginMcpStartup`: `failed` or `needs_sign_in`
/// sets the server's note, `None` (it started) clears it.
pub fn note_startup(provider: &str, name: &str, problem: Option<&'static str>) {
    let Ok(mut latest) = latest().lock() else { return };
    if latest.len() >= 512 && !latest.contains_key(&key_of(provider, name)) {
        if let Some(oldest) = latest.iter().min_by_key(|(_, (_, at))| *at).map(|(k, _)| k.clone()) {
            latest.remove(&oldest);
        }
    }
    latest.insert(key_of(provider, name), (problem, chrono::Utc::now().timestamp_millis()));
}

/// The last signal with this name in this app session. Not a live health probe.
pub(crate) fn observed(provider: &str, name: &str) -> Option<Entry> {
    latest().lock().ok()?.get(&key_of(provider, name)).copied()
}

/// `readCodevalancheDesktopPluginMcpHealth`: the problem the server had in the
/// latest run that started it, or `None`.
pub fn read(provider: &str, server_name: Option<&str>) -> Option<&'static str> {
    let name = server_name.filter(|n| !n.is_empty())?;
    observed(provider, name)?.0
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_failure_is_remembered_by_name_until_a_later_start_clears_it() {
        super::note_startup("codex", " Linear-Health-Test ", Some("needs_sign_in"));
        assert_eq!(super::read("codex", Some("linear-health-test")), Some("needs_sign_in"));
        super::note_startup("codex", "linear-health-test", Some("failed"));
        assert_eq!(super::read("codex", Some("LINEAR-HEALTH-TEST")), Some("failed"));
        super::note_startup("claude-code", "linear-health-test", None);
        assert_eq!(super::read("codex", Some("linear-health-test")), Some("failed"));
        super::note_startup("codex", "linear-health-test", None);
        assert_eq!(super::read("codex", Some("linear-health-test")), None);
        assert_eq!(super::read("codex", None), None);
        let (issue, at) = super::observed("codex", "linear-health-test").unwrap();
        assert_eq!(issue, None);
        assert!(at > 0);
        assert!(super::observed("codex", "absent-signal").is_none());
    }
}
