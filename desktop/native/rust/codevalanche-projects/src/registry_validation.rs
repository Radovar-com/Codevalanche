//! Visible Zod-compatible issue arrays for registry HTTP request validation.
use super::*;
use crate::manifest_validation::JsTrim;

pub(crate) const WORKSPACE_NAME_SCALARS: usize = 120;

fn received(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
    }
}
fn string(
    issues: &mut Vec<Value>,
    v: Option<&Value>,
    path: Vec<&str>,
    trim: bool,
    min: usize,
    max: usize,
    optional: bool,
) {
    if optional && v.is_none() {
        return;
    }
    let Some(s) = v.and_then(Value::as_str) else {
        issues.push(json!({"expected":"string","code":"invalid_type","path":path,"message":format!("Invalid input: expected string, received {}",received(v))}));
        return;
    };
    let s = if trim { s.js_trim() } else { s };
    let n = s.chars().count();
    if n < min {
        issues.push(json!({"origin":"string","code":"too_small","minimum":min,"inclusive":true,"path":path,"message":format!("Too small: expected string to have >={min} characters")}));
    }
    if n > max {
        issues.push(json!({"origin":"string","code":"too_big","maximum":max,"inclusive":true,"path":path,"message":format!("Too big: expected string to have <={max} characters")}));
    }
}
fn enumeration(issues: &mut Vec<Value>, b: &Value, key: &str, values: &[&str]) {
    if b.get(key).is_none() {
        return;
    }
    if !b[key].as_str().is_some_and(|s| values.contains(&s)) {
        issues.push(json!({"code":"invalid_value","values":values,"path":[key],"message":if values.len()==1{format!("Invalid input: expected \"{}\"",values[0])}else{format!("Invalid option: expected one of {}",values.iter().map(|v|format!("\"{v}\"")).collect::<Vec<_>>().join("|"))}}));
    }
}
fn object(issues: &mut Vec<Value>, v: Option<&Value>, path: Vec<&str>) -> bool {
    if !v.is_some_and(Value::is_object) {
        issues.push(json!({"expected":"object","code":"invalid_type","path":path,"message":format!("Invalid input: expected object, received {}",received(v))}));
        return false;
    }
    true
}
fn strict(issues: &mut Vec<Value>, b: &Value, key: &str, allowed: &[&str]) {
    let extra = b
        .as_object()
        .unwrap()
        .keys()
        .filter(|k| !allowed.contains(&k.as_str()))
        .cloned()
        .collect::<Vec<_>>();
    if !extra.is_empty() {
        issues.push(json!({"code":"unrecognized_keys","keys":extra,"path":[key],"message":format!("Unrecognized {}: {}",if extra.len()==1{"key"}else{"keys"},extra.iter().map(|s|format!("\"{s}\"")).collect::<Vec<_>>().join(", "))}));
    }
}
pub fn validate(b: &Value, update: bool) -> ProjectsResult<()> {
    let mut issues = vec![];
    if object(&mut issues, Some(b), vec![]) {
        string(
            &mut issues,
            b.get("name"),
            vec!["name"],
            true,
            1,
            WORKSPACE_NAME_SCALARS,
            update,
        );
        if update {
            if let Some(p) = b.get("studioModelPreference") {
                if object(&mut issues, Some(p), vec!["studioModelPreference"]) {
                    string(
                        &mut issues,
                        p.get("modelId"),
                        vec!["studioModelPreference", "modelId"],
                        true,
                        1,
                        200,
                        false,
                    );
                    if !p.get("reasoningEffort").is_some_and(Value::is_null) {
                        string(
                            &mut issues,
                            p.get("reasoningEffort"),
                            vec!["studioModelPreference", "reasoningEffort"],
                            false,
                            1,
                            64,
                            false,
                        );
                    }
                }
            }
            if b.get("name").is_none() && b.get("studioModelPreference").is_none() {
                issues.push(json!({"code":"custom","path":[],"message":"Workspace update must include at least one editable field."}));
            }
        } else {
            enumeration(&mut issues, b, "templateId", &["general_code_project"]);
            string(
                &mut issues,
                b.get("brief"),
                vec!["brief"],
                false,
                0,
                usize::MAX,
                true,
            );
            enumeration(
                &mut issues,
                b,
                "fidelityMode",
                &["exact", "close", "inspired"],
            );
            string(
                &mut issues,
                b.get("rootDir"),
                vec!["rootDir"],
                true,
                1,
                usize::MAX,
                true,
            );
            enumeration(
                &mut issues,
                b,
                "primarySource",
                &[
                    "src_prompt",
                    "src_template",
                    "src_demo",
                    "src_image",
                    "src_figma",
                    "src_github",
                ],
            );
            for (key, max) in [
                ("selectedDemoReference", 1000),
                ("imageReference", 1000),
                ("figmaReference", 2000),
            ] {
                string(&mut issues, b.get(key), vec![key], true, 0, max, true);
            }
            if let Some(p) = b.get("specDocument") {
                if object(&mut issues, Some(p), vec!["specDocument"]) {
                    string(
                        &mut issues,
                        p.get("fileName"),
                        vec!["specDocument", "fileName"],
                        true,
                        1,
                        240,
                        false,
                    );
                    string(
                        &mut issues,
                        p.get("content"),
                        vec!["specDocument", "content"],
                        false,
                        1,
                        64000,
                        false,
                    );
                    strict(&mut issues, p, "specDocument", &["fileName", "content"]);
                }
            }
            if let Some(p) = b.get("startScreenshot") {
                if object(&mut issues, Some(p), vec!["startScreenshot"]) {
                    string(
                        &mut issues,
                        p.get("fileName"),
                        vec!["startScreenshot", "fileName"],
                        true,
                        1,
                        240,
                        false,
                    );
                    string(
                        &mut issues,
                        p.get("mimeType"),
                        vec!["startScreenshot", "mimeType"],
                        true,
                        1,
                        160,
                        false,
                    );
                    string(
                        &mut issues,
                        p.get("contentBase64"),
                        vec!["startScreenshot", "contentBase64"],
                        false,
                        1,
                        13_981_016,
                        false,
                    );
                    strict(
                        &mut issues,
                        p,
                        "startScreenshot",
                        &["fileName", "mimeType", "contentBase64"],
                    );
                }
            }
            if let Some(id) = b.get("startRequestId") {
                string(
                    &mut issues,
                    Some(id),
                    vec!["startRequestId"],
                    true,
                    0,
                    usize::MAX,
                    false,
                );
                if id.is_string()
                    && !regex::Regex::new(r"^csr_[A-Za-z0-9_-]{8,64}$")
                        .unwrap()
                        .is_match(id.as_str().unwrap().js_trim())
                {
                    issues.push(json!({"origin":"string","code":"invalid_format","format":"regex","pattern":"/^csr_[A-Za-z0-9_-]{8,64}$/","path":["startRequestId"],"message":"Start request IDs look like csr_<token>."}));
                }
            }
            enumeration(
                &mut issues,
                b,
                "reservedRole",
                &["tasks_home", "projectless_task"],
            );
        }
    }
    if issues.is_empty() {
        Ok(())
    } else {
        let mut e = error(
            400,
            "",
            if update {
                "Invalid workspace update request"
            } else {
                "Invalid workspace request"
            },
        );
        e.details = Some(json!({"issues":issues}));
        Err(e)
    }
}

pub(crate) fn slug(name: &str) -> String {
    let mut s = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            s.push(c)
        } else if !s.ends_with('-') && !s.is_empty() {
            s.push('-')
        }
    }
    let s = s.trim_matches('-');
    if s.is_empty() {
        "workspace".into()
    } else {
        s.into()
    }
}

#[test]
fn workspace_name_scalar_boundary() {
    assert_eq!(WORKSPACE_NAME_SCALARS, 120);
    for unit in ["a", "🌍"] {
        let exact = unit.repeat(WORKSPACE_NAME_SCALARS);
        let full = json!({"name": format!(" {exact} ")});
        let over = json!({"name": format!("{exact}x")});
        assert_eq!(valid_name(&full["name"]).unwrap(), exact);
        assert!(valid_name(&over["name"]).is_err());
        for update in [false, true] {
            assert!(validate(&full, update).is_ok());
            assert!(validate(&over, update).is_err());
        }
    }
}
