//! HTTP presentation only. The catalog and the public error projection run before this writer.
use crate::Response;
use serde::{Deserialize, Serialize};
use serde_json::{json, Number, Value};

pub const BROWSE_OK: u16 = 200;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseListing {
    pub repo_id: String,
    pub publisher: String,
    pub name: String,
    pub downloads: Number,
    pub likes: Number,
    pub updated_at: Option<String>,
    pub staff_pick: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fresh: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    pub blurb: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub struct BrowseList {
    pub ok: bool,
    pub op: String,
    pub rows: Vec<BrowseListing>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseWeightPart {
    pub file: String,
    pub size_bytes: u64,
    pub sha256: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseAdapter {
    pub file: String,
    pub size_bytes: u64,
    pub sha256: Option<String>,
}

// An explicit null estimate differs from an option without a speed projection.
fn estimate<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<Option<u64>>, D::Error> {
    Option::<u64>::deserialize(input).map(Some)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseQuant {
    pub file: String,
    pub quant: String,
    pub size_bytes: u64,
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parts: Option<Vec<BrowseWeightPart>>,
    pub fit: String,
    pub recommended: bool,
    pub download_bytes: u64,
    #[serde(default, deserialize_with = "estimate", skip_serializing_if = "Option::is_none")]
    pub estimated_tok_per_sec: Option<Option<u64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed_tier: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseDetail {
    pub repo_id: String,
    pub publisher: String,
    pub name: String,
    pub downloads: Number,
    pub likes: Number,
    pub updated_at: Option<String>,
    pub staff_pick: bool,
    pub blurb: Option<String>,
    pub revision: Option<String>,
    pub license_id: Option<String>,
    pub license_link: Option<String>,
    pub architecture: Option<String>,
    pub architecture_runnable: bool,
    pub context_length: Option<i64>,
    pub parameters_label: Option<String>,
    pub capabilities: Vec<String>,
    pub quants: Vec<BrowseQuant>,
    pub mmproj_files: Vec<BrowseAdapter>,
    pub sharded_file_count: usize,
    pub readme_markdown: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub struct BrowseJob {
    pub status: String,
    pub percent: Option<Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resumable: Option<bool>,
    pub error: Option<String>,
    #[serde(flatten)]
    pub other: serde_json::Map<String, Value>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseState {
    pub file: String,
    pub tag: String,
    pub model_id: String,
    pub installed: bool,
    pub job: Option<BrowseJob>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseItem {
    pub ok: bool,
    pub op: String,
    pub detail: BrowseDetail,
    pub quant_states: Vec<BrowseState>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseIssue {
    pub code: String,
    pub area: String,
    pub message_key: String,
    pub retryable: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseFailure {
    pub ok: bool,
    pub error: String,
    pub error_info: BrowseIssue,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub op: Option<String>,
}

pub(super) fn reply(answer: Response) -> Response {
    let status = answer.status;
    let value = crate::json_compat::from_slice(&answer.body).and_then(|input| {
        let view = super::super::public_payload::safe(&input, Some(status));
        if status != BROWSE_OK {
            serde_json::from_value::<BrowseFailure>(view).map(|body| json!(body))
        } else if view["op"] == "detail" {
            serde_json::from_value::<BrowseItem>(view).map(|body| json!(body))
        } else {
            serde_json::from_value::<BrowseList>(view).map(|body| json!(body))
        }
    });
    match value {
        Ok(body) => Response::json(status, body),
        Err(_) => Response::json(502, json!(BrowseFailure {
            ok: false,
            error: "local_models_unavailable".into(),
            error_info: BrowseIssue {
                code: "local_models_unavailable".into(),
                area: "local-models".into(),
                message_key: "errors.localModels.unavailable".into(),
                retryable: true,
            },
            op: None,
        })),
    }
}
