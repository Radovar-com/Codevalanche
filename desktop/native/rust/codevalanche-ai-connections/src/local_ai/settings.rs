//! Lossless writes to the existing engine-adjacent runtime-settings document.
use super::LocalError;
use crate::{storage, Context};
use serde_json::{json, Map, Value};
pub const FORMAT: &str = "codevalanche-local-ai-runtime-settings/v1";
const FILE: &str = "codevalanche-local-ai-runtime-settings.json";
pub fn defaults() -> Value {
    json!({"idleUnloadSeconds":3600,"defaultContextTokens":8192,"defaultContextAutomatic":true,"loadGuardrails":"relaxed","customMaxModelBytes":null})
}
fn invalid(message: &str) -> LocalError {
    LocalError::new(400, "local_ai_runtime_settings_invalid", message)
}
fn unreadable() -> LocalError {
    LocalError::new(409,"local_ai_runtime_settings_unreadable","Local model runtime settings are in a form this version cannot read, so nothing was changed.")
}
fn object(value: &Value) -> Result<&Map<String, Value>, LocalError> {
    value.as_object().ok_or_else(unreadable)
}
fn integer(value: &Value, min: u64, max: u64) -> bool {
    value.as_u64().is_some_and(|n| n >= min && n <= max)
}
fn binding_key(binding: &Value) -> Result<String, LocalError> {
    let id = binding["modelId"]
        .as_str()
        .filter(|s| !crate::trim_ecma(s).is_empty() && s.len() <= 512)
        .ok_or_else(|| {
            invalid("Invalid model settings binding; an exact model ID and SHA-256 are required.")
        })?;
    let sha = binding["artifactSha256"]
        .as_str()
        .filter(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or_else(|| {
            invalid("Invalid model settings binding; an exact model ID and SHA-256 are required.")
        })?;
    Ok(format!("{id}@sha256:{sha}"))
}
fn validate_model_patch(value: &Value) -> Result<(), LocalError> {
    let fields = value
        .as_object()
        .ok_or_else(|| invalid("Invalid model settings."))?;
    for (key, value) in fields {
        let valid = match key.as_str() {
            "contextTokens" => value.is_null() || integer(value, 1024, 1_048_576),
            "parallelRequests" => value.is_null() || integer(value, 1, 9_007_199_254_740_991),
            "keepInMemory" => value.is_null() || value.is_boolean(),
            "kvCachePreference" => value.is_null() || value == "disable_quantization",
            "sampling" => {
                value.is_null()
                    || value.as_object().is_some_and(|map| {
                        !map.is_empty()
                            && map.iter().all(|(k, v)| {
                                v.as_f64().is_some_and(|n| {
                                    n.is_finite()
                                        && match k.as_str() {
                                            "temperature" => n >= 0.,
                                            "topK" => integer(v, 0, 9_007_199_254_740_991),
                                            "topP" | "minP" => (0.0..=1.0).contains(&n),
                                            "repeatPenalty" => n > 0.,
                                            _ => false,
                                        }
                                })
                            })
                    })
            }
            _ => false,
        };
        if !valid {
            return Err(invalid(&format!("Invalid model setting: {key}.")));
        }
    }
    Ok(())
}
fn validate_global(patch: &Map<String, Value>) -> Result<(), LocalError> {
    for (key, value) in patch {
        let valid = match key.as_str() {
            "loadGuardrails" => value
                .as_str()
                .is_some_and(|v| ["off", "relaxed", "balanced", "strict", "custom"].contains(&v)),
            "customMaxModelBytes" => value.is_null() || integer(value, 1, 9_007_199_254_740_991),
            "idleUnloadSeconds" => {
                integer(value, 0, 604800) && (value == 0 || value.as_u64().unwrap_or(0) >= 60)
            }
            "defaultContextAutomatic" => value.is_boolean(),
            "defaultContextTokens" => integer(value, 2048, 1_048_576),
            "speedProfile" => value
                .as_str()
                .is_some_and(|v| ["turbo", "balanced", "deep"].contains(&v)),
            "unavailableReason" | "unavailableField" => false,
            _ => true,
        };
        if !valid {
            return Err(invalid(match key.as_str() {
                "idleUnloadSeconds" => "Idle unload must be 0 (never) or at least 60 seconds.",
                "loadGuardrails" => "Invalid loading policy; choose a supported guardrail mode.",
                "speedProfile" => "Invalid speed profile; choose turbo, balanced or deep.",
                "customMaxModelBytes" => {
                    "Invalid custom memory limit; enter a positive byte count."
                }
                "unavailableReason" | "unavailableField" => {
                    "Invalid settings patch: availability provenance is read-only."
                }
                _ => "Manual context requires a number between 1024 and 1048576 tokens.",
            }));
        }
    }
    if patch.get("defaultContextAutomatic") == Some(&Value::Bool(false))
        && !patch
            .get("defaultContextTokens")
            .is_some_and(|v| integer(v, 2048, 1_048_576))
    {
        return Err(invalid(
            "Manual context requires a number between 1024 and 1048576 tokens.",
        ));
    }
    Ok(())
}
fn document(ctx: &Context) -> Result<Option<Value>, LocalError> {
    let value = storage::read_json(&ctx.user_data.join(FILE)).map_err(|_| unreadable())?;
    if let Some(ref v) = value {
        if v["format"] != FORMAT || !v.is_object() {
            return Err(unreadable());
        }
        for key in ["settings", "modelSettings", "modelThinkingModes"] {
            if v.get(key).is_some_and(|v| !v.is_object()) {
                return Err(unreadable());
            }
        }
    }
    Ok(value)
}
pub fn read(ctx: &Context) -> Result<Value, LocalError> {
    Ok(snapshot(ctx, &[])["runtimeSettings"].clone())
}
fn model_auto() -> Value {
    json!({"contextTokens":null,"keepInMemory":null,"parallelRequests":null,"sampling":null,"kvCachePreference":null})
}
fn normalize_global(doc: &Value) -> Value {
    let raw = &doc["settings"];
    let mut result = defaults();
    for (key, min, max) in [
        ("idleUnloadSeconds", 0, 604800),
        ("defaultContextTokens", 2048, 1048576),
        ("customMaxModelBytes", 1, 9_007_199_254_740_991),
    ] {
        if integer(&raw[key], min, max) {
            result[key] = raw[key].clone()
        }
    }
    if raw["loadGuardrails"]
        .as_str()
        .is_some_and(|s| ["off", "relaxed", "balanced", "strict", "custom"].contains(&s))
    {
        result["loadGuardrails"] = raw["loadGuardrails"].clone()
    }
    if raw["speedProfile"]
        .as_str()
        .is_some_and(|s| ["turbo", "balanced", "deep"].contains(&s))
    {
        result["speedProfile"] = raw["speedProfile"].clone()
    }
    result["defaultContextAutomatic"] =
        json!(!explicit_fields(doc).contains(&json!("defaultContextTokens")));
    let issue = if raw.get("loadGuardrails").is_some()
        && !raw["loadGuardrails"]
            .as_str()
            .is_some_and(|s| ["off", "relaxed", "balanced", "strict", "custom"].contains(&s))
    {
        Some(("loadGuardrails", "loading policy"))
    } else if raw.get("idleUnloadSeconds").is_some()
        && (!integer(&raw["idleUnloadSeconds"], 0, 604800)
            || (raw["idleUnloadSeconds"]
                .as_u64()
                .is_some_and(|n| n > 0 && n < 60)))
    {
        Some(("idleUnloadSeconds", "idle unload interval"))
    } else if raw.get("customMaxModelBytes").is_some_and(|v| !v.is_null())
        && !integer(&raw["customMaxModelBytes"], 1, 9_007_199_254_740_991)
    {
        Some(("customMaxModelBytes", "custom memory limit"))
    } else {
        None
    };
    if let Some((field, label)) = issue {
        result["unavailableField"] = json!(field);
        result["unavailableReason"]=json!(format!("The saved {label} value is not supported by this version. It was preserved; choose a supported value to replace it explicitly."))
    }
    result
}
fn snapshot_document(ctx: &Context) -> Result<Option<Value>, String> {
    let bytes = storage::read_bytes(&ctx.user_data.join(FILE), 32 * 1024 * 1024).map_err(|_| {
        "Runtime settings could not be interpreted by this version. Stored values were preserved."
    })?;
    let Some(bytes) = bytes else { return Ok(None) };
    let doc: Value = crate::json_compat::from_slice(&bytes).map_err(|_| {
        "Runtime settings could not be interpreted by this version. Stored values were preserved."
    })?;
    if doc["format"] != FORMAT {
        return Err("Model settings format is not supported; stored values were preserved.".into());
    }
    for key in ["settings", "modelSettings", "modelThinkingModes"] {
        if doc.get(key).is_some_and(|v| !v.is_object()) {
            return Err(
                "Runtime settings contain an unsupported settings container; nothing was changed."
                    .into(),
            );
        }
    }
    Ok(Some(doc))
}
/// A single read supplies the global policy and all exact-artifact model rows.
pub fn snapshot(ctx: &Context, bindings: &[Value]) -> Value {
    let (doc, reason) = match snapshot_document(ctx) {
        Ok(d) => (d, None),
        Err(e) => (None, Some(e)),
    };
    let global = if reason.is_some() {
        let mut v = defaults();
        v["unavailableField"] = json!("loadGuardrails");
        v["unavailableReason"]=json!("Runtime settings could not be interpreted by this version. Stored values were preserved.");
        v
    } else {
        doc.as_ref().map(normalize_global).unwrap_or_else(defaults)
    };
    let models=bindings.iter().map(|binding|{let mut row=json!({"settings":model_auto(),"reason":reason,"responseTokenCap":null});if reason.is_some(){return row}let Some(doc)=&doc else{return row};let key=match binding_key(binding){Ok(k)=>k,Err(e)=>{row["reason"]=json!(e.message);return row}};if let Some(record)=doc["modelSettings"].get(&key){let valid=(||{if !record.is_object(){return Err("Saved model settings record is unsupported; stored values were preserved.".into())}if binding_key(&record["binding"]).map_err(|e|e.message)?!=key{return Err("Model settings binding does not match this artifact.".into())}validate_model_patch(&record["settings"]).map_err(|e|e.message)?;Ok::<(),String>(())})();match valid{Ok(())=>{for(k,v)in record["settings"].as_object().unwrap(){row["settings"][k]=v.clone()}},Err(e)=>row["reason"]=json!(e)}}let cap=&doc["responseTokenCaps"][&key];if integer(cap,256,1048576){row["responseTokenCap"]=cap.clone()}if let Some(thinking)=doc["modelThinkingModes"].get(&key){if thinking.is_boolean(){row["thinking"]=thinking.clone()}else if !thinking.is_null(){row["reason"]=json!("Saved thinking mode is invalid; stored values were preserved.")}}row}).collect::<Vec<_>>();
    json!({"runtimeSettings":global,"models":models})
}
fn explicit_fields(doc: &Value) -> Vec<Value> {
    doc["explicitFields"]
        .as_array()
        .map(|a| a.iter().filter(|v| v.is_string()).cloned().collect())
        .unwrap_or_else(|| {
            if integer(&doc["settings"]["defaultContextTokens"], 2048, 1_048_576) {
                vec![json!("defaultContextTokens")]
            } else {
                vec![]
            }
        })
}
/// `installed_bindings` is read from the native registry immediately before publication.
pub fn write(
    ctx: &Context,
    patch: &Value,
    installed_bindings: &[Value],
) -> Result<Value, LocalError> {
    write_with_runtime(ctx, patch, installed_bindings, None)
}
pub fn write_with_runtime(
    ctx: &Context,
    patch: &Value,
    installed_bindings: &[Value],
    runtime: Option<&Value>,
) -> Result<Value, LocalError> {
    let patch = patch
        .as_object()
        .ok_or_else(|| invalid("Invalid settings patch."))?;
    validate_global(patch)?;
    let path = ctx.user_data.join(FILE);
    let bytes = storage::read_bytes(&path, 32 * 1024 * 1024).map_err(|_| unreadable())?;
    let torn = bytes
        .as_ref()
        .is_some_and(|b| crate::json_compat::from_slice(b).is_err());
    let mut doc = if torn {
        json!({"format":FORMAT,"settings":{}})
    } else {
        document(ctx)?.unwrap_or_else(|| json!({"format":FORMAT,"settings":{}}))
    };
    let mut explicit = explicit_fields(&doc);
    if let Some(model) = patch.get("modelRuntime") {
        let key = binding_key(&model["binding"])?;
        if !installed_bindings
            .iter()
            .any(|binding| binding == &model["binding"])
        {
            return Err(invalid("The model settings binding is no longer installed. Refresh before saving; nothing was changed."));
        }
        validate_model_patch(&model["settings"])?;
        if let Some(cap) = model.get("responseTokenCap") {
            if !cap.is_null() && !integer(cap, 256, 1_048_576) {
                return Err(invalid("Invalid answer length limit; enter a whole number between 256 and 1048576 tokens, or choose Automatic."));
            }
        }
        // An explicit thinking preference requires a live, exact-artifact capability proof.
        if let Some(thinking) = model.get("thinking") {
            if !thinking.is_null() {
                if !thinking.is_boolean() {
                    return Err(invalid("Thinking must be Automatic, On or Off."));
                }
                let verified = runtime.is_some_and(|r| {
                    r["modelReady"] == true
                        && r["modelId"] == model["binding"]["modelId"]
                        && r["executionReceipt"]["artifactSha256"]
                            == model["binding"]["artifactSha256"]
                        && r["executionReceipt"]["observed"]["thinkingSwitch"]["source"]
                            == "native_template_renderer_v1"
                        && r["executionReceipt"]["observed"]["thinkingSwitch"]["settingHandler"]
                            == "model_setting_v1"
                        && r["executionReceipt"]["observed"]["thinkingSwitch"]["supported"] == true
                });
                if !verified {
                    return Err(invalid("Load this model with a compatible runtime to verify its thinking control before saving On or Off."));
                }
            }
        }
        let mut records = doc
            .get("modelSettings")
            .map(object)
            .transpose()?
            .cloned()
            .unwrap_or_default();
        let mut record = records
            .get(&key)
            .cloned()
            .unwrap_or_else(|| json!({"binding":model["binding"],"settings":{}}));
        if binding_key(&record["binding"])? != key {
            return Err(invalid(
                "Saved model settings binding is incompatible; nothing was changed.",
            ));
        }
        validate_model_patch(&record["settings"])?;
        let mut model_settings = json!({"contextTokens":null,"keepInMemory":null,"parallelRequests":null,"sampling":null,"kvCachePreference":null});
        for (k, v) in object(&record["settings"])? {
            model_settings[k] = v.clone();
        }
        if model["migrateLegacyContext"] == true
            && explicit.contains(&json!("defaultContextTokens"))
            && integer(&doc["settings"]["defaultContextTokens"], 2048, 1_048_576)
        {
            model_settings["contextTokens"] = doc["settings"]["defaultContextTokens"].clone();
        }
        for (k, v) in object(&model["settings"])? {
            model_settings[k] = v.clone();
        }
        record["settings"] = model_settings;
        records.insert(key.clone(), record);
        doc["modelSettings"] = Value::Object(records);
        for (request_key, disk_key) in [
            ("responseTokenCap", "responseTokenCaps"),
            ("thinking", "modelThinkingModes"),
        ] {
            if let Some(value) = model.get(request_key) {
                let mut values = doc
                    .get(disk_key)
                    .map(object)
                    .transpose()?
                    .cloned()
                    .unwrap_or_default();
                if value.is_null() {
                    values.remove(&key);
                } else {
                    values.insert(key.clone(), value.clone());
                }
                if values.is_empty() {
                    doc.as_object_mut().unwrap().remove(disk_key);
                } else {
                    doc[disk_key] = Value::Object(values);
                }
            }
        }
    }
    let mut settings = doc
        .get("settings")
        .map(object)
        .transpose()?
        .cloned()
        .unwrap_or_default();
    for (k, v) in defaults().as_object().unwrap() {
        if k != "defaultContextAutomatic" && k != "defaultContextTokens" {
            settings.entry(k.clone()).or_insert_with(|| v.clone());
        }
    }
    for key in [
        "idleUnloadSeconds",
        "loadGuardrails",
        "customMaxModelBytes",
        "defaultContextTokens",
        "speedProfile",
    ] {
        if let Some(value) = patch.get(key) {
            settings.insert(key.into(), value.clone());
        }
    }
    if patch.get("defaultContextAutomatic") == Some(&Value::Bool(true)) {
        explicit.retain(|v| v != "defaultContextTokens");
        settings.remove("defaultContextTokens");
    } else if patch.contains_key("defaultContextTokens")
        && !explicit.contains(&json!("defaultContextTokens"))
    {
        explicit.push(json!("defaultContextTokens"));
    }
    settings.remove("defaultContextAutomatic");
    doc["settings"] = Value::Object(settings);
    doc["explicitFields"] = Value::Array(explicit);
    if torn {
        let backup = path.with_file_name(format!(
            "{FILE}.corrupt-{}-{}",
            ctx.now_ms,
            uuid::Uuid::new_v4()
        ));
        storage::write_bytes_atomic(&backup, bytes.as_ref().unwrap()).map_err(|_| unreadable())?;
    }
    storage::write_json_atomic(&path, &doc).map_err(|_| unreadable())?;
    read(ctx)
}

#[cfg(test)]
#[path = "settings_shared_tests.rs"]
mod shared_tests;
