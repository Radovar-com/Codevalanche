//! Complete retained manifest schema, before tenant/root legacy normalization.
use crate::{ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::sync::OnceLock;
#[path = "manifest_schema.rs"]
mod compiled;
pub(crate) fn schema() -> &'static Value {
    static SCHEMA: OnceLock<Value> = OnceLock::new();
    SCHEMA.get_or_init(|| serde_json::from_str(compiled::SCHEMA).expect("captured manifest schema"))
}
fn javascript_whitespace(c: char) -> bool {
    matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}
pub(crate) trait JsTrim {
    fn js_trim(&self) -> &str;
}
impl JsTrim for str {
    fn js_trim(&self) -> &str {
        self.trim_matches(javascript_whitespace)
    }
}
pub(crate) fn parse(raw: &Value) -> ProjectsResult<Value> {
    let mut input = raw.clone();
    if let Some(object) = input.as_object_mut() {
        // These are the schema's preprocessors, not tolerant coercions. The
        // template preprocessor deliberately accepts every historical input.
        object.insert("templateId".into(), json!("general_code_project"));
        if object.get("gitManagement").and_then(Value::as_str) == Some("creator") {
            object.insert("gitManagement".into(), json!("codevalanche"));
        }
        for field in [
            "name",
            "selectedDemoReference",
            "imageReference",
            "figmaReference",
            "specReference",
            "startRequestId",
        ] {
            if let Some(Value::String(text)) = object.get_mut(field) {
                *text = text.trim_matches(javascript_whitespace).to_owned();
            }
        }
    }
    crate::studio::history::parse_schema(schema(), &input)
        .map_err(|error| ProjectsError::new(500, "invalid_workspace_manifest", error.message))
}
#[cfg(test)]
#[path = "workspace_zod_baseline_tests.rs"]
mod tests;
