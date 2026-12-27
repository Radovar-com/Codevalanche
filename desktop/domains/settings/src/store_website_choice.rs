use super::{SettingsReadError, SettingsStore, Value, default_settings, json, normalize_block};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Mutex, MutexGuard, OnceLock, PoisonError},
};

/// The part of a readable `browser` block that still holds when a later read
/// fails or the file is gone.
struct WebsiteChoice {
    mode: &'static str,
    blocked: Vec<String>,
}
impl WebsiteChoice {
    fn browser(&self, mode: &str) -> Value {
        let rows = self
            .blocked
            .iter()
            .map(|origin| json!({"origin":origin,"openWebsites":"block","downloads":"inherit"}))
            .collect::<Vec<_>>();
        json!({"openWebsites":mode,"siteOverrides":rows})
    }
}

/// One entry per settings file this process has read.
fn last_read() -> MutexGuard<'static, HashMap<PathBuf, WebsiteChoice>> {
    static LAST: OnceLock<Mutex<HashMap<PathBuf, WebsiteChoice>>> = OnceLock::new();
    LAST.get_or_init(Mutex::default).lock().unwrap_or_else(PoisonError::into_inner)
}

impl SettingsStore {
    /// The `browser` block that decides which sites an agent may open. A file
    /// that cannot be read may hold Ask or Block: the last one read by this
    /// process is kept, and without one the person is asked, never Allow. When
    /// the file is missing, an Ask or Block this process knows still holds;
    /// without one the profile never chose and the defaults apply.
    pub fn website_choice(
        &self,
        read: Result<serde_json::Value, SettingsReadError>,
    ) -> serde_json::Value {
        match read {
            Ok(browser) => {
                self.remember_website_choice(&normalize_block("browser", &browser.clone().into()));
                browser
            }
            Err(SettingsReadError::Missing) => self
                .website_choice_of_a_missing_file()
                .map_or(serde_json::Value::Null, |kept| kept.to_serde_lossy()),
            Err(_) if self.environment.settings_path().is_none() => serde_json::Value::Null,
            Err(_) => self.kept_website_choice().to_serde_lossy(),
        }
    }

    pub(super) fn remember_website_choice(&self, browser: &Value) {
        let Some(path) = self.environment.settings_path() else {
            return;
        };
        let mode = match browser["openWebsites"].as_str() {
            Some("block") => "block",
            Some("allow") => "allow",
            _ => "ask",
        };
        let blocked = browser["siteOverrides"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| row["openWebsites"] == "block")
            .filter_map(|row| row["origin"].as_str().map(str::to_owned))
            .collect();
        last_read().insert(path, WebsiteChoice { mode, blocked });
    }

    /// An Allow is not trusted once the file cannot be read.
    fn kept_website_choice(&self) -> Value {
        let last = last_read();
        let Some(choice) = self.environment.settings_path().and_then(|path| last.get(&path)) else {
            return json!({"openWebsites":"ask"});
        };
        choice.browser(if choice.mode == "allow" { "ask" } else { choice.mode })
    }

    /// `None` when nothing the person closed would be lost with the file.
    fn website_choice_of_a_missing_file(&self) -> Option<Value> {
        let last = last_read();
        let choice = last.get(&self.environment.settings_path()?)?;
        (choice.mode != "allow" || !choice.blocked.is_empty()).then(|| choice.browser(choice.mode))
    }

    /// What a file that cannot be read shows and, once a whole save repairs it,
    /// what is written: the defaults, but not their Allow for websites.
    pub(super) fn settings_without_a_readable_file(&self) -> Value {
        let mut settings = default_settings();
        settings["browser"] = normalize_block("browser", &self.kept_website_choice());
        settings
    }

    /// What a missing file shows and the first save writes: the defaults, with
    /// the Ask or Block this process still knows.
    pub(super) fn settings_without_a_file(&self) -> Value {
        let mut settings = default_settings();
        if let Some(kept) = self.website_choice_of_a_missing_file() {
            settings["browser"] = normalize_block("browser", &kept);
        }
        settings
    }
}
