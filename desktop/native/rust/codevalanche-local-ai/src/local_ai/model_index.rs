//! Signed presentation data, never consulted by download or runtime admission.
use super::*;
const COMMITTED: &str =
    include_str!("../../../../../model-index/codevalanche-local-model-index.json");
const SIGNATURE: &str =
    include_str!("../../../../../model-index/codevalanche-local-model-index.json.sig");
fn safe_integer(v: &Value) -> bool {
    v.as_f64()
        .is_some_and(|n| n.is_finite() && n.fract() == 0. && n.abs() <= 9007199254740991.)
}
fn normalize(v: &Value) -> Option<Value> {
    if ![
        "codevalanche-local-model-index/v1",
        "creator-local-model-index/v1",
    ]
    .contains(&v["format"].as_str()?)
        || !v["generatedAt"].as_str().is_some_and(|s| !s.is_empty())
    {
        return None;
    }
    let mut entries = vec![];
    for row in v["entries"].as_array()? {
        if ![
            "id", "tag", "modelId", "label", "role", "sha256", "repo", "file", "quant", "license",
        ]
        .iter()
        .all(|k| row[*k].is_string())
            || !row["sha256"].as_str().is_some_and(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
            || !safe_integer(&row["sizeBytes"])
            || row["sizeBytes"].as_f64()? <= 0.
        {
            return None;
        }
        let mut value = json!({});
        for key in [
            "id",
            "tag",
            "modelId",
            "label",
            "role",
            "sha256",
            "repo",
            "file",
            "quant",
            "license",
            "sizeBytes",
        ] {
            value[key] = row[key].clone();
        }
        for key in ["architecture", "revision"] {
            value[key] = row[key].as_str().map(|s| json!(s)).unwrap_or(Value::Null);
        }
        value["emitsReasoningChannel"] = json!(row["emitsReasoningChannel"] == true);
        value["agent"] = if row["agent"].is_object()
            && safe_integer(&row["agent"]["contextWindowTokens"])
        {
            json!({"contextWindowTokens":row["agent"]["contextWindowTokens"],"qualityTier":row["agent"].get("qualityTier").filter(|v|!v.is_null()).cloned().unwrap_or(json!(0)),"speedTier":row["agent"].get("speedTier").filter(|v|!v.is_null()).cloned().unwrap_or(json!(0))})
        } else {
            Value::Null
        };
        entries.push(value);
    }
    Some(
        json!({"format":"codevalanche-local-model-index/v1","generatedAt":v["generatedAt"],"entries":entries}),
    )
}
pub(super) fn load(ctx: &Context) -> Value {
    let path = ctx
        .user_data
        .join("model-index-cache/codevalanche-local-model-index.json");
    if crate::qualification::packs::verify_pack_signature(COMMITTED, SIGNATURE) {
        if let Ok(v) = crate::json_compat::from_str(COMMITTED) {
            if let Some(index) = normalize(&v) {
                let _ = storage::write_json_atomic(
                    &path,
                    &json!({"format":"codevalanche-local-model-index-cache/v1","text":COMMITTED,"signatureBase64":SIGNATURE}),
                );
                return json!({"entries":index["entries"]});
            }
        }
    }
    if let Ok(Some(envelope)) = storage::read_json(&path) {
        if envelope["format"] == "codevalanche-local-model-index-cache/v1" {
            if let (Some(raw), Some(signature)) = (
                envelope["text"].as_str(),
                envelope["signatureBase64"].as_str(),
            ) {
                if crate::qualification::packs::verify_pack_signature(raw, signature) {
                    if let Ok(v) = crate::json_compat::from_str(raw) {
                        if let Some(index) = normalize(&v) {
                            return json!({"entries":index["entries"]});
                        }
                    }
                }
            }
        }
    }
    Value::Null
}
