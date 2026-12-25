use super::*;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    time::{Duration, Instant},
};
const STRING_FIELDS: &[&str] = &[
    "providerId",
    "fiveHourStatus",
    "overageStatus",
    "rateLimitType",
    "rateLimitBucketId",
    "planTier",
    "credentialFingerprint",
    "rateLimitExecutableFingerprint",
    "connectionId",
    "updatedAt",
];
const NUMBER_FIELDS: &[&str] = &[
    "fiveHourResetsAt",
    "overageResetsAt",
    "limitStatusObservedAt",
    "rateLimitObservedAt",
    "lastTurnInputTokens",
    "lastTurnCacheReadInputTokens",
    "lastTurnCacheCreationInputTokens",
    "lastTurnOutputTokens",
];
fn string(value: &Value) -> Value {
    value
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| json!(value))
        .unwrap_or(Value::Null)
}
fn number(value: &Value) -> Value {
    if value.is_number() {
        value.clone()
    } else {
        Value::Null
    }
}
fn windows(value: &Value) -> Value {
    json!(value.as_array().map(|windows|windows.iter().filter(|window|window.is_object()).filter_map(|window|{
        let row=json!({"windowName":string(&window["windowName"]),"windowMinutes":number(&window["windowMinutes"]),"resetsAt":number(&window["resetsAt"]),"usedPercent":number(&window["usedPercent"]),"observedAt":number(&window["observedAt"])});
        ["windowName","windowMinutes","resetsAt","usedPercent"].iter().any(|key|!row[*key].is_null()).then_some(row)
    }).collect::<Vec<_>>()).unwrap_or_default())
}
fn provider(value: &str) -> &str {
    if value == "codevalanche-local" {
        "creator-local"
    } else {
        value
    }
}
fn normalize_entry(key: &str, value: &Value) -> Option<Value> {
    if !value.is_object() {
        return None;
    }
    let mut row = Map::new();
    for field in STRING_FIELDS {
        let parsed = if ["fiveHourStatus", "rateLimitType"].contains(field) {
            value[*field]
                .as_str()
                .map(|value| json!(value))
                .unwrap_or(Value::Null)
        } else {
            string(&value[*field])
        };
        row.insert((*field).into(), parsed);
    }
    for field in NUMBER_FIELDS {
        row.insert((*field).into(), number(&value[*field]));
    }
    let id = string(&value["providerId"]);
    row.insert(
        "providerId".into(),
        json!(provider(
            id.as_str()
                .unwrap_or_else(|| key.split('@').next().unwrap_or(key))
        )),
    );
    row.insert(
        "updatedAt".into(),
        value["updatedAt"]
            .as_str()
            .map(|value| json!(value))
            .unwrap_or_else(|| json!("1970-01-01T00:00:00.000Z")),
    );
    row.insert(
        "isUsingOverage".into(),
        value["isUsingOverage"]
            .as_bool()
            .map(Value::Bool)
            .unwrap_or(Value::Null),
    );
    row.insert(
        "rateLimitWindows".into(),
        windows(&value["rateLimitWindows"]),
    );
    Some(Value::Object(row))
}
pub fn normalize_snapshot(value: &Value) -> Value {
    let mut out = Map::new();
    if let Some(rows) = value.as_object() {
        for (key, row) in rows {
            let (raw, suffix) = key
                .split_once('@')
                .map(|(raw, suffix)| (raw, format!("@{suffix}")))
                .unwrap_or((key.as_str(), String::new()));
            let normalized_key = format!("{}{suffix}", provider(raw));
            if let Some(row) = normalize_entry(&normalized_key, row) {
                if normalized_key == *key || !out.contains_key(&normalized_key) {
                    out.insert(normalized_key, row);
                }
            }
        }
    }
    Value::Object(out)
}
pub fn read_snapshot(ctx: &Context) -> Value {
    storage::read_json(&store_path(ctx))
        .ok()
        .flatten()
        .map(|value| normalize_snapshot(&value))
        .unwrap_or_else(|| json!({}))
}

fn supplement_path(path: &Path) -> PathBuf {
    let mut file = path.as_os_str().to_owned();
    file.push(".supplements.json");
    PathBuf::from(file)
}

fn supplement_field(provider_id: &str) -> Option<&'static str> {
    match provider_id {
        "codex" => Some("rateLimitCredits"),
        "anthropic-cli" => Some("extraUsage"),
        _ => None,
    }
}

pub(super) fn read_supplements(ctx: &Context) -> Value {
    storage::read_json(&supplement_path(&store_path(ctx))).ok().flatten().unwrap_or(Value::Null)
}

pub(super) fn attach_supplement(key: &str, row: &mut Value, supplements: &Value) {
    let Some(field) = row["providerId"].as_str().and_then(supplement_field) else {
        return;
    };
    let saved = &supplements[key];
    if row["credentialFingerprint"].is_string()
        && saved["credentialFingerprint"] == row["credentialFingerprint"]
        && saved["reading"].is_object()
    {
        row[field] = saved["reading"].clone();
    }
}

