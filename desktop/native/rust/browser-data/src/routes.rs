use crate::{
    BrowserAnswer, HistoryEntry,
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

const DOWNLOADS_ALLOW: &str = "DELETE, GET, HEAD, OPTIONS";
mod downloads;
mod queries;
pub use downloads::{downloads_route, downloads_route_in_scope};

#[derive(Serialize)]
struct HistoryList {
    ok: bool,
    entries: Vec<HistoryEntry>,
}

#[derive(Serialize)]
struct HistorySaved {
    ok: bool,
    persisted: bool,
}

#[derive(Serialize)]
struct HistoryProblem {
    ok: bool,
    error: &'static str,
}

fn first<'a>(query: &'a [(String, String)], name: &str) -> Option<&'a str> {
    query
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.as_str())
}
#[derive(Serialize)]
struct DataIssue {
    code: &'static str,
    path: Vec<&'static str>,
    message: &'static str,
}

#[derive(Serialize)]
struct DataRefusal {
    ok: bool,
    error: &'static str,
    issues: Vec<DataIssue>,
}

#[derive(Serialize)]
struct DataStatus {
    ok: bool,
}

fn issue(code: &'static str, field: Option<&'static str>, message: &'static str) -> DataIssue {
    DataIssue { code, path: field.into_iter().collect(), message }
}
fn refusal(error: &'static str, issues: Vec<DataIssue>) -> BrowserAnswer {
    BrowserAnswer::serialized(400, &DataRefusal { ok: false, error, issues })
}
fn query_issues(query: &[(String, String)], list: bool, delete_history: bool) -> Vec<DataIssue> {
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
#[derive(Clone, Copy)]
enum HistoryField {
    RequiredText(usize),
    NullableText(usize),
    NullableFlag,
}
use HistoryField::{NullableFlag, NullableText, RequiredText};

const HISTORY_FIELDS: &[(&str, HistoryField)] = &[
    ("workspaceId", RequiredText(512)),
    ("url", RequiredText(16384)),
    ("title", NullableText(16384)),
    ("titleOnly", NullableFlag),
    ("origin", NullableText(32)),
];

fn body_issues(fields: Option<&RawFields>) -> Vec<DataIssue> {
    let Some(fields) = fields else {
        return vec![issue("invalid_type", None, "Expected an object.")];
    };
    let mut issues = vec![];
    for &(field, rule) in HISTORY_FIELDS {
        if let Some(raw) = fields.get(field) {
            if raw.get() == "null" && !matches!(rule, RequiredText(_)) {
                continue;
            }
            if let NullableFlag = rule {
                if !matches!(raw.get(), "true" | "false") {
                    issues.push(issue("invalid_type", Some(field), "Expected a boolean."));
                }
            } else if let RequiredText(max) | NullableText(max) = rule {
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
type WorkspaceFilter<'a> = &'a mut dyn FnMut(&Utf16String) -> bool;

pub fn history_route_in_scope(
    dir: &Path, method: &str, query: &[(String, String)], body: &[u8], visible: WorkspaceFilter<'_>,
) -> BrowserAnswer {
    let now = now_iso();
    if method == "POST" {
        return history_route_at(dir, method, query, body, &now);
    }
    history_query(dir, method, query, Some(visible))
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
        "POST" => {
            let text = String::from_utf8_lossy(body);
            let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
            let Ok(raw) = serde_json::from_str::<Box<RawValue>>(text) else {
                return BrowserAnswer::serialized(400, &HistoryProblem { ok: false, error: "invalid_json" });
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
                return BrowserAnswer::serialized(
                    400,
                    &HistoryProblem { ok: false, error: "workspace_id_and_url_required" },
                );
            }
            let title_only = fields.get("titleOnly").is_some_and(|v| v.get() == "true");
            let persisted = if title_only {
                field_utf(&fields, "title").is_some() && update_history_fields(data_dir, &fields)
            } else {
                record_history_fields(data_dir, &fields, now)
            };
            BrowserAnswer::serialized(200, &HistorySaved { ok: true, persisted })
        }
        _ => history_query(data_dir, method, query, None),
    }
}

fn history_query(
    data_dir: &Path,
    method: &str,
    query: &[(String, String)],
    scope: Option<WorkspaceFilter<'_>>,
) -> BrowserAnswer {
    match method {
        "OPTIONS" => BrowserAnswer::options("DELETE, GET, HEAD, OPTIONS, POST"),
        "HEAD" => {
            let mut a = history_query(data_dir, "GET", query, scope);
            a.body.clear();
            a
        }
        "GET" => {
            let issues = query_issues(query, true, false);
            if !issues.is_empty() {
                return refusal("browser_history_query_invalid", issues);
            }
            let input = json!(queries::BrowserListQuery::read(query));
            let entries = match scope {
                Some(visible) => data::list_history_in_scope(data_dir, &input, visible),
                None => list_history(data_dir, &input),
            };
            match entries {
                Some(entries) => BrowserAnswer::serialized(200, &HistoryList { ok: true, entries }),
                None => BrowserAnswer::serialized(500, &DataStatus { ok: false }),
            }
        }
        "DELETE" => {
            let issues = query_issues(query, false, true);
            if !issues.is_empty() {
                return refusal("browser_history_query_invalid", issues);
            }
            let input = json!(queries::HistoryRemoval::read(query));
            let ok = if let Some(visible) = scope {
                data::clear_in_scope(data_dir, HISTORY_FILE, &input, visible)
            } else if input.get("url").is_some() {
                remove_history(data_dir, &input)
            } else {
                clear_history(data_dir, &input)
            };
            BrowserAnswer::serialized(if ok { 200 } else { 500 }, &DataStatus { ok })
        }
        _ => BrowserAnswer::method_not_allowed(),
    }
}
