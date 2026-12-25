use super::{SettingsReadError, SettingsStore, Value, default_settings, json, normalize_block};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Mutex, MutexGuard, OnceLock, PoisonError},
};

/// The part of a readable `browser` block that still holds when a later read fails.
struct WebsiteChoice {
    mode: &'static str,
    blocked: Vec<String>,
}

/// One entry per settings file this process has read.
fn last_read() -> MutexGuard<'static, HashMap<PathBuf, WebsiteChoice>> {
    static LAST: OnceLock<Mutex<HashMap<PathBuf, WebsiteChoice>>> = OnceLock::new();
    LAST.get_or_init(Mutex::default).lock().unwrap_or_else(PoisonError::into_inner)
}

impl SettingsStore {
    /// The `browser` block that decides which sites an agent may open. A missing
    /// file is a profile that never chose, so the defaults apply. A file that
    /// cannot be read may hold Ask or Block: the last one read by this process
    /// is kept, and without one the person is asked. It never answers Allow.
    pub fn website_choice(
        &self,
        read: Result<serde_json::Value, SettingsReadError>,
    ) -> serde_json::Value {
        match read {
            Ok(browser) => {
                self.remember_website_choice(&normalize_block("browser", &browser.clone().into()));
                browser
            }
            Err(SettingsReadError::Missing) => serde_json::Value::Null,
            Err(_) if self.environment.settings_path().is_none() => serde_json::Value::Null,
            Err(_) => self.kept_website_choice().to_serde_lossy(),
        }
    }

    pub(super) fn remember_website_choice(&self, browser: &Value) {
        let Some(path) = self.environment.settings_path() else {
            return;
        };
        let mode = if browser["openWebsites"] == "block" { "block" } else { "ask" };
        let blocked = browser["siteOverrides"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| row["openWebsites"] == "block")
            .filter_map(|row| row["origin"].as_str().map(str::to_owned))
            .collect();
        last_read().insert(path, WebsiteChoice { mode, blocked });
    }

    fn kept_website_choice(&self) -> Value {
        let last = last_read();
        let Some(choice) = self.environment.settings_path().and_then(|path| last.get(&path)) else {
            return json!({"openWebsites":"ask"});
        };
        let rows = choice
            .blocked
            .iter()
            .map(|origin| json!({"origin":origin,"openWebsites":"block","downloads":"inherit"}))
            .collect::<Vec<_>>();
        json!({"openWebsites":choice.mode,"siteOverrides":rows})
    }

    /// What a file that cannot be read shows and, once a whole save repairs it,
    /// what is written: the defaults, but not their Allow for websites.
    pub(super) fn settings_without_a_readable_file(&self) -> Value {
        let mut settings = default_settings();
        settings["browser"] = normalize_block("browser", &self.kept_website_choice());
        settings
    }
}