// The optional probe readings live beside the shared usage file. Its older writers
// can keep updating their strict schema without understanding the new fields.
fn write_supplements(path: &Path, rows: &[String], provider: &str, patch: &Value, now_ms: i64) {
    let Some(field) = supplement_field(provider) else { return };
    let (Some(credential), Some(reading)) = (patch["credentialFingerprint"].as_str(), patch.get(field)) else { return };
    let path = supplement_path(path);
    let mut supplements = match storage::read_json(&path) {
        Ok(Some(Value::Object(value))) => value,
        Ok(None) => Map::new(),
        _ => return,
    };
    let mut changed = false;
    for key in rows {
        let previous = supplements.get(key);
        if previous.is_some_and(|value| value["credentialFingerprint"] == credential
            && value["observedAt"].as_i64().is_some_and(|at| at > now_ms)) {
            continue;
        }
        if reading.is_null() && previous.is_none() {
            continue;
        }
        supplements.insert(key.clone(), json!({"credentialFingerprint":credential,
            "executableFingerprint":patch["supplementExecutableFingerprint"],"reading":reading,"observedAt":now_ms}));
        changed = true;
    }
    if changed {
        let _ = storage::write_json_atomic(&path, &Value::Object(supplements));
    }
}
fn writable(value: &Value) -> bool {
    value.as_object().is_some_and(|rows| {
        rows.values().all(|row| {
            row.as_object().is_some_and(|row| {
                row.iter().all(|(key, value)| {
                    if STRING_FIELDS.contains(&key.as_str()) {
                        return value.is_null() || value.is_string();
                    }
                    if NUMBER_FIELDS.contains(&key.as_str()) {
                        return value.is_null() || value.is_number();
                    }
                    if key == "isUsingOverage" {
                        return value.is_null() || value.is_boolean();
                    }
                    key == "rateLimitWindows"
                        && value.as_array().is_some_and(|windows| {
                            windows.iter().all(|window| {
                                window.as_object().is_some_and(|window| {
                                    window.iter().all(|(key, value)| {
                                        if key == "windowName" {
                                            value.is_null() || value.is_string()
                                        } else {
                                            [
                                                "windowMinutes",
                                                "resetsAt",
                                                "usedPercent",
                                                "observedAt",
                                            ]
                                            .contains(&key.as_str())
                                                && (value.is_null() || value.is_number())
                                        }
                                    })
                                })
                            })
                        })
                })
            })
        })
    })
}
#[derive(Default)]
pub struct WriteOptions {
    pub connection_row_only: bool,
    pub clear_provider_connection_id: bool,
    pub merge_rate_limit_windows: bool,
    pub clear_limit_status: bool,
}
struct WriteLock {
    path: PathBuf,
    token: String,
}
impl Drop for WriteLock {
    fn drop(&mut self) {
        if storage::read_bytes(&self.path, 4096)
            .ok()
            .flatten()
            .is_some_and(|bytes| String::from_utf8_lossy(&bytes).trim() == self.token)
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}
fn lock(path: &Path) -> Option<WriteLock> {
    let path = PathBuf::from(format!("{}.lock", path.display()));
    let start = Instant::now();
    let generation = super::startup::process_fingerprint(std::process::id())
        .map(|value| format!(":{value}"))
        .unwrap_or_default();
    let token = format!(
        "{}:{}:{}{generation}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis(),
        uuid::Uuid::new_v4()
    );
    loop {
        match codevalanche_fs_atomic::atomic::create_new_handle(&path) {
            Ok(mut file) => {
                if file
                    .write_all(token.as_bytes())
                    .and_then(|_| file.sync_all())
                    .is_err()
                {
                    let _ = fs::remove_file(&path);
                    return None;
                }
                return Some(WriteLock { path, token });
            }
            Err(error)
                if error.kind() == std::io::ErrorKind::AlreadyExists
                    || cfg!(windows) && error.kind() == std::io::ErrorKind::PermissionDenied => {}
            Err(_) => return None,
        }
        if start.elapsed() >= Duration::from_millis(100) {
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}
pub fn write_provider_usage(
    ctx: &Context,
    provider_id: &str,
    patch: &Value,
    options: WriteOptions,
) -> bool {
    write_guarded(ctx, provider_id, patch, options, &|| true)
}
pub(crate) fn write_guarded(
    ctx: &Context,
    provider_id: &str,
    patch: &Value,
    options: WriteOptions,
    current: &dyn Fn() -> bool,
) -> bool {
    let path = store_path(ctx);
    let Some(parent) = path.parent() else {
        return false;
    };
    if fs::create_dir_all(parent).is_err() {
        return false;
    }
    let Some(_guard) = lock(&path) else {
        return false;
    };
    if !current() {
        return false;
    }
    let raw = match storage::read_json(&path) {
        Ok(Some(value)) if writable(&value) => value,
        Ok(None) => json!({}),
        _ => return false,
    };
    let mut snapshot = normalize_snapshot(&raw);
    let connection = patch["connectionId"]
        .as_str()
        .filter(|value| !value.is_empty());
    let mut keys = vec![];
    if !options.connection_row_only || connection.is_none() {
        keys.push(provider_id.to_owned());
    }
    if let Some(connection) = connection {
        keys.push(format!("{provider_id}@{connection}"));
    }
    for key in &keys {
        let previous = &snapshot[key];
        let mismatch = matches!((previous["credentialFingerprint"].as_str().filter(|value|!value.trim().is_empty()),patch["credentialFingerprint"].as_str().filter(|value|!value.trim().is_empty())),(Some(left),Some(right))if left.trim()!=right.trim());
        let previous = if mismatch {
            Value::Null
        } else {
            previous.clone()
        };
        let mut row = normalize_entry(key, &previous)
            .unwrap_or_else(|| normalize_entry(key, &json!({})).unwrap());
        let stale_windows = matches!((patch["rateLimitObservedAt"].as_f64(),previous["rateLimitObservedAt"].as_f64()),(Some(left),Some(right))if left<right);
        let incoming_status = patch["limitStatusObservedAt"].as_f64().or_else(|| {
            patch["fiveHourStatus"].is_string().then(|| {
                patch["rateLimitObservedAt"]
                    .as_f64()
                    .unwrap_or(ctx.now_ms as f64)
            })
        });
        let stale_status = matches!((incoming_status,previous["limitStatusObservedAt"].as_f64()),(Some(left),Some(right))if left<right);
        for field in STRING_FIELDS.iter().chain(NUMBER_FIELDS.iter()) {
            if matches!(*field, "providerId" | "updatedAt" | "connectionId") {
                continue;
            }
            if stale_windows
                && [
                    "rateLimitObservedAt",
                    "rateLimitExecutableFingerprint",
                    "rateLimitBucketId",
                ]
                .contains(field)
            {
                continue;
            }
            if stale_status
                && [
                    "fiveHourStatus",
                    "fiveHourResetsAt",
                    "rateLimitType",
                    "overageStatus",
                    "overageResetsAt",
                ]
                .contains(field)
            {
                continue;
            }
            if let Some(value) = patch.get(*field) {
                if !value.is_null() || ["overageStatus", "overageResetsAt"].contains(field) {
                    row[*field] = value.clone();
                }
            }
        }
        if !stale_status {
            if let Some(value) = patch.get("isUsingOverage") {
                row["isUsingOverage"] = value.clone();
            }
        }
        if !stale_windows && patch["rateLimitWindows"].is_array() {
            let incoming = windows(&patch["rateLimitWindows"]);
            row["rateLimitWindows"] = if options.merge_rate_limit_windows {
                let mut merged = incoming.as_array().unwrap().clone();
                for old in previous["rateLimitWindows"]
                    .as_array()
                    .into_iter()
                    .flatten()
                {
                    if !merged
                        .iter()
                        .any(|window| window["windowName"] == old["windowName"])
                    {
                        merged.push(old.clone());
                    }
                }
                json!(merged)
            } else {
                incoming
            };
        }
        if !stale_status {
            row["limitStatusObservedAt"] = incoming_status
                .map(|value| json!(value))
                .unwrap_or_else(|| previous["limitStatusObservedAt"].clone());
        }
        if options.clear_limit_status
            && !stale_windows
            && patch["rateLimitObservedAt"]
                .as_f64()
                .unwrap_or(ctx.now_ms as f64)
                >= previous["limitStatusObservedAt"].as_f64().unwrap_or(0.0)
        {
            for field in [
                "fiveHourStatus",
                "fiveHourResetsAt",
                "rateLimitType",
                "limitStatusObservedAt",
            ] {
                row[field] = Value::Null;
            }
        }
        row["providerId"] = json!(provider_id);
        if options.clear_provider_connection_id && key == provider_id {
            row["connectionId"] = Value::Null;
        } else if !patch["connectionId"].is_null() {
            row["connectionId"] = patch["connectionId"].clone();
        }
        row["updatedAt"] = json!(chrono::DateTime::from_timestamp_millis(ctx.now_ms)
            .unwrap_or_default()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        for field in [
            "isUsingOverage",
            "overageStatus",
            "overageResetsAt",
            "limitStatusObservedAt",
            "rateLimitBucketId",
        ] {
            if row[field].is_null() {
                row.as_object_mut().unwrap().remove(field);
            }
        }
        snapshot[key] = row;
    }
    if !current() || storage::write_json_atomic(&path, &snapshot).is_err() {
        return false;
    }
    if current() {
        write_supplements(&path, &keys, provider_id, patch, ctx.now_ms);
    }
    if patch["rateLimitWindows"].is_array() {
        if let Some(told) = ctx.on_plan_reading {
            told();
        }
    }
    true
}
