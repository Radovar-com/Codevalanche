use super::{
    SettingsProjection, SettingsStore, Value, acquire, default_settings, io, json, now_ms,
    check_document_size, export_settings, persist_document, sync_directory,
};
use std::path::{Path, PathBuf};

impl SettingsStore {
    pub fn post(
        &self,
        body: &serde_json::Value,
        evidence: &dyn SettingsProjection,
    ) -> io::Result<serde_json::Value> {
        self.post_lossless(&body.clone().into(), evidence)
            .map(|v| v.to_serde_lossy())
    }
    pub fn post_raw(
        &self,
        body_json: &str,
        evidence: &dyn SettingsProjection,
    ) -> io::Result<String> {
        let body = Value::parse(body_json).unwrap_or(Value::Null);
        self.post_lossless(&body, evidence).map(|v| v.to_string())
    }
    fn post_lossless(&self, body: &Value, evidence: &dyn SettingsProjection) -> io::Result<Value> {
        if body["action"] != "restore_damaged_file" {
            return Ok(json!({"ok":false,"error":"invalid_codevalanche_desktop_settings_action"}));
        }
        let Some(path) = self.writable_path() else {
            let mut r = self.read_result(evidence, false)?;
            r["ok"] = json!(false);
            r["statusCode"] = json!(400);
            r["error"] = json!("codevalanche_desktop_settings_path_unavailable");
            r["backupFileName"] = Value::Null;
            return Ok(r);
        };
        let _lock = acquire(&path)?;
        let before = self.load();
        if before.state != "invalid_file" {
            let mut r = self.read_result(evidence, false)?;
            r["ok"] = json!(false);
            r["statusCode"] = json!(409);
            r["error"] = json!("settings_not_damaged");
            r["backupFileName"] = Value::Null;
            return Ok(r);
        }
        let defaults = default_settings();
        let backup = replace_damaged_file(&path, &defaults)?;
        self.remember_website_choice(&defaults["browser"]);
        evidence.model_authority_changed_lossless(&before.settings, &defaults);
        evidence.runtime_provider_settings_changed_lossless(
            &before.settings["providers"],
            &defaults["providers"],
        );
        let mut r = self.read_result(evidence, false)?;
        let name = backup.file_name().ok_or_else(|| io::Error::other("settings_name_unavailable"))?;
        r["backupFileName"] = json!(name.to_string_lossy());
        Ok(r)
    }
}

/// Both callers hold the Settings lock and have confirmed the damage.
/// Preserve the original before committing the final document in one write.
pub(super) fn replace_damaged_file(path: &Path, next: &Value) -> io::Result<PathBuf> {
    let payload = export_settings(next);
    check_document_size(payload.len() as u64 + 1)?;
    let backup = PathBuf::from(format!(
        "{}.corrupt-{}-{}",
        path.display(),
        now_ms(),
        uuid::Uuid::new_v4()
    ));
    let parent = path.parent().ok_or_else(|| io::Error::other("settings_parent_unavailable"))?;
    codevalanche_fs_atomic::atomic::link_new(path, &backup)?;
    sync_directory(parent)?;
    persist_document(path, &payload, false)?;
    Ok(backup)
}
