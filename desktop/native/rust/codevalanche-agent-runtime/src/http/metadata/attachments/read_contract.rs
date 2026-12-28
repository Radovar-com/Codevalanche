//! The GET with no identifiers reports limits. A scoped GET returns the file bytes.
use super::{ATTACHMENT_BYTES, BATCH_COUNT, IDENTIFIER_MAX, READ_FAILED};
use serde_json::{json, Value};

use crate::http::{
    metadata::service::MetadataResponse,
    routes::{listed_path, ROUTES},
    runs::{
        action_reply::{receipt, writers, AttachmentRead, Field, Flag, Plain, Receipt, Writer},
        CancelIssues,
    },
};

const OK: u16 = 200;
pub(super) const PATH: &str = listed_path(ROUTES, "/agent/chat-attachments");

receipt! {
    Limits {
        max_bytes: usize => "maxBytes",
        max_count: usize => "maxCount",
    }
}

receipt! {
    Available {
        ok: Flag<true> => "ok",
        limits: Limits => "limits",
    }
}

impl Receipt for Available {
    type Route = AttachmentRead;
}
impl Plain for Available {}

receipt! {
    Refused<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
    }
}
receipt! {
    StoreRefusal<'a> {
        ok: Flag<false> => "ok",
        code: &'a str => "code",
        error: &'a str => "error",
    }
}

// parse_strings supplies bounded code/path/message rows. Preserve an unknown
// historical issue verbatim instead of dropping the entire issues array.
#[derive(serde::Serialize)]
#[serde(untagged)]
pub(in crate::http) enum QueryIssues<'a> {
    Known(CancelIssues<'a>),
    Extension(&'a Value),
}

impl Field for QueryIssues<'_> {
    fn schema() -> Value {
        CancelIssues::schema()
    }
}

receipt! {
    InvalidQuery<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
        issues: QueryIssues<'a> => "issues",
    }
}
writers! { AttachmentRead {
    Refused: Plain,
    StoreRefusal: Plain,
    InvalidQuery: Plain,
} }

fn send<T: Plain<Route = AttachmentRead>>(status: u16, body: T) -> MetadataResponse {
    let (status, value) = Writer::<AttachmentRead>::metadata(status, body);
    MetadataResponse::json(status, value)
}

fn available() -> Available {
    Available {
        ok: Flag,
        limits: Limits { max_bytes: ATTACHMENT_BYTES, max_count: BATCH_COUNT },
    }
}

pub(in crate::http::metadata) fn limits() -> MetadataResponse {
    send(OK, available())
}

pub(in crate::http::metadata) fn refused(status: u16, error: &str) -> MetadataResponse {
    send(status, Refused { ok: Flag, error })
}

pub(in crate::http::metadata) fn coded(status: u16, code: &str, error: &str) -> MetadataResponse {
    send(status, StoreRefusal { ok: Flag, code, error })
}

pub(in crate::http::metadata) fn invalid(error: &str, rows: Vec<Value>) -> MetadataResponse {
    let raw = Value::Array(rows);
    let issues = CancelIssues::from_edge(&raw)
        .map(QueryIssues::Known)
        .unwrap_or(QueryIssues::Extension(&raw));
    send(400, InvalidQuery { ok: Flag, error, issues })
}

pub(in crate::http) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "GET",
        "path": PATH,
        "action": "agent.run",
        "policy": {
            "request": {
                "source": "query", "trim": true, "optional": true,
                "empty": "limits", "pair": "bytes"
            },
            "response": {
                "status": OK,
                "limits": (available().limits),
                "asset": "bytes", "refusal": (Refused::schema()["required"])
            },
            "query": ["workspaceId", "attachmentId"],
            "channels": ["limits", "bytes"],
            "errors": ["attachment_not_found", READ_FAILED],
            "limits": {
                "file": {"value": ATTACHMENT_BYTES, "unit": "bytes"},
                "count": {"value": BATCH_COUNT, "unit": "files"},
                "identifier": {"value": IDENTIFIER_MAX, "unit": "unicodeScalars"}
            },
            "deadlines": {"engine": {"value": null, "unit": "ms"}}
        }
    })
}

#[cfg(test)]
pub(in crate::http) fn verify_read() {
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let mut op = (operation_contract().export)();
    read_tests::verify(&op["policy"]["response"]);
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["chatAttachments.read"]);
}

#[cfg(test)]
#[path = "read_tests.rs"]
mod read_tests;
