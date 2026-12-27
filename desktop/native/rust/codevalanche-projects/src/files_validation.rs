use crate::{ProjectsError, ProjectsResult};
use serde_json::{json, Value};

pub(super) const WORKSPACE_FILE_TITLE_SCALARS: usize = 120;

pub fn type_name(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}
pub fn string_issues(
    v: Option<&Value>,
    path: Value,
    min: usize,
    max: Option<usize>,
    trim: bool,
) -> Vec<Value> {
    let Some(s) = v.and_then(Value::as_str) else {
        return vec![
            json!({"expected":"string","code":"invalid_type","path":path,"message":format!("Invalid input: expected string, received {}",type_name(v))}),
        ];
    };
    let s = if trim { s.trim() } else { s };
    // zod 4 counts code points, not UTF-16 units.
    let len = s.chars().count();
    if len < min {
        vec![
            json!({"origin":"string","code":"too_small","minimum":min,"inclusive":true,"path":path,"message":format!("Too small: expected string to have >={min} characters")}),
        ]
    } else if max.is_some_and(|m| len > m) {
        let max = max.unwrap();
        vec![
            json!({"origin":"string","code":"too_big","maximum":max,"inclusive":true,"path":path,"message":format!("Too big: expected string to have <={max} characters")}),
        ]
    } else {
        vec![]
    }
}
fn hash_issue(v: Option<&Value>, path: Value, absent: bool) -> Vec<Value> {
    if absent && v.and_then(Value::as_str) == Some("absent") {
        return vec![];
    }
    let issues = string_issues(v, path.clone(), 0, None, false);
    if !issues.is_empty() {
        if absent {
            return vec![
                json!({"code":"invalid_union","errors":[[{"expected":"string","code":"invalid_type","path":[],"message":format!("Invalid input: expected string, received {}",type_name(v))}],[{"code":"invalid_value","values":["absent"],"path":[],"message":"Invalid input: expected \"absent\""}]],"path":path,"message":"Invalid input"}),
            ];
        }
        return issues;
    }
    let s = v.unwrap().as_str().unwrap();
    if s.len() != 64
        || !s
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        vec![
            json!({"origin":"string","code":"invalid_format","format":"regex","pattern":"/^[a-f0-9]{64}$/","path":path,"message":"Invalid string: must match pattern /^[a-f0-9]{64}$/"}),
        ]
    } else {
        vec![]
    }
}
pub fn fail(message: &str, issues: Vec<Value>) -> ProjectsError {
    ProjectsError::new(400, "", message).with_details(json!({"issues":issues}))
}
pub fn bound_issues(issues: Vec<Value>) -> Vec<Value> {
    issues
        .into_iter()
        .take(20)
        .map(|i| {
            let mut code = i["code"].as_str().unwrap_or("").to_owned();
            let mut message = i["message"].as_str().unwrap_or("").to_owned();
            if code == "invalid_value" {
                let options = i["values"].as_array().cloned().unwrap_or_default();
                if options.len() == 1 {
                    code = "invalid_literal".into();
                    message = "Invalid literal value.".into();
                } else {
                    code = "invalid_enum_value".into();
                    message = format!(
                        "Invalid enum value. Expected {}.",
                        options
                            .iter()
                            .map(|v| format!("'{}'", v.as_str().unwrap_or("")))
                            .collect::<Vec<_>>()
                            .join(" | ")
                    );
                }
            }
            let mut path = i["path"].as_array().cloned().unwrap_or_default();
            path.truncate(10);
            for p in &mut path {
                if let Some(s) = p.as_str() {
                    *p = json!(truncate(s, 100));
                }
            }
            json!({"code":code,"path":path,"message":truncate(&message,200)})
        })
        .collect()
}
fn truncate(s: &str, max: usize) -> String {
    if s.encode_utf16().count() <= max {
        s.into()
    } else {
        format!(
            "{}…",
            String::from_utf16_lossy(&s.encode_utf16().take(max).collect::<Vec<_>>())
        )
    }
}
pub fn validate(method: &str, tail: &str, body: &Value) -> ProjectsResult<()> {
    if !matches!(
        (method, tail),
        ("POST", "files") | ("PUT", "files") | ("POST", "files/operation")
    ) {
        return Ok(());
    }
    let message = if tail == "files/operation" {
        "Invalid file operation request"
    } else if method == "POST" {
        "Invalid file create request"
    } else {
        "Invalid file write request"
    };
    if !body.is_object() {
        if tail == "files" {
            return Err(ProjectsError::new(400, "", "Invalid request body"));
        }
        return Err(fail(
            message,
            bound_issues(vec![
                json!({"expected":"object","code":"invalid_type","path":[],"message":format!("Invalid input: expected object, received {}",type_name(Some(body)))}),
            ]),
        ));
    }
    let mut issues = Vec::new();
    if tail == "files/operation"
        && !matches!(
            body["operation"].as_str(),
            Some("delete" | "duplicate" | "rename")
        )
    {
        issues.push(json!({"code":"invalid_union","errors":[],"note":"No matching discriminator","discriminator":"operation","options":["delete","duplicate","rename"],"path":["operation"],"message":"Invalid discriminator value. Expected 'delete' | 'duplicate' | 'rename'"}));
    } else {
        issues.extend(string_issues(
            body.get("path"),
            json!(["path"]),
            1,
            None,
            false,
        ));
        if tail == "files" && method == "POST" {
            if let Some(kind) = body.get("templateId") {
                if !matches!(kind.as_str(), Some("route_page" | "component" | "contract")) {
                    issues.push(json!({"code":"invalid_value","values":["route_page","component","contract"],"path":["templateId"],"message":"Invalid option: expected one of \"route_page\"|\"component\"|\"contract\""}));
                }
            }
            if let Some(title) = body.get("title") {
                issues.extend(string_issues(
                    Some(title),
                    json!(["title"]),
                    0,
                    Some(WORKSPACE_FILE_TITLE_SCALARS),
                    false,
                ));
            }
        }
        if tail == "files" && method == "PUT" {
            issues.extend(string_issues(
                body.get("content"),
                json!(["content"]),
                0,
                None,
                false,
            ));
            issues.extend(hash_issue(
                body.get("expectedPreviousContentSha256"),
                json!(["expectedPreviousContentSha256"]),
                true,
            ));
        }
        if tail == "files/operation" {
            if body["operation"] == "delete" {
                if let Some(hash) = body.get("expectedContentSha256") {
                    issues.extend(hash_issue(
                        Some(hash),
                        json!(["expectedContentSha256"]),
                        false,
                    ));
                }
            } else {
                issues.extend(string_issues(
                    body.get("targetPath"),
                    json!(["targetPath"]),
                    1,
                    None,
                    false,
                ));
            }
        }
        if (method == "PUT" || body["operation"] == "delete")
            && body
                .get("selectiveApplyReceipt")
                .is_some_and(|v| !v.is_object())
        {
            issues.push(json!({"expected":"record","code":"invalid_type","path":["selectiveApplyReceipt"],"message":format!("Invalid input: expected record, received {}",type_name(body.get("selectiveApplyReceipt")))}));
        }
    }
    if issues.is_empty() {
        Ok(())
    } else {
        Err(fail(
            message,
            if tail == "files/operation" {
                bound_issues(issues)
            } else {
                issues
            },
        ))
    }
}

#[test]
fn workspace_file_title_scalar_boundary() {
    assert_eq!(WORKSPACE_FILE_TITLE_SCALARS, 120);
    let accepts = |title: &str| validate("POST", "files", &json!({"path":"a.txt","title":title})).is_ok();
    assert!(accepts(""));
    assert!(validate("POST", "files", &json!({"path":"a.txt"})).is_ok());
    for unit in ["a", "🌍"] {
        let exact = unit.repeat(WORKSPACE_FILE_TITLE_SCALARS);
        assert!(accepts(&exact));
        assert!(!accepts(&format!("{exact}x")));
    }
}
