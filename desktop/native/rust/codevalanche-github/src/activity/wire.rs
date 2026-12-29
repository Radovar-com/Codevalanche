//! The open request of a branch, with the exact fields Activity shows. GitHub
//! and GitLab both answer through these, so the screen reads one shape.
use serde::Serialize;
use serde_json::Value;

/// A whole number, zero or more, copied as the provider wrote it.
pub type Count = Value;

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConflictState {
    Conflicting,
    Mergeable,
    Unknown,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CommentKind {
    Issue,
    Review,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ForgeProvider {
    Gitlab,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeRepository {
    pub owner: String,
    pub repository: String,
    pub remote: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<ForgeProvider>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forge_origin: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeCheck {
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeComment {
    pub id: Count,
    pub kind: CommentKind,
    pub author: String,
    pub body: String,
    pub url: Option<String>,
    pub created_at: Option<String>,
    pub path: Option<String>,
    pub line: Option<Count>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeRequest {
    pub number: Count,
    pub title: String,
    pub url: String,
    pub state: String,
    pub draft: bool,
    pub author: String,
    pub base_branch: String,
    pub head_branch: String,
    pub head_sha: String,
    pub conflict_state: ConflictState,
    pub checks: Vec<ForgeCheck>,
    pub comments: Vec<ForgeComment>,
    pub comment_count: Count,
    pub review_comment_count: Count,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_reviewers: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_comments_incomplete: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_blocked: Option<bool>,
}

/// `reason` says why nothing can be read. Without one, a missing request means
/// that the branch has none open.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeAnswer {
    pub available: bool,
    pub reason: Option<String>,
    pub repository: Option<ForgeRepository>,
    pub pull_request: Option<ForgeRequest>,
}
