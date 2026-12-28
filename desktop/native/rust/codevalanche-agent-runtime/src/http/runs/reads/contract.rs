//! Public event route and local read limits for whole, cursor and paged reads.
use super::super::query::{BAD_DETAIL_JOURNAL, BAD_DETAIL_OFFSET, BAD_DETAIL_SEQ};
use super::{AFTER_HEAD, BAD_CURSOR, BAD_SIZE, LARGEST, MAX_BYTES, MAX_PAGE_SIZE, PAGE_VERSION, READ_ATTEMPT_MS, READ_SUCCESS};
use serde_json::{json, Value};

// The negotiated response extends the shared API type. Local writer schemas
// go in policy.response and are never added to the revision-2 fingerprint.
fn response_schema() -> Value {
    json!({
        "base": {"$type": "CodevalancheAgentApiResponse"},
        "type": "object",
        "properties": {"nativeTerminalOutcome": {"$type": "CodevalancheAgentNativeTerminalOutcome"}}
    })
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "GET",
        "path": "/api/codevalanche-desktop/agent/runs/{runId}/events",
        "action": "agent.run",
        "response": (response_schema()),
        "browser": {
            "params": {"runId": "id", "pageVersion": "?enum:1", "afterSeq": "?integer", "pageSize": "?integer", "projection": "?enum:control"},
            "payload": null,
            "requiredPayload": [],
            "query": ["pageVersion", "afterSeq", "pageSize", "projection"],
            "kind": "http"
        },
        "policy": {
            "response": {
                "envelope": (super::super::service::event_envelope::schema()),
                "pageResult": (super::events::page_schema()),
                "control": (super::events_control::schema())
            },
            "values": {
                "pageVersion": PAGE_VERSION, "successStatus": READ_SUCCESS,
                "stateArrays": ["permissionSnapshot", "effectivePermissions", "toolCalls", "planProposals", "evidence",
                    "claimWaivers", "externalDiffDecisions", "pendingApprovalIds", "degradedEvents"]
            },
            "errors": [BAD_CURSOR, BAD_SIZE, AFTER_HEAD, "invalid_agent_protocol_response"],
            "detailErrors": {"seq": BAD_DETAIL_SEQ, "offset": BAD_DETAIL_OFFSET, "journalLogId": BAD_DETAIL_JOURNAL},
            "limits": {
                "pageSize": {"value": MAX_PAGE_SIZE, "unit": "events"},
                "pageBytes": {"value": MAX_BYTES, "unit": "bytes"},
                "cursor": {"value": LARGEST, "unit": "sequence"}
            },
            "deadlines": {"engine": {"value": null, "unit": "ms"}, "clientAttempt": {"value": READ_ATTEMPT_MS, "unit": "ms"}}
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_events() {
    super::detail_contract::verify_detail();
    super::events_tests::verify();
    let empty = crate::kernel::empty_state();
    let arrays = (operation_contract().export)()["policy"]["values"]["stateArrays"].clone();
    let mut keys = std::collections::BTreeSet::new();
    for field in arrays.as_array().unwrap() {
        let name = field.as_str().unwrap();
        assert!(keys.insert(name));
        assert!(empty[name].is_array(), "{name}");
    }
    assert_eq!(keys.len(), empty.as_object().unwrap().values().filter(|v| v.is_array()).count());
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let mut op = (operation_contract().export)();
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["runs.events"]);
    let query = |size: usize| super::super::query::page(&[
        ("pageVersion".to_owned(), PAGE_VERSION.to_string()),
        ("pageSize".to_owned(), size.to_string()),
    ]);
    let detail = |seq: &str, offset: &str, journal: &str| super::super::query::detail(&[
        ("pageVersion".to_owned(), PAGE_VERSION.to_string()),
        ("seq".to_owned(), seq.to_owned()),
        ("offset".to_owned(), offset.to_owned()),
        ("journalLogId".to_owned(), journal.to_owned()),
    ]);
    assert_eq!(detail("0", "0", "j")["error"], BAD_DETAIL_SEQ);
    assert_eq!(detail("1", "-1", "j")["error"], BAD_DETAIL_OFFSET);
    assert_eq!(detail("1", "0", "")["error"], BAD_DETAIL_JOURNAL);
    assert_eq!(detail("1", "0", "j")["ok"], true);
    assert_eq!(query(MAX_PAGE_SIZE)["pageSize"], MAX_PAGE_SIZE);
    assert_eq!(query(MAX_PAGE_SIZE + 1), "size_invalid");
    assert_eq!(super::page("r", &[], 0, MAX_PAGE_SIZE).unwrap()["page"]["v"], PAGE_VERSION);
    assert_eq!(super::page("r", &[], 0, MAX_PAGE_SIZE + 1).unwrap()["error"], BAD_SIZE);
    assert_eq!(super::page("r", &[], LARGEST + 1, 1).unwrap()["error"], BAD_CURSOR);
    assert_eq!(super::page("r", &[], 1, 1).unwrap()["error"], AFTER_HEAD);
}
