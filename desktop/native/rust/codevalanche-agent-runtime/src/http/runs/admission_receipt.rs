//! `POST /agent/admissions/receipt`: whether a start with this admission key
//! already became a run, for a caller that lost the start's reply. Ported from
//! the retained route (`admissions/receipt/route.ts` + `admissions/_receipt.ts`).
use super::{
    authorized_root,
    service::{reply, RunsService},
};
use crate::{
    http::{response::AgentResponse, AgentRequest, RequestLease},
    projection::text,
    runtime::admission_identity,
    workspace::BodyState,
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const RECEIPT_PATH: &str = "/api/codevalanche-desktop/agent/admissions/receipt";

/// `deriveWorkspaceConversationId`.
pub fn derive_conversation_id(workspace_id: &str, idempotency_key: &str) -> String {
    let digest = format!(
        "{:x}",
        Sha256::digest(format!("{workspace_id}\0{}", crate::projection::js_trim(idempotency_key)).as_bytes())
    );
    format!("cwc_idem_{}", &digest[..48])
}

fn kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}
fn type_issue(path: Value, expected: &str, got: Option<&Value>) -> Value {
    let received = got.map(kind).unwrap_or("undefined");
    json!({"code":"invalid_type","path":path,"message":format!("Invalid input: expected {expected}, received {received}")})
}
fn pattern(value: &str, re: &str) -> bool {
    regex::Regex::new(re).unwrap().is_match(value)
}

/// `AdmissionReceiptBodySchema` through `parseRouteInput`: the issues zod 4
/// reports, in field order.
pub fn parse_body(body: &Value) -> Result<(String, String, Option<String>), Vec<Value>> {
    let Some(object) = body.as_object() else {
        return Err(vec![type_issue(json!([]), "object", Some(body))]);
    };
    let mut issues = vec![];
    match object.get("admissionKey") {
        Some(Value::String(s)) if pattern(s, "^[A-Za-z0-9_-]{1,128}$") => {}
        Some(Value::String(_)) => issues.push(json!({"code":"invalid_format","path":["admissionKey"],"message":"Invalid string: must match pattern /^[A-Za-z0-9_-]{1,128}$/"})),
        other => issues.push(type_issue(json!(["admissionKey"]), "string", other)),
    }
    match object.get("workspaceRoot") {
        Some(Value::String(s)) if s.chars().count() > 1024 => issues.push(json!({"code":"too_big","path":["workspaceRoot"],"message":"Too big: expected string to have <=1024 characters"})),
        Some(Value::String(s)) if crate::projection::js_trim(s).is_empty() => issues.push(json!({"code":"custom","path":["workspaceRoot"],"message":"Invalid input"})),
        Some(Value::String(_)) => {}
        other => issues.push(type_issue(json!(["workspaceRoot"]), "string", other)),
    }
    match object.get("conversationId") {
        Some(Value::Null) => {}
        Some(Value::String(s)) if pattern(s, "^[A-Za-z0-9:_./-]{1,256}$") => {}
        Some(Value::String(_)) => issues.push(json!({"code":"invalid_format","path":["conversationId"],"message":"Invalid string: must match pattern /^[A-Za-z0-9:_./-]{1,256}$/"})),
        other => issues.push(type_issue(json!(["conversationId"]), "string", other)),
    }
    if !issues.is_empty() {
        return Err(issues);
    }
    Ok((
        text(&object["admissionKey"]).to_owned(),
        text(&object["workspaceRoot"]).to_owned(),
        object["conversationId"].as_str().map(str::to_owned),
    ))
}

/// `findCodevalancheDesktopAdmissionReceipt` over the runs' starting events,
/// in journal order; the first match wins.
pub fn find_receipt<'a>(
    starts: impl IntoIterator<Item = (&'a str, &'a Value)>,
    admission_key: &str,
    workspace_id: &str,
    workspace_root: &str,
    conversation_id: Option<&str>,
    actor_id: &str,
) -> Option<String> {
    let root_ref = format!("local:{workspace_root}");
    let conversations: Vec<Option<String>> = match conversation_id {
        Some(id) => vec![Some(id.to_owned())],
        None if admission_key.starts_with("recovery-") => vec![None],
        None => vec![
            None,
            Some(derive_conversation_id(workspace_id, &format!("run-start:{admission_key}"))),
        ],
    };
    let scopes: Vec<(Option<String>, String)> = conversations
        .into_iter()
        .map(|conversation| {
            let action = json!({"admissionKey":admission_key,"workspace":{"id":workspace_id,"rootRef":root_ref,"conversationId":conversation}});
            let identity = admission_identity("", &action);
            (conversation, identity)
        })
        .collect();
    for (run_id, event) in starts {
        if event["kind"] != "run.started" {
            continue;
        }
        let start = &event["payload"];
        let started_in = start["workspace"]["conversationId"].as_str();
        if start["actor"]["id"] != actor_id
            || start["workspace"]["id"] != workspace_id
            || start["workspace"]["rootRef"] != root_ref.as_str()
            || !scopes.iter().any(|(conversation, identity)| {
                (start["admissionRequestId"] == identity.as_str() || start["sendAdmissionKey"] == admission_key)
                    && started_in == conversation.as_deref()
            })
        {
            continue;
        }
        return Some(run_id.to_owned());
    }
    None
}

