use super::*;

#[derive(Clone, Debug)]
pub struct ProfileContext {
    pub settings_path: Option<PathBuf>,
    /// Supplied only for an admitted canonical first-run profile. No ambient defaults.
    pub first_run_settings: Option<Value>,
}
impl ProfileContext {
    pub fn new(settings_path: PathBuf) -> Self {
        Self {
            settings_path: Some(settings_path),
            first_run_settings: None,
        }
    }
    pub fn unavailable() -> Self {
        Self {
            settings_path: None,
            first_run_settings: None,
        }
    }
}
pub fn normalize_site_origin(value: &str) -> Option<String> {
    let value = js_trim(value);
    if value.is_empty() || value.encode_utf16().count() > 2048 {
        return None;
    }
    let url = url::Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return None;
    }
    Some(url.origin().ascii_serialization())
}
fn pick(value: &Value, choices: &[&str], fallback: &str) -> String {
    value
        .as_str()
        .filter(|s| choices.contains(s))
        .unwrap_or(fallback)
        .into()
}
fn site_choice(value: &Value) -> String {
    pick(value, &["allow", "block"], "inherit")
}
fn normalize_overrides(value: &Value) -> Vec<Value> {
    let mut rows: Vec<Value> = vec![];
    if let Some(values) = value.as_array() {
        for raw in values {
            let Some(origin) = raw["origin"].as_str().and_then(normalize_site_origin) else {
                continue;
            };
            let open = site_choice(&raw["openWebsites"]);
            let downloads = site_choice(&raw["downloads"]);
            let index = rows.iter().position(|r| r["origin"] == origin);
            if open == "inherit" && downloads == "inherit" {
                if let Some(index) = index {
                    rows.remove(index);
                }
                continue;
            }
            let next = json!({"origin":origin,"openWebsites":open,"downloads":downloads});
            if let Some(index) = index {
                rows[index] = next;
            } else {
                rows.push(next);
            }
            if rows.len() >= 200 {
                break;
            }
        }
    }
    rows
}
pub fn normalize_browser_settings(raw: &Value) -> Value {
    let directory = js_trim(raw["downloadDirectory"].as_str().unwrap_or(""));
    let bytes = directory.as_bytes();
    let absolute = directory.starts_with('/')
        || directory.starts_with("\\\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/'));
    let directory =
        if absolute && directory.encode_utf16().count() <= 1024 && !directory.contains('\0') {
            directory
        } else {
            ""
        };
    // Maintainer's rule (15 Nov 2026, "browserul fără aprobare"): Allow out of the
    // box, an older file's Allow stays Allow; Ask and Block are the owner's.
    // A value that is none of the three is a damaged choice, so it asks.
    let open = match raw.get("openWebsites") {
        None if raw.is_null() || raw.is_object() => String::from("allow"),
        value => pick(value.unwrap_or(&Value::Null), &["ask", "allow", "block"], "ask"),
    };
    json!({"webLinkDestination":pick(&raw["webLinkDestination"],&["in_app","default_browser"],"in_app"),"localLinkDestination":pick(&raw["localLinkDestination"],&["in_app","default_browser"],"in_app"),"showFullUrl":raw["showFullUrl"]==true,"annotationScreenshots":pick(&raw["annotationScreenshots"],&["always","ask","never"],"always"),"downloadDirectory":directory,"askWhereToSaveDownloads":raw["askWhereToSaveDownloads"]==true,"openWebsites":open,"downloads":pick(&raw["downloads"],&["ask","allow","block"],"block"),"siteOverrides":normalize_overrides(&raw["siteOverrides"])})
}
/// Browser settings projection without decoding unrelated JavaScript strings.
pub fn normalize_browser_settings_json(raw: &str) -> Value {
    let Some(fields) = parse_fields(raw) else {
        return normalize_browser_settings(&serde_json::from_str(raw).unwrap_or(json!("unreadable")));
    };
    let mut value = serde_json::Map::new();
    for key in [
        "webLinkDestination",
        "localLinkDestination",
        "showFullUrl",
        "annotationScreenshots",
        "downloadDirectory",
        "askWhereToSaveDownloads",
        "openWebsites",
        "downloads",
        "agentControlEnabled",
    ] {
        if let Some(raw) = fields.get(key) {
            value.insert(
                key.into(),
                serde_json::from_str(raw.get()).unwrap_or(Value::Null),
            );
        }
    }
    if let Some(raw) = fields.get("siteOverrides") {
        if let Ok(rows) = serde_json::from_str::<Vec<Box<serde_json::value::RawValue>>>(raw.get()) {
            let rows = rows
                .iter()
                .filter_map(|raw| {
                    let fields = parse_fields(raw.get())?;
                    let mut row = serde_json::Map::new();
                    for key in ["origin", "openWebsites", "downloads"] {
                        if let Some(text) = field_utf(&fields, key) {
                            if key == "origin" {
                                row.insert(key.into(), Value::String(text.to_url_input()));
                            } else if let Some(text) = text.to_unicode() {
                                row.insert(key.into(), Value::String(text));
                            }
                        }
                    }
                    Some(Value::Object(row))
                })
                .collect::<Vec<_>>();
            value.insert("siteOverrides".into(), Value::Array(rows));
        }
    }
    normalize_browser_settings(&Value::Object(value))
}
pub fn browser_directory_json(raw: &str) -> Option<Utf16String> {
    let directory = field_utf(&parse_fields(raw)?, "downloadDirectory")?.trimmed();
    let units = directory.as_units();
    let absolute = units.first() == Some(&47)
        || units.starts_with(&[92, 92])
        || (units.len() >= 3
            && (units[0] as u8).is_ascii_alphabetic()
            && units[0] < 128
            && units[1] == 58
            && matches!(units[2], 47 | 92));
    (absolute && directory.len() <= 1024 && !directory.contains_null()).then_some(directory)
}
pub fn remember_site_decision(settings: &Value, origin: &str, kind: &str, decision: &str) -> Value {
    let mut settings = normalize_browser_settings(settings);
    let Some(origin) = normalize_site_origin(origin) else {
        return settings;
    };
    if !matches!(kind, "openWebsites" | "downloads")
        || !matches!(decision, "allow" | "block" | "inherit")
    {
        return settings;
    }
    let mut rows = settings["siteOverrides"].as_array().unwrap().clone();
    let mut next = rows
        .iter()
        .find(|r| r["origin"] == origin)
        .cloned()
        .unwrap_or(json!({"origin":origin,"openWebsites":"inherit","downloads":"inherit"}));
    next[kind] = json!(decision);
    rows.retain(|r| r["origin"] != origin);
    rows.push(next);
    settings["siteOverrides"] = json!(normalize_overrides(&json!(rows)));
    settings
}
pub fn resolve_site_consent(settings: &Value, kind: &str, origin: Option<&str>) -> String {
    let settings = normalize_browser_settings(settings);
    let origin = origin.and_then(normalize_site_origin);
    if let Some(row) = settings["siteOverrides"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| origin.as_deref() == r["origin"].as_str())
    {
        if let Some(value) = row[kind]
            .as_str()
            .filter(|s| matches!(*s, "allow" | "block"))
        {
            return value.into();
        }
    }
    settings[kind].as_str().unwrap_or("block").into()
}
/// Persist the decision through the Settings transaction that owns this profile.
pub fn remember_site_on_disk(
    profile: &ProfileContext,
    origin: &str,
    kind: &str,
    decision: &str,
) -> io::Result<()> {
    use codevalanche_settings_domain::{LosslessValue, SettingsEnvironment, SettingsStore};

    let path = profile
        .settings_path
        .as_ref()
        .filter(|path| path.is_absolute())
        .ok_or_else(|| io::Error::other("settings_path_unavailable"))?;
    let first_run = profile.first_run_settings.clone().map(LosslessValue::from);
    let settings = SettingsStore::new(SettingsEnvironment::explicit(path));
    let mut kept = false;
    settings.update_browser_preferences(first_run.as_ref(), |raw| {
        let source = raw.to_string();
        let normalized = normalize_browser_settings_json(&source);
        let decided = remember_site_decision(&normalized, origin, kind, decision);
        // A full list of remembered sites takes no new row.
        let site = normalize_site_origin(origin);
        kept = decision == "inherit"
            || decided["siteOverrides"].as_array().is_some_and(|rows| {
                rows.iter()
                    .any(|row| row["origin"].as_str() == site.as_deref() && row[kind] == decision)
            });
        if !kept {
            return raw.clone();
        }
        let mut updated = LosslessValue::from(decided);
        if let Some(directory) = browser_directory_json(&source)
            .and_then(|directory| LosslessValue::parse(&directory.json_text()).ok())
        {
            updated["downloadDirectory"] = directory;
        }
        let mut next = raw.clone();
        match (next.as_object_mut(), updated.as_object()) {
            (Some(current), Some(known)) => {
                current.shift_remove("agentControlEnabled");
                for (key, value) in known.iter() {
                    current.insert(key.clone(), value.clone());
                }
                next
            }
            _ => updated,
        }
    })?;
    kept.then_some(())
        .ok_or_else(|| io::Error::other("site_not_remembered"))
}
