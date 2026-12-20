//! FROZEN: the draft reader of the installed `.27` (1.1.77+27, source
//! af2531a1222443a97865e452f680d50942e0a80f, `src/studio_ui.rs`), copied verbatim
//! (`chars`, `datetime`, `string`, `draft`, `normalize`). Never edit to follow the
//! current code: it stands for the build a rollback returns to.
#![allow(dead_code)]
use serde_json::{json, Map, Value};
fn chars(s: &str) -> usize {
    s.encode_utf16().count()
}
pub fn datetime(v: &Value) -> bool {
    static ISO: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$")
            .unwrap()
    });
    v.as_str()
        .is_some_and(|s| ISO.is_match(s) && chrono::DateTime::parse_from_rfc3339(s).is_ok())
}
fn string(
    v: &Value,
    key: &str,
    default: Option<&str>,
    min: usize,
    max: usize,
    trim: bool,
) -> Option<String> {
    let s = if let Some(v) = v.get(key) {
        v.as_str()?
    } else {
        default?
    };
    let s = if trim { s.trim() } else { s };
    (chars(s) >= min && chars(s) <= max).then(|| s.into())
}
pub fn draft(v: &Value) -> Option<Value> {
    if !v.is_object() {
        return None;
    }
    let body = string(v, "body", None, 0, 120000, false)?;
    let model = string(v, "modelId", Some(""), 0, 200, true)?;
    let mode = string(v, "mode", Some("chat"), 1, 64, true)?;
    let revision = string(v, "workspaceRevision", Some(""), 0, 200, true)?;
    let reasoning = match v.get("reasoningEffort") {
        None | Some(Value::Null) => Value::Null,
        Some(_) => json!(string(v, "reasoningEffort", None, 1, 64, true)?),
    };
    let references = v.get("references").cloned().unwrap_or(json!([]));
    let refs = references.as_array()?;
    if refs.len() > 200
        || refs
            .iter()
            .any(|r| r.as_str().is_none_or(|s| chars(s) > 2000))
        || !datetime(&v["updatedAt"])
    {
        return None;
    }
    let mut out = json!({"body":body,"modelId":model,"reasoningEffort":reasoning,"mode":mode,"references":references,"workspaceRevision":revision,"updatedAt":v["updatedAt"]});
    if let Some(ex) = v.get("executionContext") {
        let obj = ex.as_object()?;
        if obj.len() != 2 {
            return None;
        }
        let paths = ex["additionalFolderPaths"].as_array()?;
        if paths.len() > 32
            || paths
                .iter()
                .any(|p| p.as_str().is_none_or(|s| s.is_empty() || chars(s) > 4096))
        {
            return None;
        }
        let env = &ex["environment"];
        if !env.is_null() {
            let e = env.as_object()?;
            match env["kind"].as_str()? {
                "existing-worktree" => {
                    if e.len() != 2 || string(env, "path", None, 1, 4096, false).is_none() {
                        return None;
                    }
                }
                "new-worktree" => {
                    if e.len() != 3
                        || string(env, "branch", None, 1, 256, false).is_none()
                        || string(env, "startPoint", None, 1, 256, false).is_none()
                    {
                        return None;
                    }
                }
                _ => return None,
            }
        }
        out["executionContext"] = ex.clone();
    }
    Some(out)
}
/// Ș6 (28 Nov 2026): saves keep the file within [WRITE_BUDGET] by letting the oldest other drafts
/// go; reads accept up to [READ_LIMIT], so a file an earlier build grew past the budget is still
/// read (and trimmed at its next save) instead of read as empty, which made that save erase every
/// other conversation's words.
pub fn normalize(v: Value, id: &Value) -> Option<Value> {
    if v["schemaVersion"] != 1
        || v["workspaceId"].as_str()?.trim() != id.as_str()?
        || !datetime(&v["updatedAt"])
    {
        return None;
    }
    let mut drafts = Map::new();
    if let Some(raw) = v.get("composerDrafts") {
        for (k, value) in raw.as_object()? {
            // Ș6 (28 Nov 2026): one entry this build cannot read (a newer build, a hand edit) is
            // left out alone; dropping the whole file let the next save erase every other
            // conversation's words.
            if let Some(d) = draft(value) {
                drafts.insert(k.clone(), d);
            }
        }
    }
    let clears = if let Some(o) = v["composerDraftClearedAt"]
        .as_object()
        .filter(|o| o.values().all(datetime))
    {
        json!(o)
    } else {
        json!({})
    };
    Some(
        json!({"schemaVersion":1,"workspaceId":id,"composerDrafts":drafts,"composerDraftClearedAt":clears,"updatedAt":v["updatedAt"]}),
    )
}
