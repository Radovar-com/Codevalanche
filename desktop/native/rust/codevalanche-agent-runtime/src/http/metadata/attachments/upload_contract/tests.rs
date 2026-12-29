use super::*;
use crate::{
    http::{
        metadata::{attachments::AttachmentError, service},
        response::AgentResponse,
        runs::{action_reply::mutations::verify_message, probe_plain},
        AgentRequest, RequestLease,
    },
    AgentContext, AgentError, AgentResult,
};
use std::sync::atomic::{AtomicBool, Ordering};

// Let the parser run. Even a valid form stops at the resolver's first lease
// check, before listing projects. No workspace or attachment is opened.
struct Once(AtomicBool);

impl RequestLease for Once {
    fn assert_current(&self) -> AgentResult<()> {
        if self.0.swap(true, Ordering::SeqCst) {
            return Err(AgentError::new(403, "expired", "expired"));
        }
        Ok(())
    }
}

fn post(body: BodyState, cancelled: bool) -> AgentResponse {
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: Default::default(),
            profile_dir: Default::default(),
            home_dir: Default::default(),
            tenant_id: "fixture".into(),
            owner_id: "fixture".into(),
            now: String::new(),
            authorization: None,
        },
        request_id: "req_1".into(),
        now: String::new(),
    };
    let route = operation_contract();
    let request = AgentRequest {
        method: route.method.into(),
        path: route.path.into(),
        query: Default::default(),
        query_pairs: Vec::new(),
        headers: Default::default(),
        body,
        cancelled: Default::default(),
    };
    request.cancelled.store(cancelled, Ordering::SeqCst);
    service::handle_attachment(&ctx, &request, &Once(AtomicBool::new(false))).into()
}

fn form() -> Value {
    json!({
        "workspaceRoot":" folder ", "batchId":"batch", "fileName":"photo.png",
        "mimeType":"image/png", "contentBase64":" ", "workspaceId":null, "extra":true
    })
}

fn image() -> Value {
    json!({"id":"first","batchId":"batch","fileName":"a\u{2028}🙂.png",
        "mimeType":"image/png","sizeBytes":17,"kind":"image"})
}

fn document() -> Value {
    json!({"id":"second","batchId":"other","fileName":"drawing.svg",
        "mimeType":"image/svg+xml","sizeBytes":ATTACHMENT_BYTES,"kind":"document"})
}

fn samples() -> Vec<AgentResponse> {
    let store = |status, code, message: &'static str| {
        service::upload_result(Err(AttachmentError::new(status, code, message))).into()
    };
    let mut invalid = form();
    invalid["fileName"] = json!(" \u{feff} ");
    vec![
        service::upload_result(Ok(image())).into(),
        service::upload_result(Ok(document())).into(),
        post(BodyState::Malformed, false),
        post(BodyState::Json(Value::Null), false),
        post(BodyState::Absent, false),
        post(BodyState::Json(invalid), false),
        post(BodyState::Malformed, true),
        post(BodyState::Json(form()), false),
        write_failed().into(),
        store(409, "invalid_attachment", "Rejected"),
        store(400, "attachment_not_found", "Missing"),
        store(400, "attachment_already_consumed", "Used"),
        store(500, "attachment_not_found", "Write \u{2028} failed"),
    ]
}

fn missing_fields() -> Value {
    let issues: Vec<_> = ["workspaceRoot", "batchId", "fileName", "mimeType", "contentBase64"]
        .into_iter()
        .map(|field| json!({
            "code":"invalid_type","path":[field],
            "message":"Invalid input: expected string, received undefined"
        }))
        .collect();
    json!({"ok":false,"error":"missing_attachment_fields","issues":issues})
}

