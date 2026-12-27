use super::*;
use crate::{
    http::{
        metadata::{attachments::AttachmentError, service},
        response::AgentResponse,
        runs::action_reply::mutations::verify_message,
        AgentRequest, RequestLease,
    },
    workspace::BodyState,
    AgentContext, AgentResult,
};

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

// These four branches return before registry access. Store failures below
// enter the same GET error handler as a rejected or missing asset.
fn get(workspace: Option<&str>, cancelled: bool) -> AgentResponse {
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
    let mut request = AgentRequest {
        method: route.method.into(),
        path: route.path.into(),
        query: Default::default(),
        query_pairs: Vec::new(),
        headers: Default::default(),
        body: BodyState::Absent,
        cancelled: Default::default(),
    };
    if let Some(id) = workspace {
        request.query.insert("workspaceId".into(), id.into());
    }
    request.cancelled.store(cancelled, std::sync::atomic::Ordering::SeqCst);
    service::handle_attachment(&ctx, &request, &Lease).into()
}

fn samples() -> Vec<AgentResponse> {
    let store = |status, code, message: &'static str| {
        service::read_error_sample(AttachmentError::new(status, code, message)).into()
    };
    vec![
        get(None, false),
        get(Some("workspace"), false),
        get(Some(&"🙂".repeat(IDENTIFIER_MAX + 1)), false),
        get(None, true),
        store(409, "attachment_already_consumed", "A \u{2028} B"),
        store(404, "attachment_not_found", "Missing"),
        store(503, "parse_error", "private store diagnostic"),
    ]
}

pub(super) fn verify(policy: &Value) {
    let original = samples();
    let required = "workspaceId and attachmentId are required";
    let expected = [
        (200, json!({"ok":true,"limits":{"maxBytes":ATTACHMENT_BYTES,"maxCount":BATCH_COUNT}})),
        (400, json!({"ok":false,"error":required})),
        (400, json!({"ok":false,"error":required,"issues":[{
            "code":"too_big","path":["workspaceId"],
            "message":format!("Too big: expected string to have <={IDENTIFIER_MAX} characters")
        }]})),
        (403, json!({"ok":false,"error":"codevalanche_agent_run_caller_required"})),
        (400, json!({"ok":false,"code":"attachment_already_consumed","error":"A \u{2028} B"})),
        (404, json!({"ok":false,"code":"attachment_not_found","error":"Missing"})),
        (500, json!({"ok":false,"error":"attachment_read_failed"})),
    ];
    assert_eq!(original.len(), expected.len());
    assert_eq!(policy, &json!({
        "status":200, "limits":expected[0].1["limits"], "asset":"bytes", "refusal":["ok","error"]
    }));
    for (reply, (status, body)) in original.iter().zip(expected) {
        assert_eq!(reply.status, status);
        assert_eq!(reply.headers["content-type"], "application/json");
        assert_eq!(reply.headers["cache-control"], "no-store, max-age=0");
        assert_eq!(reply.body, serde_json::to_vec(&body).unwrap());
    }
    // Including both nested limit members and code/path/message of the issue.
    assert_eq!(verify_message("chatAttachments.read", samples, 22), 73);
}

#[test]
fn attachment_get_members_and_legacy_refusals() {
    verify(&(operation_contract().export)()["policy"]["response"]);
    assert_eq!(get(Some(" \u{feff} "), false).body, get(None, false).body);
    assert_eq!(get(Some(&"🙂".repeat(512)), false).body, get(Some("workspace"), false).body);
    let extra = json!({"code":"future","legacy":{"id":1}});
    let response = invalid("Old", vec![extra.clone()]);
    assert_eq!(response.body, serde_json::to_vec(&json!({"ok":false,"error":"Old","issues":[extra]})).unwrap());
}

#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "chatAttachments.read", &[samples], 73,
    );
}
