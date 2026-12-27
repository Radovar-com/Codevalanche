//! The phone route and project composer have different requests but share the stored summary.
use super::{
    read_contract::PATH,
    ATTACHMENT_BYTES, BATCH_BYTES, BATCH_COUNT, FILE_NAME_MAX, FILE_NAME_UTF16,
    IDENTIFIER_MAX, MIME_MAX, MISSING_FIELDS, ROOT_MAX, SUMMARY,
};
use crate::{
    http::{
        metadata::service::MetadataResponse,
        runs::{
            action_reply::{receipt, Field, Flag, Plain, Receipt, Writer},
            edge, CancelIssues,
        },
    },
    workspace::BodyState,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const CREATED: u16 = 201;
pub(in crate::http) enum Upload {}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Image,
    Document,
}

impl Field for Kind {
    fn schema() -> Value {
        json!({"type":"string","enum":[Self::Image, Self::Document]})
    }
}

receipt! {
    Summary<'a> {
        id: &'a str => "id",
        batch_id: &'a str => "batchId",
        file_name: &'a str => "fileName",
        mime_type: &'a str => "mimeType",
        size_bytes: u64 => "sizeBytes",
        kind: Kind => "kind",
    }
}

receipt! {
    Created<'a> {
        ok: Flag<true> => "ok",
        attachment: Summary<'a> => "attachment",
    }
}

receipt! {
    Refused<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
        optional {
            issues: CancelIssues<'a> => "issues",
        }
    }
}

receipt! {
    Coded<'a> {
        ok: Flag<false> => "ok",
        code: &'a str => "code",
        error: &'a str => "error",
    }
}

impl Receipt for Created<'_> { type Route = Upload; }
impl Plain for Created<'_> {}
impl Receipt for Refused<'_> { type Route = Upload; }
impl Plain for Refused<'_> {}
impl Receipt for Coded<'_> { type Route = Upload; }
impl Plain for Coded<'_> {}

fn send<T: Plain<Route = Upload>>(status: u16, body: T) -> MetadataResponse {
    let (status, value) = Writer::<Upload>::metadata(status, body);
    MetadataResponse::json(status, value)
}

pub(in crate::http::metadata) fn created(row: &Value) -> MetadataResponse {
    // upload constructs this summary from the freshly validated file, never
    // from a historical ledger row. Keep its kind (including SVG documents).
    match summary(row) {
        Some(attachment) => send(CREATED, Created { ok: Flag, attachment }),
        None => write_failed(),
    }
}

fn summary(row: &Value) -> Option<Summary<'_>> {
    Some(Summary {
        id: row["id"].as_str()?,
        batch_id: row["batchId"].as_str()?,
        file_name: row["fileName"].as_str()?,
        mime_type: row["mimeType"].as_str()?,
        size_bytes: row["sizeBytes"].as_u64()?,
        kind: Kind::deserialize(&row["kind"]).ok()?,
    })
}

pub(in crate::http::metadata) fn refused(status: u16, error: &str) -> MetadataResponse {
    send(status, Refused { ok: Flag, error, issues: None })
}

pub(in crate::http::metadata) fn write_failed() -> MetadataResponse {
    refused(500, "attachment_write_failed")
}

pub(in crate::http::metadata) fn coded(status: u16, code: &str, error: &str) -> MetadataResponse {
    send(status, Coded { ok: Flag, code, error })
}

pub(in crate::http::metadata) fn invalid_fields(rows: Vec<Value>) -> MetadataResponse {
    let rows = Value::Array(rows);
    send(400, Refused { ok: Flag, error: MISSING_FIELDS, issues: CancelIssues::from_edge(&rows) })
}

pub(in crate::http::metadata) fn invalid_body(body: &BodyState) -> MetadataResponse {
    let rejection = edge::object(body, true);
    let body = &rejection["body"];
    let error = body["error"].as_str().unwrap_or(edge::INVALID_REQUEST_BODY);
    let issues = body.get("issues").and_then(CancelIssues::from_edge);
    let (status, value) = Writer::<Upload>::metadata(400, Refused { ok: Flag, error, issues });
    MetadataResponse::plain_json(status, value)
}

pub(in crate::http) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "POST",
        "path": PATH,
        "action": "agent.run",
        "policy": {
            "request": {
                "source": "json",
                "trimmed": ["workspaceRoot", "batchId", "fileName", "mimeType"],
                "raw": ["contentBase64"], "optionalNullish": ["workspaceId"],
                "batchInputMax": IDENTIFIER_MAX, "allowUnknown": true
            },
            "response": {
                "status": CREATED,
                "attachment": (Created::schema()["properties"]["attachment"]["required"]),
                "kinds": (Kind::schema()["enum"]),
                "refusal": (Refused::schema()["required"])
            },
            "summary": SUMMARY,
            "errors": [MISSING_FIELDS, "invalid_attachment", "attachment_already_consumed"],
            "limits": {
                "workspaceRoot": {"value": ROOT_MAX, "unit": "unicodeScalars"},
                "workspaceId": {"value": IDENTIFIER_MAX, "unit": "unicodeScalars"},
                "batchId": {"value": BATCH_BYTES, "unit": "asciiBytes"},
                "fileName": {"value": FILE_NAME_MAX, "unit": "unicodeScalars"},
                "storedName": {"value": FILE_NAME_UTF16, "unit": "utf16"},
                "mimeType": {"value": MIME_MAX, "unit": "unicodeScalars"},
                "file": {"value": ATTACHMENT_BYTES, "unit": "bytes"},
                "count": {"value": BATCH_COUNT, "unit": "files"}
            },
            "deadlines": {"engine": {"value": null, "unit": "ms"}}
        }
    })
}

#[cfg(test)]
pub(in crate::http) fn verify_upload() {
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let mut op = (operation_contract().export)();
    tests::verify(&op["policy"]);
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["chatAttachments.upload"]);
}

#[cfg(test)]
mod tests;
