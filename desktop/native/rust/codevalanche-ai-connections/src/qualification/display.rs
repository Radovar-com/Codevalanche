//! The read and refresh view receives only the completed public report. All owner evidence stays intact.
use crate::Response;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

const QUALIFICATION_OK: u16 = 200;
const QUALIFICATION_FAILED: u16 = 500;
type PublicFields = Map<String, Value>;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QualificationRow {
    pub cli_id: String,
    pub label: String,
    pub state: String,
    #[serde(flatten)]
    pub other: PublicFields,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QualificationDisplay {
    pub schema: String,
    pub platform: String,
    pub checked_at: String,
    pub clis: Vec<QualificationRow>,
    #[serde(flatten)]
    pub other: PublicFields,
}

#[derive(Serialize)]
pub struct QualificationReply {
    pub ok: bool,
    pub report: QualificationDisplay,
}

#[derive(Serialize)]
pub struct QualificationFailure {
    pub ok: bool,
    pub report: Option<QualificationDisplay>,
    pub error: String,
}

pub(super) fn reply(outcome: Result<Value, String>) -> Response {
    match outcome.and_then(|view| {
        serde_json::from_value::<QualificationDisplay>(view)
            .map_err(|_| "cli_qualification_unavailable".to_owned())
    }) {
        Ok(report) => Response::json(QUALIFICATION_OK, json!(QualificationReply { ok: true, report })),
        Err(error) => Response::json(QUALIFICATION_FAILED, json!(QualificationFailure {
            ok: false,
            report: None,
            error,
        })),
    }
}