pub(super) fn verify(policy: &Value) {
    assert_eq!(policy["response"], json!({
        "status":201, "attachment":SUMMARY, "kinds":["image","document"], "refusal":["ok","error"]
    }));
    assert_eq!(policy["summary"], policy["response"]["attachment"]);
    let expected = [
        (201, true, json!({"ok":true,"attachment":image()})),
        (201, true, json!({"ok":true,"attachment":document()})),
        (400, false, json!({"ok":false,"error":"Invalid request body","issues":[{
            "code":"invalid_json","path":[],"message":"Request body is not valid JSON."
        }]})),
        (400, false, json!({"ok":false,"error":"Invalid request body"})),
        (400, true, missing_fields()),
        (400, true, json!({"ok":false,"error":"missing_attachment_fields","issues":[{
            "code":"too_small","path":["fileName"],
            "message":"Too small: expected string to have >=1 characters"
        }]})),
        (403, true, json!({"ok":false,"error":"codevalanche_agent_run_caller_required"})),
        (403, true, json!({"ok":false,"error":"workspace_root_not_authorized"})),
        (500, true, json!({"ok":false,"error":"attachment_write_failed"})),
        (400, true, json!({"ok":false,"code":"invalid_attachment","error":"Rejected"})),
        (404, true, json!({"ok":false,"code":"attachment_not_found","error":"Missing"})),
        (409, true, json!({"ok":false,"code":"attachment_already_consumed","error":"Used"})),
        (500, true, json!({"ok":false,"error":"Write \u{2028} failed"})),
    ];
    let (responses, shapes, keys) = probe_plain(samples, None);
    assert_eq!(responses.len(), expected.len());
    let writes = [8, 8, 6, 2, 18, 6, 2, 2, 2, 3, 3, 3, 2];
    for (i, (reply, (status, cache, body))) in responses.iter().zip(expected).enumerate() {
        assert_eq!(reply.status, status, "status {i}");
        assert_eq!(reply.headers["content-type"], "application/json");
        assert_eq!(reply.headers.len(), if cache { 2 } else { 1 });
        if cache {
            assert_eq!(reply.headers["cache-control"], "no-store, max-age=0");
        }
        assert_eq!(reply.body, serde_json::to_vec(&body).unwrap(), "body {i}");
        assert_eq!(keys.iter().filter(|(index, _)| *index == i).count(), writes[i]);
        if status == 201 {
            let summary = &shapes[i]["properties"]["attachment"];
            assert_eq!(summary["required"], policy["response"]["attachment"]);
            assert_eq!(summary["properties"]["kind"]["enum"], policy["response"]["kinds"]);
        } else {
            assert_eq!(shapes[i]["properties"]["ok"]["const"], false);
        }
    }
    assert_eq!(verify_message("chatAttachments.upload", samples, 65), 208);
}

#[test]
fn attachment_post_writer_preserves_wire_and_refusals() {
    verify_upload();
    for non_object in [json!([]), json!(""), json!(0), json!(false)] {
        let reply = post(BodyState::Json(non_object), false);
        assert_eq!(reply.status, 400);
        assert_eq!(reply.headers.len(), 1);
        assert_eq!(reply.body.as_slice(), br#"{"ok":false,"error":"Invalid request body"}"#);
    }
    let failure = AttachmentError::new(503, "attachment_already_consumed", "Busy");
    let reply = service::upload_result(Err(failure));
    assert_eq!(reply.status, 500);
    assert_eq!(reply.body.as_slice(), br#"{"ok":false,"error":"Busy"}"#);
}

#[test]
fn attachment_post_counts_scalars_before_store_validation() {
    let mut input = form();
    input.as_object_mut().unwrap().remove("workspaceId");
    input["batchId"] = json!(format!(" {} ", "🙂".repeat(IDENTIFIER_MAX)));
    // Exactly 512 scalars reaches the resolver. The later ASCII store limit
    // must not be used by the string parser.
    assert_eq!(post(BodyState::Json(input.clone()), false).status, 403);
    input["batchId"] = json!("🙂".repeat(IDENTIFIER_MAX + 1));
    input["contentBase64"] = json!("");
    let reply = post(BodyState::Json(input), false);
    assert_eq!(reply.status, 400);
    assert_eq!(reply.headers["cache-control"], "no-store, max-age=0");
    assert_eq!(serde_json::from_slice::<Value>(&reply.body).unwrap(), json!({
        "ok":false,"error":"missing_attachment_fields","issues":[
            {"code":"too_big","path":["batchId"],
                "message":"Too big: expected string to have <=512 characters"},
            {"code":"too_small","path":["contentBase64"],
                "message":"Too small: expected string to have >=1 characters"}
        ]
    }));
}

#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "chatAttachments.upload", &[samples], 208,
    );
}
