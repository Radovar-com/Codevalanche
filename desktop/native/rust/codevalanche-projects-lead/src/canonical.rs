//! `lib/projects/codevalancheProjectsControlValidation.ts`: canonical JSON,
//! `projectsId`, the control stream id and the request hash.
use crate::js;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const PROJECT_CONTROL_STREAM_PREFIX: &str = "project-control:";

/// `canonicalCodevalancheProjectsControlJson` over a JSON value: object keys
/// sorted by UTF-16 code unit, numbers and strings as `JSON.stringify`.
/// Numbers retained by serde_json beyond the finite ECMAScript range are refused.
pub fn canonical_json(value: &Value) -> Result<String, &'static str> {
    let mut out = String::new();
    encode(value, &mut out)?;
    Ok(out)
}
fn encode(v: &Value, out: &mut String) -> Result<(), &'static str> {
    match v {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| js::utf16_cmp(a, b));
            out.push('{');
            for (i, key) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&js::string(key));
                out.push(':');
                encode(&map[key], out)?;
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                encode(item, out)?;
            }
            out.push(']');
        }
        other => out.push_str(&js::stringify(other)?),
    }
    Ok(())
}
pub fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
/// `codevalancheProjectsControlRequestHash`.
pub fn request_hash(value: &Value) -> Result<String, &'static str> {
    Ok(sha256_hex(&canonical_json(value)?))
}
/// `projectsId(domain, ...parts)`.
pub fn projects_id(domain: &str, parts: &[Value]) -> Result<String, &'static str> {
    Ok(format!("{domain}:{}", request_hash(&Value::Array(parts.to_vec()))?))
}
/// `codevalancheProjectsControlStreamId(scope)`; the refusal is Node's message.
pub fn control_stream_id(scope: Option<&Value>) -> Result<String, &'static str> {
    let fields = ["tenantId", "principalId", "projectId"];
    let scope = scope.filter(|s| js::truthy(Some(s))).ok_or("project_control_invalid_scope")?;
    if !fields.iter().all(|k| js::nonempty(scope.get(*k))) {
        return Err("project_control_invalid_scope");
    }
    let parts: Vec<String> = fields
        .iter()
        .map(|k| js::string(scope[*k].as_str().unwrap_or_default()))
        .collect();
    Ok(format!(
        "{PROJECT_CONTROL_STREAM_PREFIX}{}",
        sha256_hex(&format!("[{}]", parts.join(",")))
    ))
}
/// `isCodevalancheProjectsControlEvent`.
pub fn is_control_kind(kind: &str) -> bool {
    kind == "project.created" || kind == "project.transition"
}
/// A stream id the journal accepts for the project domain: exactly what
/// `codevalancheProjectsControlStreamId` produces.
pub fn is_control_stream_id(id: &str) -> bool {
    id.strip_prefix(PROJECT_CONTROL_STREAM_PREFIX)
        .is_some_and(|h| h.len() == 64 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}
/// `encodeURIComponent(streamId)`, as the run lease file name uses it.
pub fn lease_file_stem(run_id: &str) -> String {
    const KEEP: &[u8] = b"-_.!~*'()";
    let mut out = String::new();
    for b in run_id.bytes() {
        if b.is_ascii_alphanumeric() || KEEP.contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}
