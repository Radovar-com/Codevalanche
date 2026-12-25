use super::{WorkspaceFilter, query_input, query_issues, refusal};
use crate::{BrowserAnswer, DOWNLOADS_FILE, DownloadEntry, clear_downloads, data, list_downloads};
use serde::Serialize;
use serde_json::json;
use std::path::Path;

#[derive(Serialize)]
struct DownloadsList {
    ok: bool,
    entries: Vec<DownloadEntry>,
}

/// Downloads supports listing and clearing only; the CDP engine records rows.
pub fn downloads_route(
    data_dir: &Path,
    method: &str,
    query: &[(String, String)],
    _body: &[u8],
) -> BrowserAnswer {
    downloads_answer(data_dir, method, query, None)
}

pub fn downloads_route_in_scope(
    dir: &Path, method: &str, query: &[(String, String)], _body: &[u8], visible: WorkspaceFilter<'_>,
) -> BrowserAnswer {
    downloads_answer(dir, method, query, Some(visible))
}

fn downloads_answer(
    data_dir: &Path, method: &str, query: &[(String, String)], scope: Option<WorkspaceFilter<'_>>,
) -> BrowserAnswer {
    match method {
        "OPTIONS" => BrowserAnswer::options(super::DOWNLOADS_ALLOW),
        "HEAD" => {
            let mut a = downloads_answer(data_dir, "GET", query, scope);
            a.body.clear();
            a
        }
        "GET" => {
            let issues = query_issues(query, true, false);
            if !issues.is_empty() {
                return refusal("browser_downloads_query_invalid", issues);
            }
            let input = query_input(query, true);
            let entries = match scope {
                Some(visible) => data::list_downloads_in_scope(data_dir, &input, visible),
                None => list_downloads(data_dir, &input),
            };
            match entries {
                Some(entries) => BrowserAnswer::serialized(200, &DownloadsList { ok: true, entries }),
                None => BrowserAnswer::json(500, &json!({"ok":false})),
            }
        }
        "DELETE" => {
            let issues = query_issues(query, false, false);
            if !issues.is_empty() {
                return refusal("browser_downloads_query_invalid", issues);
            }
            let input = query_input(query, false);
            let ok = match scope {
                Some(visible) => data::clear_in_scope(data_dir, DOWNLOADS_FILE, &input, visible),
                None => clear_downloads(data_dir, &input),
            };
            BrowserAnswer::json(if ok { 200 } else { 500 }, &json!({"ok":ok}))
        }
        _ => BrowserAnswer::method_not_allowed(),
    }
}
