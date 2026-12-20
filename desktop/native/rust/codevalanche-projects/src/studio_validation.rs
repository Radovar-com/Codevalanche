use crate::{
    files::validation::{bound_issues, fail, string_issues, type_name},
    ProjectsResult,
};
use serde_json::{json, Value};
fn object(v: Option<&Value>, path: Value) -> Vec<Value> {
    if v.is_some_and(Value::is_object) {
        vec![]
    } else {
        vec![
            json!({"code":"invalid_type","path":path,"message":format!("Invalid input: expected object, received {}",type_name(v))}),
        ]
    }
}
fn path(prefix: &[Value], key: &str) -> Value {
    let mut p = prefix.to_vec();
    p.push(json!(key));
    json!(p)
}
fn array(
    v: Option<&Value>,
    p: Value,
    max: usize,
    element_min: usize,
    element_max: usize,
) -> Vec<Value> {
    let Some(a) = v.and_then(Value::as_array) else {
        return vec![
            json!({"code":"invalid_type","path":p,"message":format!("Invalid input: expected array, received {}",type_name(v))}),
        ];
    };
    let mut issues = Vec::new();
    for (i, item) in a.iter().enumerate() {
        let mut ip = p.as_array().cloned().unwrap_or_default();
        ip.push(json!(i));
        issues.extend(string_issues(
            Some(item),
            json!(ip),
            element_min,
            Some(element_max),
            false,
        ));
    }
    if a.len() > max {
        issues.push(json!({"code":"too_big","path":p,"message":format!("Too big: expected array to have <={max} items")}));
    }
    issues
}
fn strict(v: &Value, p: Value, allowed: &[&str]) -> Vec<Value> {
    let keys = v
        .as_object()
        .into_iter()
        .flat_map(|o| o.keys())
        .filter(|k| !allowed.contains(&k.as_str()))
        .map(|k| json!(k))
        .collect::<Vec<_>>();
    if keys.is_empty() {
        vec![]
    } else {
        vec![
            json!({"code":"unrecognized_keys","path":p,"message":format!("Unrecognized key{}: {}",if keys.len()==1{""}else{"s"},keys.iter().map(|k|serde_json::to_string(k).unwrap()).collect::<Vec<_>>().join(", "))}),
        ]
    }
}
fn execution(v: &Value, p: Value) -> Vec<Value> {
    let mut issues = object(Some(v), p.clone());
    if !issues.is_empty() {
        return issues;
    }
    let prefix = p.as_array().unwrap();
    issues.extend(array(
        v.get("additionalFolderPaths"),
        path(prefix, "additionalFolderPaths"),
        32,
        1,
        4096,
    ));
    let environment = v.get("environment");
    if environment != Some(&Value::Null) {
        let ep = path(prefix, "environment");
        issues.extend(object(environment, ep.clone()));
        if let Some(env) = environment.filter(|e| e.is_object()) {
            let mut pp = ep.as_array().unwrap().clone();
            if !matches!(
                env["kind"].as_str(),
                Some("existing-worktree" | "new-worktree")
            ) {
                pp.push(json!("kind"));
                issues.push(json!({"code":"invalid_union","path":pp,"message":"Invalid discriminator value. Expected 'existing-worktree' | 'new-worktree'"}));
            } else if env["kind"] == "existing-worktree" {
                issues.extend(string_issues(
                    env.get("path"),
                    path(&pp, "path"),
                    1,
                    Some(4096),
                    false,
                ));
                issues.extend(strict(env, ep, &["kind", "path"]));
            } else {
                issues.extend(string_issues(
                    env.get("branch"),
                    path(&pp, "branch"),
                    1,
                    Some(256),
                    false,
                ));
                issues.extend(string_issues(
                    env.get("startPoint"),
                    path(&pp, "startPoint"),
                    1,
                    Some(256),
                    false,
                ));
                issues.extend(strict(env, ep, &["kind", "branch", "startPoint"]));
            }
        }
    }
    issues.extend(strict(v, p, &["additionalFolderPaths", "environment"]));
    issues
}
pub fn draft(v: &Value, prefix: &[Value]) -> Vec<Value> {
    let mut issues = object(Some(v), json!(prefix));
    if !issues.is_empty() {
        return issues;
    }
    if let Some(ex) = v.get("executionContext") {
        issues.extend(execution(ex, path(prefix, "executionContext")));
    }
    issues.extend(string_issues(
        v.get("body"),
        path(prefix, "body"),
        0,
        Some(120000),
        false,
    ));
    for (key, min, max, default) in [
        ("modelId", 0, 200, true),
        ("reasoningEffort", 1, 64, true),
        ("mode", 1, 64, true),
    ] {
        if let Some(value) = v.get(key) {
            if key != "reasoningEffort" || !value.is_null() {
                issues.extend(string_issues(
                    Some(value),
                    path(prefix, key),
                    min,
                    Some(max),
                    true,
                ));
            }
        } else if !default {
            issues.extend(string_issues(None, path(prefix, key), min, Some(max), true));
        }
    }
    if let Some(refs) = v.get("references") {
        issues.extend(array(Some(refs), path(prefix, "references"), 200, 0, 2000));
    }
    if let Some(revision) = v.get("workspaceRevision") {
        issues.extend(string_issues(
            Some(revision),
            path(prefix, "workspaceRevision"),
            0,
            Some(200),
            true,
        ));
    }
    let date = v.get("updatedAt");
    let date_issues = string_issues(date, path(prefix, "updatedAt"), 0, None, false);
    if date_issues.is_empty() {
        if !date.is_some_and(super::ui::datetime) {
            issues.push(json!({"code":"invalid_format","path":path(prefix,"updatedAt"),"message":"Invalid ISO datetime"}));
        }
    } else {
        issues.extend(date_issues);
    }
    issues
}
pub fn validate(body: &Value) -> ProjectsResult<()> {
    let mut issues = object(Some(body), json!([]));
    if issues.is_empty() {
        issues.extend(string_issues(
            body.get("conversationId"),
            json!(["conversationId"]),
            1,
            Some(200),
            true,
        ));
        match body.get("composerDraft") {
            Some(Value::Null) => {}
            Some(v) => issues.extend(draft(v, &[json!("composerDraft")])),
            None => issues.extend(object(None, json!(["composerDraft"]))),
        }
    }
    if issues.is_empty() {
        Ok(())
    } else {
        Err(fail(
            "Invalid Studio UI state update.",
            bound_issues(issues),
        ))
    }
}
