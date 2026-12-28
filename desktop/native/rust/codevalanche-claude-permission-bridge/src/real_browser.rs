//! One catalog and one validator for the connected browser. The desktop
//! supplies all authority (session, profile, grant, file bytes) out of band.
use serde_json::{json, Value};
use std::sync::LazyLock;

#[path = "real_browser_codex.rs"]
pub mod codex;
#[path = "real_browser_journal.rs"]
pub mod journal;

pub const GROUP: &str = "user_browser";
pub const ENABLED: &str = "CODEVALANCHE_USER_BROWSER_TOOLS_ENABLED";
pub const IMAGES: &str = "CODEVALANCHE_USER_BROWSER_SCREENSHOT_ENABLED";
pub const SCREENSHOT: &str = "browser_user_screenshot";

/// Every tool's MCP definition, and the one line that names the family.
static CATALOG: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("real_browser_catalog.json")).unwrap_or_default()
});

pub fn catalog() -> &'static [Value] {
    CATALOG["tools"].as_array().map_or(&[], Vec::as_slice)
}

pub fn summary() -> &'static str {
    CATALOG["summary"].as_str().unwrap_or_default()
}

pub fn offered(name: &str, images: bool) -> bool {
    (images || name != SCREENSHOT) && catalog().iter().any(|entry| entry["name"] == name)
}

/// The validator consumes only the schema vocabulary of the catalog and
/// refuses all other kinds, including nested unknown keys.
fn valid(schema: &Value, value: &Value) -> bool {
    if let Some(choices) = schema["anyOf"].as_array() {
        return choices.iter().any(|choice| valid(choice, value));
    }
    if let Some(choices) = schema["enum"].as_array() {
        return choices.contains(value);
    }
    match schema["type"].as_str() {
        Some("object") => value.as_object().is_some_and(|fields| {
            schema["required"].as_array().is_some_and(|required| {
                required
                    .iter()
                    .all(|name| name.as_str().is_some_and(|key| fields.contains_key(key)))
            }) && fields
                .iter()
                .all(|(name, item)| valid(&schema["properties"][name], item))
        }),
        Some("integer") => value.as_i64().is_some_and(|n| {
            schema["minimum"].as_i64().is_some_and(|min| n >= min)
                && schema["maximum"].as_i64().is_some_and(|max| n <= max)
        }),
        Some("string") => value.as_str().is_some_and(|s| {
            let count = s.encode_utf16().count() as u64;
            !s.contains('\0')
                && schema["minLength"]
                    .as_u64()
                    .is_some_and(|limit| count >= limit)
                && schema["maxLength"]
                    .as_u64()
                    .is_some_and(|limit| count <= limit)
        }),
        Some("boolean") => value.is_boolean(),
        Some("array") => value.as_array().is_some_and(|items| {
            let count = items.len() as u64;
            schema["minItems"]
                .as_u64()
                .is_some_and(|limit| count >= limit)
                && schema["maxItems"]
                    .as_u64()
                    .is_some_and(|limit| count <= limit)
                && items.iter().all(|item| valid(&schema["items"], item))
        }),
        _ => false,
    }
}

/// Minimum size of actions.js's indented preview. The extension adds actual
/// names, roles and destinations and rechecks the final UTF-16 length itself.
/// JSON escaping counts, refs are omitted from the preview.
pub fn review_too_large(args: &Value) -> bool {
    let Some(fields) = args["fields"].as_array() else {
        return false;
    };
    if fields.len() > 40 {
        return true;
    }
    let mut units = 2;
    for field in fields {
        let Some(value) = field
            .get("value")
            .filter(|v| v.is_string() || v.is_boolean())
        else {
            return false;
        };
        let row = json!([{"role":"", "name":"", "value":value}]);
        let Ok(serialized) = serde_json::to_string_pretty(&row) else {
            return true;
        };
        // One-row arrays share the two brackets. Between rows one newline
        // is replaced by one comma, leaving the same number of code units.
        units += serialized.encode_utf16().count() - 2;
        if units > 64_000 {
            return true;
        }
    }
    false
}

pub fn action<'a>(name: &'a str, args: &Value, images: bool) -> Option<&'a str> {
    if !offered(name, images) {
        return None;
    }
    let schema = &catalog().iter().find(|t| t["name"] == name)?["inputSchema"];
    if !valid(schema, args) {
        return None;
    }
    let fields = args.as_object()?;
    let action = name.strip_prefix("browser_user_").unwrap_or(name);
    let ok = match action {
        "tab_open" | "navigate" => {
            let raw = args["url"].as_str()?;
            let parsed = url::Url::parse(raw).ok()?;
            !raw.chars().any(|c| c.is_control() || c == '\\')
                && matches!(parsed.scheme(), "http" | "https")
                && parsed.username().is_empty()
                && parsed.password().is_none()
                && parsed.host_str().is_some()
        }
        "click" | "double_click" | "hover" => {
            let r = fields.contains_key("ref");
            let (x, y) = (fields.contains_key("x"), fields.contains_key("y"));
            (r && !x && !y) || (!r && x && y)
        }
        "screenshot" => {
            let n = ["x", "y", "width", "height"]
                .iter()
                .filter(|k| fields.contains_key(**k))
                .count();
            n == 0 || (n == 4 && args["fullPage"] != true)
        }
        "wait_for" => {
            (args["condition"] == "text") == fields.contains_key("text")
                && (args["condition"] == "element") == fields.contains_key("ref")
        }
        "handle_dialog" => args["accept"] == true || !fields.contains_key("text"),
        "fill_form" => {
            let mut seen = std::collections::BTreeSet::new();
            args["fields"]
                .as_array()?
                .iter()
                .all(|f| f["ref"].as_str().is_some_and(|key| seen.insert(key)))
                && !review_too_large(args)
        }
        _ => true,
    };
    ok.then_some(action)
}

#[cfg(test)]
#[path = "real_browser_tests.rs"]
mod tests;
