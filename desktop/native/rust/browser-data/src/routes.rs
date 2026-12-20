use crate::{
    BrowserAnswer, DownloadEntry, HistoryEntry,
    data::{
        RawFields, field_utf, js_len, parse_fields, record_history_fields, trim,
        update_history_fields,
    },
    dates::now_iso,
    *,
};
use serde::Serialize;
use serde_json::{Value, json, value::RawValue};
use std::path::Path;
#[derive(Serialize)]
struct HistoryList {
    ok: bool,
    entries: Vec<HistoryEntry>,
}
#[derive(Serialize)]
struct DownloadsList {
    ok: bool,
    entries: Vec<DownloadEntry>,
}
fn first<'a>(query: &'a [(String, String)], name: &str) -> Option<&'a str> {
    query
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.as_str())
}
fn issue(code: &str, field: Option<&str>, message: &str) -> Value {
    json!({"code":code,"path":field.map(|s|vec![s]).unwrap_or_default(),"message":message})
}
fn refusal(error: &str, issues: Vec<Value>) -> BrowserAnswer {
    BrowserAnswer::json(400, &json!({"ok":false,"error":error,"issues":issues}))
}
fn query_issues(query: &[(String, String)], list: bool, delete_history: bool) -> Vec<Value> {
    let mut issues = vec![];
    if let Some(v) = first(query, "workspaceId")
        && js_len(v) > 512
    {
        issues.push(issue(
            "too_big",
            Some("workspaceId"),
            "String exceeds the maximum length of 512.",
        ));
    }
    if list && let Some(v) = first(query, "limit") {
        let n = v.strip_prefix('-').unwrap_or(v);
        if n.is_empty() || n.len() > 9 || !n.bytes().all(|b| b.is_ascii_digit()) {
            issues.push(issue(
                "invalid_format",
                Some("limit"),
                "Invalid integer query value.",
            ));
        }
    }
    if delete_history
        && let Some(v) = first(query, "url")
        && js_len(v) > 16384
    {
        issues.push(issue(
            "too_big",
            Some("url"),
            "String exceeds the maximum length of 16384.",
        ));
    }
    issues
}
fn query_input(query: &[(String, String)], list: bool) -> Value {
    let mut input = json!({});
    if let Some(w) = first(query, "workspaceId")
        .map(trim)
        .filter(|s| !s.is_empty())
    {
        input["workspaceId"] = json!(w)
    }
    if list
        && let Some(n) = first(query, "limit")
            .and_then(|s| s.parse::<i64>().ok())
            .filter(|n| *n > 0)
    {
        input["limit"] = json!(n)
    }
    input
}
fn body_issues(fields: Option<&RawFields>) -> Vec<Value> {
    let Some(fields) = fields else {
        return vec![issue("invalid_type", None, "Expected an object.")];
    };
    let mut issues = vec![];
    for (field, max, nullish, boolean) in [
        ("workspaceId", 512, false, false),
        ("url", 16384, false, false),
        ("title", 16384, true, false),
        ("titleOnly", 0, true, true),
        ("origin", 32, true, false),
    ] {
        if let Some(raw) = fields.get(field) {
            if raw.get() == "null" && nullish {
                continue;
            }
            if boolean {
                if !matches!(raw.get(), "true" | "false") {
                    issues.push(issue("invalid_type", Some(field), "Expected a boolean."));
                }
            } else {
                match field_utf(fields, field) {
                    None => issues.push(issue("invalid_type", Some(field), "Expected a string.")),
                    Some(text) if text.len() > max => issues.push(issue(
                        "too_big",
                        Some(field),
                        "String exceeds the maximum length.",
                    )),
                    _ => {}
                }
            }
        }
    }
    issues
}
/// History route after session/permission authentication by the ingress.
pub fn history_route(
    data_dir: &Path,
    method: &str,
    query: &[(String, String)],
    body: &[u8],
) -> BrowserAnswer {
    history_route_at(data_dir, method, query, body, &now_iso())
}
/// The same route with an explicit clock, useful to replay persisted fixtures.
pub fn history_route_at(
    data_dir: &Path,
    method: &str,
    query: &[(String, String)],
    body: &[u8],
    now: &str,
) -> BrowserAnswer {
    match method {
        "OPTIONS" => BrowserAnswer::options("DELETE, GET, HEAD, OPTIONS, POST"),
        "HEAD" => {
            let mut a = history_route_at(data_dir, "GET", query, body, now);
            a.body.clear();
            a
        }
        "GET" => {
            let issues = query_issues(query, true, false);
            if !issues.is_empty() {
                return refusal("browser_history_query_invalid", issues);
            }
            BrowserAnswer::serialized(
                200,
                &HistoryList {
                    ok: true,
                    entries: list_history(data_dir, &query_input(query, true)),
                },
            )
        }
        "POST" => {
            let text = String::from_utf8_lossy(body);
            let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
            let Ok(raw) = serde_json::from_str::<Box<RawValue>>(text) else {
                return BrowserAnswer::json(400, &json!({"ok":false,"error":"invalid_json"}));
            };
            let fields = parse_fields(raw.get());
            let issues = body_issues(fields.as_ref());
            if !issues.is_empty() {
                return refusal("workspace_id_and_url_required", issues);
            }
            let fields = fields.unwrap();
            let required = |key| {
                field_utf(&fields, key)
                    .map(|s| s.trimmed())
                    .is_some_and(|s| !s.is_empty())
            };
            if !required("workspaceId") || !required("url") {
                return BrowserAnswer::json(
                    400,
                    &json!({"ok":false,"error":"workspace_id_and_url_required"}),
                );
            }
            let title_only = fields.get("titleOnly").is_some_and(|v| v.get() == "true");
            let persisted = if title_only {
                field_utf(&fields, "title").is_some() && update_history_fields(data_dir, &fields)
            } else {
                record_history_fields(data_dir, &fields, now)
            };
            BrowserAnswer::json(200, &json!({"ok":true,"persisted":persisted}))
        }
        "DELETE" => {
            let issues = query_issues(query, false, true);
            if !issues.is_empty() {
                return refusal("browser_history_query_invalid", issues);
            }
            let mut input = query_input(query, false);
            let ok = if let Some(url) = first(query, "url").map(trim).filter(|s| !s.is_empty()) {
                input["url"] = json!(url);
                remove_history(data_dir, &input)
            } else {
                clear_history(data_dir, &input)
            };
            BrowserAnswer::json(if ok { 200 } else { 500 }, &json!({"ok":ok}))
        }
        _ => BrowserAnswer::method_not_allowed(),
    }
}
/// Downloads supports listing and clearing only; the CDP engine records rows.
pub fn downloads_route(
    data_dir: &Path,
    method: &str,
    query: &[(String, String)],
    _body: &[u8],
) -> BrowserAnswer {
    match method {
        "OPTIONS" => BrowserAnswer::options("DELETE, GET, HEAD, OPTIONS"),
        "HEAD" => {
            let mut a = downloads_route(data_dir, "GET", query, _body);
            a.body.clear();
            a
        }
        "GET" => {
            let issues = query_issues(query, true, false);
            if !issues.is_empty() {
                return refusal("browser_downloads_query_invalid", issues);
            }
            BrowserAnswer::serialized(
                200,
                &DownloadsList {
                    ok: true,
                    entries: list_downloads(data_dir, &query_input(query, true)),
                },
            )
        }
        "DELETE" => {
            let issues = query_issues(query, false, false);
            if !issues.is_empty() {
                return refusal("browser_downloads_query_invalid", issues);
            }
            let ok = clear_downloads(data_dir, &query_input(query, false));
            BrowserAnswer::json(if ok { 200 } else { 500 }, &json!({"ok":ok}))
        }
        _ => BrowserAnswer::method_not_allowed(),
    }
}
