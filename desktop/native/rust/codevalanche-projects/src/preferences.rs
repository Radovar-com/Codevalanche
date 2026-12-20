//! Narrow project preferences in the existing desktop settings document and Studio metadata.
use crate::{
    fs,
    registry::{error, metadata_file, metadata_root, text},
    ProjectsContext, ProjectsResult,
};
use codevalanche_settings_domain::{SettingsEnvironment, SettingsStore};
use serde_json::{json, Value};
#[path = "preferences_service.rs"]
mod service;
pub use service::{ExistingProjectsSettings, ProjectsSettingsService};
pub(crate) fn application_settings(ctx: &ProjectsContext) -> std::io::Result<SettingsStore> {
    const SELECTED_PATH: &str = "CODEVALANCHE_DESKTOP_SETTINGS_PATH";
    let profile = std::path::absolute(&ctx.profile_dir)?;
    let mut environment = SettingsEnvironment::user_data(profile);
    if let Ok(path) = std::env::var(SELECTED_PATH) {
        environment.values.insert(SELECTED_PATH.into(), path);
    }
    Ok(SettingsStore::new(environment))
}
pub fn projects(ctx: &ProjectsContext) -> Value {
    let directory = application_settings(ctx)
        .ok()
        .and_then(|store| store.last_add_project_directory())
        .unwrap_or_default();
    json!({"lastAddProjectDirectory":directory})
}
pub fn remember(ctx: &ProjectsContext, root: &std::path::Path) -> ProjectsResult<()> {
    ExistingProjectsSettings.remember_add_project_directory(ctx, root)
}
pub fn handle(ctx: &ProjectsContext, method: &str, body: &Value) -> ProjectsResult<Value> {
    match method {
        "GET" => Ok(projects(ctx)),
        "PUT" | "PATCH" => {
            let value = body["lastAddProjectDirectory"]
                .as_str()
                .unwrap_or("")
                .trim();
            if !value.is_empty() && !std::path::Path::new(value).is_absolute() {
                return Err(error(
                    400,
                    "invalid_projects_preferences",
                    "Invalid project preferences",
                ));
            }
            let directory = service::merge_directory(ctx, value)?;
            Ok(json!({"lastAddProjectDirectory":directory}))
        }
        _ => Err(error(405, "method_not_allowed", "Method not allowed")),
    }
}
pub fn read_model(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    let root = metadata_root(ctx, m)?;
    let p = metadata_file(&root, "studio-preferences.json", false)?;
    if !p.exists() {
        return Ok(Value::Null);
    }
    let doc = match fs::read_json(&p) {
        Ok(v) => v,
        Err(e) if e.code == "invalid_json" => return Ok(Value::Null),
        Err(e) => return Err(e),
    };
    if !fs::readable_schema(&doc, 1)
        || !doc["updatedAt"]
            .as_str()
            .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
    {
        return Ok(Value::Null);
    }
    if text(&doc, "workspaceId") != text(m, "id") {
        return Err(error(
            500,
            "studio_preferences_identity_mismatch",
            "Codevalanche Studio preferences belong to a different workspace.",
        ));
    }
    if doc["modelPreference"].is_null() {
        return Ok(Value::Null);
    }
    match normalize_model(&doc["modelPreference"]) {
        Ok(v) => Ok(v),
        Err(_) => Ok(Value::Null),
    }
}
pub(crate) fn normalize_model(p: &Value) -> ProjectsResult<Value> {
    let id = text(p, "modelId").trim();
    let reason = &p["reasoningEffort"];
    if id.is_empty()
        || id.chars().count() > 200
        || !p.get("reasoningEffort").is_some_and(|v| {
            v.is_null()
                || v.as_str()
                    .is_some_and(|s| !s.is_empty() && s.chars().count() <= 64)
        })
    {
        return Err(error(
            400,
            "invalid_workspace_update",
            "Invalid workspace update request",
        ));
    }
    Ok(json!({"modelId":id,"reasoningEffort":reason}))
}
pub fn write_model(ctx: &ProjectsContext, m: &Value, p: &Value) -> ProjectsResult<Value> {
    let pref = normalize_model(p)?;
    let root = metadata_root(ctx, m)?;
    fs::write_json(
        &metadata_file(&root, "studio-preferences.json", true)?,
        &json!({"schemaVersion":1,"workspaceId":m["id"],"modelPreference":pref,"updatedAt":ctx.timestamp()?}),
    )?;
    Ok(pref)
}
