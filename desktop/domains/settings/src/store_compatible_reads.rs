use super::{new_profile_git, io, normalize_block, parse_document, read_strict_document, SettingsReadError, SettingsStore, Value, SETTINGS_SCHEMA_VERSION};

impl SettingsStore {
    pub(super) fn read_compatible_document(&self) -> Option<Value> {
        self.read_compatible_document_result().ok()
    }

    /// Quick Ask honors its saved block even when an unrelated preference is invalid.
    pub fn quick_ask_preferences_compat(&self) -> Option<serde_json::Value> {
        self.read_compatible_document()?.get("quickAsk").map(Value::to_serde_lossy)
    }

    fn read_compatible_document_result(&self) -> Result<Value, SettingsReadError> {
        let raw = self.read_compatible_raw_document()?;
        let document = parse_document(&raw).map_err(|_| SettingsReadError::Corrupt)?;
        if document
            .get("schemaVersion")
            .is_some_and(|version| version.as_str() != Some(SETTINGS_SCHEMA_VERSION))
        {
            return Err(SettingsReadError::Corrupt);
        }
        Ok(document)
    }

    /// Browser policy validates its own persisted schema and consumes raw UTF-16 escapes.
    pub fn browser_policy_document(&self) -> Result<String, SettingsReadError> {
        self.read_compatible_raw_document()
    }

    fn read_compatible_raw_document(&self) -> Result<String, SettingsReadError> {
        let path = self.environment.settings_path().ok_or(SettingsReadError::Unavailable)?;
        let bytes = read_strict_document(&path).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                SettingsReadError::Missing
            } else {
                SettingsReadError::Unavailable
            }
        })?;
        String::from_utf8(bytes).map_err(|_| SettingsReadError::Corrupt)
    }

    /// Git also accepts older partial Settings documents that predate a schema version.
    pub fn git_preferences_compat(&self) -> Result<serde_json::Value, SettingsReadError> {
        match self.read_compatible_document_result() {
            Ok(document) if document.is_object() => {
                Ok(normalize_block("git", &document["git"]).to_serde_lossy())
            }
            Ok(_) => Err(SettingsReadError::Corrupt),
            Err(SettingsReadError::Missing) if self.environment.names_profile_settings_file() => {
                Ok(new_profile_git().to_serde_lossy())
            }
            Err(error) => Err(error),
        }
    }

    pub fn last_add_project_directory(&self) -> Option<String> {
        let document = self.read_compatible_document()?;
        document["projects"]["lastAddProjectDirectory"]
            .as_str()
            .map(str::trim)
            .filter(|directory| !directory.is_empty())
            .map(str::to_owned)
    }

    pub fn diff_ignores_whitespace_by_default(&self) -> bool {
        self.read_compatible_document()
            .is_some_and(|document| document["diff"]["ignoreWhitespaceByDefault"] == true)
    }
}