impl RunsService {
    pub(super) fn dispatch_receipt(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: &dyn RequestLease,
    ) -> Option<AgentResponse> {
        if request.path != RECEIPT_PATH {
            return None;
        }
        let route = crate::http::routes::route_for(&request.path)?;
        if request.method == "OPTIONS" {
            let mut response = AgentResponse { status: 204, headers: Default::default(), body: vec![] };
            response.headers.insert("allow".into(), route.definition.allowed_methods().join(", "));
            return Some(response);
        }
        if route.definition.action(&request.method).is_none() {
            return Some(AgentResponse { status: 405, headers: Default::default(), body: vec![] });
        }
        if authorized_root::browser_policy(request) {
            return None;
        }
        Some(match self.receipt(ctx, request, lease) {
            Ok(response) => response,
            Err(error) => reply(500, json!({"ok":false,"error":error.message}), true),
        })
    }

    fn receipt(&self, ctx: &AgentContext, request: &AgentRequest, lease: &dyn RequestLease) -> AgentResult<AgentResponse> {
        lease.assert_current()?;
        // `await req.json().catch(() => null)`.
        let body = match &request.body {
            BodyState::Json(value) => value.clone(),
            _ => Value::Null,
        };
        let (admission_key, workspace_root, conversation_id) = match parse_body(&body) {
            Ok(parsed) => parsed,
            Err(issues) => {
                let issues: Vec<Value> = issues.into_iter().take(20).collect();
                return Ok(reply(400, json!({"ok":false,"error":"admission_scope_invalid","issues":issues}), true));
            }
        };
        // The project the start was made in, when the caller names it: on a
        // folder several projects share, the receipt is looked up in THAT
        // project only (ui-1141). Absent keeps the root-only answer.
        let workspace_id = match body.get("workspaceId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) if pattern(id, "^[A-Za-z0-9_.-]{1,128}$") => Some(id.as_str()),
            Some(_) => {
                let issue = json!({"code":"invalid_format","path":["workspaceId"],"message":"Invalid string: must match pattern /^[A-Za-z0-9_.-]{1,128}$/"});
                return Ok(reply(400, json!({"ok":false,"error":"admission_scope_invalid","issues":[issue]}), true));
            }
        };
        let registered = match authorized_root::resolve(ctx, &workspace_root, workspace_id, lease) {
            Ok(registered) => registered,
            Err(error) => return Ok(reply(403, json!({"ok":false,"error":error}), true)),
        };
        let actor = ctx.projects.owner_id.as_str();
        if actor.is_empty() {
            return Ok(reply(403, json!({"ok":false,"error":"codevalanche_agent_run_caller_required"}), true));
        }
        let store = &self.runtime.store;
        let mut starts = vec![];
        // 28 Nov 2026: only the ids are needed here; no projection is copied.
        for id in store.listed_run_ids()? {
            if let Some(window) = store.read_window_for_wire(&id, 0, 1)? {
                if let Some(first) = window.events.into_iter().next() {
                    let start = &first.value["payload"];
                    let binding = &start["nativeRunBinding"];
                    let legacy = start.get("sendAdmissionKey").is_none();
                    let tenant_matches = binding["tenantId"] == ctx.projects.tenant_id || (legacy && binding["tenantId"].is_null());
                    let user_matches = binding["userId"] == actor || (legacy && binding["userId"].is_null());
                    if tenant_matches && user_matches {
                        starts.push((id, first.value));
                    }
                }
            }
        }
        let run_id = find_receipt(
            starts.iter().map(|(id, event)| (id.as_str(), event)),
            &admission_key,
            &registered.workspace_id,
            &registered.workspace_root,
            conversation_id.as_deref(),
            actor,
        );
        lease.assert_current()?;
        let mut response = json!({
            "ok": true,
            "admissionKey": admission_key,
            "workspaceRoot": workspace_root,
            "conversationId": conversation_id,
            "status": if run_id.is_some() { "accepted" } else { "not_found" },
            "runId": run_id,
        });
        if let Some(incident_id) = starts.iter()
            .find(|(id, _)| Some(id.as_str()) == run_id.as_deref())
            .and_then(|(_, event)| crate::runtime::turn_start_trace::incident_id(&event["payload"]["incidentId"]))
        {
            response["incidentId"] = json!(incident_id);
        }
        if let Some((id,_)) = starts.iter().find(|(id,e)|Some(id.as_str()) == run_id.as_deref() && e["payload"].get("sendAdmissionKey").is_some()) {
            if let Some(receipt) = self.runtime.send_receipt(ctx,id)? {
                response["status"] = json!(if receipt["received"] == true {"accepted"} else {"pending"});
                response.as_object_mut().unwrap().extend(receipt.as_object().unwrap().clone());
            }
        }
        Ok(reply(200, response, true))
    }
}
