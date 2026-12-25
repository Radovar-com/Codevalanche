use super::{
    SETTINGS_SCHEMA_VERSION, SettingsStore, Value, acquire, normalize_block, parse_document,
    persist_document, read_strict_document, verify_mutation_path,
};
use std::io;

impl SettingsStore {
    /// Apply a browser-only change without parsing or rewriting unrelated provider preferences.
    pub fn update_browser_preferences(
        &self,
        admitted_first_run: Option<&Value>,
        update: impl FnOnce(&Value) -> Value,
    ) -> io::Result<()> {
        let unavailable = || io::Error::other("settings_unavailable");
        let path = self.environment.settings_path().ok_or_else(unavailable)?;
        let parent = path
            .parent()
            .filter(|parent| parent.is_absolute())
            .ok_or_else(unavailable)?;
        verify_mutation_path(parent)?;
        let _lock = acquire(&path)?;
        let mut document = match read_strict_document(&path) {
            Ok(bytes) => {
                let raw = std::str::from_utf8(&bytes).map_err(|_| unavailable())?;
                parse_document(raw).map_err(|_| unavailable())?
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                admitted_first_run.cloned().ok_or_else(unavailable)?
            }
            Err(error) => return Err(error),
        };
        if document["schemaVersion"] != SETTINGS_SCHEMA_VERSION || !document["providers"].is_array() {
            return Err(unavailable());
        }
        document["browser"] = update(&document["browser"]);
        let json = crate::js_json::stringify(&document.to_js(), true);
        persist_document(&path, &json, true)?;
        self.remember_website_choice(&normalize_block("browser", &document["browser"]));
        Ok(())
    }
}
