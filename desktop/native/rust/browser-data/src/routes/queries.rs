//! The wire's query strings are checked before trimming or converting numbers.
use super::{first, trim};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserListQuery {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<i64>,
}

fn text(query: &[(String, String)], name: &str) -> Option<String> {
    first(query, name).map(trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

impl BrowserListQuery {
    pub(super) fn read(query: &[(String, String)]) -> Self {
        Self {
            workspace_id: text(query, "workspaceId"),
            limit: first(query, "limit").and_then(|s| s.parse().ok()).filter(|n| *n > 0),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRemoval {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl HistoryRemoval {
    pub(super) fn read(query: &[(String, String)]) -> Self {
        Self { workspace_id: text(query, "workspaceId"), url: text(query, "url") }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRemoval {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

impl DownloadRemoval {
    pub(super) fn read(query: &[(String, String)]) -> Self {
        Self { workspace_id: text(query, "workspaceId") }
    }
}
