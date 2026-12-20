use super::{default_settings, id, normalize_overrides, recover_workspace_overrides, ProjectsContext, ProjectsError, ProjectsResult};
use codevalanche_settings_domain::{SettingsEnvironment, SettingsStore};
use serde_json::{json, Map, Value};
use std::{collections::BTreeMap, path::Path};

const SETTINGS_PATH: &str = "CODEVALANCHE_DESKTOP_SETTINGS_PATH";

fn settings_unavailable() -> ProjectsError {
    ProjectsError::new(409, "settings_unavailable", "settings_unavailable")
}

fn settings_object(value: Value) -> ProjectsResult<Map<String, Value>> {
    match value {
        Value::Object(object) => Ok(object),
        _ => Err(settings_unavailable()),
    }
}

pub fn settings(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    settings_from_path(ctx, m, None)
}

/// Read the Settings document selected by the native host, then apply workspace overrides.
pub fn settings_from_launch(
    ctx: &ProjectsContext,
    m: &Value,
    values: &BTreeMap<String, String>,
) -> ProjectsResult<Value> {
    settings_from_path(ctx, m, settings_path_from_launch(values))
}

pub fn settings_path_from_launch(values: &BTreeMap<String, String>) -> Option<&str> {
    values.get(SETTINGS_PATH).map(|path| path.trim()).filter(|path| !path.is_empty())
}

pub(super) fn settings_from_path(ctx: &ProjectsContext, m: &Value, explicit: Option<&str>) -> ProjectsResult<Value> {
    let mut environment = SettingsEnvironment::user_data(std::path::absolute(&ctx.profile_dir)?);
    if let Some(path) = explicit {
        environment.values.insert(SETTINGS_PATH.into(), path.into());
    }
    settings_from_store(ctx, m, &SettingsStore::new(environment))
}

pub(super) fn settings_from_store(ctx: &ProjectsContext, m: &Value, store: &SettingsStore) -> ProjectsResult<Value> {
    let explicit = settings_path_from_launch(&store.environment.values);
    if explicit.is_some_and(|path| !Path::new(path).is_absolute()) {
        return Err(settings_unavailable());
    }
    let raw = match store.git_preferences_compat() {
        Ok(preferences) => preferences,
        Err(_) if explicit.is_none() => Value::Null,
        Err(_) => return Err(settings_unavailable()),
    };
    let mut app = settings_object(default_settings())?;
    app.extend(settings_object(normalize_overrides(&raw))?);
    let document = crate::fs::read_json(&ctx.metadata_root(m)?.join(".creator/git-settings.json"))
        .unwrap_or(Value::Null);
    let overrides = if document["schemaVersion"] == 1
        && document["workspaceId"] == id(m)
        && document["updatedAt"]
            .as_str()
            .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
    {
        settings_object(recover_workspace_overrides(&document["overrides"]))?
    } else {
        Map::new()
    };
    Ok(with_overrides(app, overrides))
}

fn with_overrides(app: Map<String, Value>, overrides: Map<String, Value>) -> Value {
    let mut effective = app.clone();
    let mut sources = Map::new();
    for k in app.keys() {
        if let Some(v) = overrides.get(k) {
            effective.insert(k.clone(), v.clone());
            sources.insert(k.clone(), json!("workspace"));
        } else {
            sources.insert(k.clone(), json!("app"));
        }
    }
    json!({"effective":effective,"app":app,"overrides":overrides,"sources":sources})
}

pub(super) fn write_settings(
    ctx: &ProjectsContext,
    m: &Value,
    patch: &Value,
    read_settings: impl FnOnce() -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    let patch = patch.as_object().ok_or_else(|| {
        ProjectsError::new(
            400,
            "patch_required",
            "A Git settings patch must be an object.",
        )
    })?;
    let defaults = default_settings();
    if let Some(k) = patch.keys().find(|k| defaults.get(*k).is_none()) {
        return Err(ProjectsError::new(
            400,
            "git_settings_invalid",
            format!("Unknown Git setting: {k}."),
        ));
    }
    let lease = crate::files::lease::DirectoryLease::acquire(
        ctx,
        &ctx.metadata_root(m)?,
        ".creator/git-settings.json.lock",
        "git_settings_lock_timeout",
    )?;
    let mut selected = settings_object(read_settings()?)?;
    let app = settings_object(selected.remove("app").unwrap_or_default())?;
    let mut merged = settings_object(selected.remove("overrides").unwrap_or_default())?;
    for (k, v) in patch {
        if v.is_null() {
            merged.remove(k);
        } else {
            merged.insert(k.clone(), v.clone());
        }
    }
    let overrides = settings_object(normalize_overrides(&Value::Object(merged)))?;
    crate::fs::write_json(
        &ctx.metadata_root(m)?.join(".creator/git-settings.json"),
        &json!({"schemaVersion":1,"workspaceId":id(m),"overrides":overrides,"updatedAt":ctx.timestamp()?}),
    )?;
    lease.finish()?;
    Ok(json!({"ok":true,"settings":with_overrides(app, overrides)}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_malformed_projection_before_writing_workspace_settings() -> ProjectsResult<()> {
        let temp = tempfile::tempdir()?;
        let ctx = ProjectsContext {
            storage_root: temp.path().join("storage"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "synthetic".into(),
            owner_id: "synthetic-owner".into(),
            now: "2026-12-03T00:00:00.000Z".into(),
            authorization: None,
        };
        let root = ctx.workspace_dir("workspace")?;
        std::fs::create_dir_all(root.join(".creator"))?;
        let workspace = json!({"id":"workspace","rootDir":root});
        let document = ctx.metadata_root(&workspace)?.join(".creator/git-settings.json");
        let original = br#"{"schemaVersion":1,"workspaceId":"workspace","overrides":{"branchPrefix":"team/"},"updatedAt":"2026-12-02T00:00:00Z"}"#;
        std::fs::write(&document, original)?;

        for selected in [
            json!({"app":default_settings(),"overrides":[]}),
            json!({"app":[],"overrides":{}}),
        ] {
            let result = write_settings(&ctx, &workspace, &json!({"branchPrefix":null}), || {
                Ok(selected)
            });
            let error = result.unwrap_err();
            assert_eq!(error.status, 409);
            assert_eq!(error.code, "settings_unavailable");
            assert_eq!(error.message, "settings_unavailable");
            assert_eq!(std::fs::read(&document)?, original.as_slice());
        }
        Ok(())
    }
}
