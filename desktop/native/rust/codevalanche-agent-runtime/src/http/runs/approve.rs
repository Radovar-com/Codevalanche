//! Conversation approval decisions over the admitted run service.
use super::{
    action_routes::APPROVE,
    service::{api_error, encoded, reply, RunsService},
};
use crate::{
    http::response::AgentResponse,
    kernel::WireProjection,
    runtime::{
        command_receipts::{IN_FLIGHT_WAIT, RECEIPT_LIMIT, RECEIPT_TTL},
        controls::{
            APPROVAL_NOT_PENDING, APPROVAL_SCOPE_MISMATCH, NATIVE_REPLY_WAIT,
            NATIVE_APPROVAL_EXPIRED, NATIVE_APPROVAL_EXPIRED_MESSAGE, NATIVE_APPROVAL_NOT_DELIVERED,
        },
        tool_approvals::ToolDecision,
    },
    AgentContext, AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::sync::LazyLock;

const INVALID: &str = "native_approval_input_invalid";
const CLOSED_REQUEST_ERRORS: [&str; 3] = [
    APPROVAL_NOT_PENDING, NATIVE_APPROVAL_EXPIRED, NATIVE_APPROVAL_NOT_DELIVERED,
];
use crate::runtime::TERMINAL_ERROR_PREFIX as TERMINAL_PREFIX;
const ID_MAX_UNITS: usize = 512;
const REASON_MAX_SCALARS: usize = 1000;

// ECMAScript trim includes BOM and excludes NEL. Rust and JS give \s
// different meanings, so both clients consume this exact character class.
static APPROVAL_PATTERN: LazyLock<String> = LazyLock::new(|| {
    let edge = r"[^\x00-\x20\x7f\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]";
    format!(r"^{edge}(?:[^\x00-\x1f\x7f]*{edge})?$")
});
static APPROVAL_ID: LazyLock<Result<regex::Regex, regex::Error>> =
    LazyLock::new(|| regex::Regex::new(&APPROVAL_PATTERN));

macro_rules! vocabulary {
    ($name:ident { $($variant:ident => $wire:literal),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        pub(super) enum $name { $($variant),+ }

        impl $name {
            const ALL: &'static [Self] = &[$(Self::$variant),+];

            pub(super) fn read(value: &Value) -> Option<Self> {
                match value.as_str()? {
                    $($wire => Some(Self::$variant),)+
                    _ => None,
                }
            }

            fn wire(self) -> &'static str {
                match self { $(Self::$variant => $wire),+ }
            }
        }
    };
}

vocabulary!(ApprovalScope {
    Write => "fs.write",
    Remote => "remote.execute",
    Terminal => "terminal.exec",
    Network => "network",
    Plugin => "plugin.execute",
});

vocabulary!(ApprovalGrant {
    Auto => "auto",
    Batch => "batch",
    Deny => "deny",
});

impl ApprovalGrant {
    fn decision(self) -> &'static str {
        ToolDecision::from_grant(self.wire()).as_str()
    }
}

const ID: &str = "approvalId";
const SCOPE: &str = "scope";
const GRANT: &str = "grant";
const BATCHED: &str = "batched";
const REASON: &str = "reason";
const PROMPT: &str = "resumePrompt";
const REFERENCE: &str = "expectedRequestEventRef";
const REVISION: &str = "expectedRequestRevision";
const REQUIRED: [&str; 3] = [ID, SCOPE, GRANT];
const OK: &str = "ok";
const REQUEST_ID: &str = "requestId";
const RUN_ID: &str = "runId";
const ERROR: &str = "error";
const CODE: &str = "code";
const DELIVERED: &str = "delivered";
const RESUMED: &str = "resumed";
const NEXT_RUN_ID: &str = "nextRunId";

/// Retain invalid legacy fields verbatim. In particular, a supplied null
/// reference is never equivalent to omitting the occurrence check.
enum Supplied<'a, T> {
    Absent,
    Typed(T),
    Legacy(&'a Value),
}

impl<'a, T: serde::Serialize> Supplied<'a, T> {
    fn read(value: Option<&'a Value>, parse: impl FnOnce(&'a Value) -> Option<T>) -> Self {
        match value {
            None => Self::Absent,
            Some(raw) => parse(raw).map_or(Self::Legacy(raw), Self::Typed),
        }
    }

    fn put(&self, action: &mut Value, key: &str) {
        match self {
            Self::Absent => {}
            Self::Typed(field) => action[key] = json!(field),
            Self::Legacy(raw) => action[key] = (*raw).clone(),
        }
    }
}

struct ApproveRequest<'a> {
    approval_id: &'a str,
    scope: ApprovalScope,
    grant: ApprovalGrant,
    reason: Option<&'a str>,
    resume_prompt: Supplied<'a, &'a str>,
    event_ref: Supplied<'a, &'a str>,
    revision: Supplied<'a, u64>,
}

impl<'a> ApproveRequest<'a> {
    fn read(body: &'a Value) -> Option<Self> {
        let object = body.as_object()?;
        let approval_id = object.get(ID)?.as_str()?;
        if approval_id.encode_utf16().count() > ID_MAX_UNITS || !APPROVAL_ID.as_ref().ok()?.is_match(approval_id) {
            return None;
        }
        Some(Self {
            approval_id,
            scope: ApprovalScope::read(object.get(SCOPE)?)?,
            grant: ApprovalGrant::read(object.get(GRANT)?)?,
            reason: object.get(REASON).and_then(Value::as_str),
            resume_prompt: Supplied::read(object.get(PROMPT), Value::as_str),
            event_ref: Supplied::read(object.get(REFERENCE), Value::as_str),
            revision: Supplied::read(object.get(REVISION), Value::as_u64),
        })
    }

    fn decision(&self) -> Value {
        let mut action = json!({
            "ok": true, (ID): self.approval_id, (SCOPE): self.scope.wire(),
            (GRANT): self.grant.wire(), "decision": self.grant.decision()
        });
        self.event_ref.put(&mut action, REFERENCE);
        self.revision.put(&mut action, REVISION);
        action
    }

    /// The stored answer uses the existing internal action shape. Never
    /// forward client-supplied policy fields or use batched to choose a grant.
    fn action(&self) -> Value {
        let mut action = self.decision();
        action["action"] = json!("grant_approval");
        action[BATCHED] = json!(self.grant == ApprovalGrant::Batch);
        if let Some(reason) = self.reason {
            action[REASON] = json!(reason.chars().take(REASON_MAX_SCALARS).collect::<String>());
        }
        action[PROMPT] = Value::Null;
        self.resume_prompt.put(&mut action, PROMPT);
        action
    }
}

pub(super) fn decision(body: &Value) -> Value {
    ApproveRequest::read(body).map_or_else(invalid_input, |request| request.decision())
}

fn invalid_input() -> Value {
    json!({(OK):false, (ERROR):INVALID})
}

enum ApprovalFailure {
    InvalidInput,
    Native { status: u16, error: AgentError },
    Owner { status: u16, error: AgentError },
}

impl ApprovalFailure {
    fn from_owner(mut error: AgentError) -> Self {
        let canonical = match error.code.as_str() {
            "approval_not_pending" => Some(APPROVAL_NOT_PENDING),
            "approval_scope_mismatch" => Some(APPROVAL_SCOPE_MISMATCH),
            _ => None,
        };
        if let Some(code) = canonical {
            error.code = code.into();
            error.message = code.into();
        }
        let status = match error.code.as_str() {
            APPROVAL_SCOPE_MISMATCH => 400,
            code if CLOSED_REQUEST_ERRORS.contains(&code) => 409,
            code if code.starts_with(TERMINAL_PREFIX) => 409,
            _ => 200,
        };
        if error.code.starts_with("native_approval_") {
            Self::Native { status, error }
        } else {
            Self::Owner { status, error }
        }
    }

    fn respond(self, ctx: &AgentContext, id: &str) -> AgentResponse {
        match self {
            Self::InvalidInput => reply(400, invalid_input(), false),
            Self::Owner { status, error } => api_error(status, ctx, id, error, false),
            Self::Native { status, error } => {
                let mut value = json!({(OK):false, (CODE):error.code, (ERROR):error.message});
                if let Some(Value::Object(details)) = error.details {
                    for (key, field) in details {
                        value[&key] = field;
                    }
                }
                reply(status, value, false)
            }
        }
    }
}

enum ApproveResponse<'a> {
    Recorded(&'a WireProjection),
    Resumed(String),
    Refused(ApprovalFailure),
}

impl ApproveResponse<'_> {
    fn respond(self, ctx: &AgentContext, id: &str) -> AgentResult<AgentResponse> {
        match self {
            Self::Recorded(state) => encoded(
                200, json!({(REQUEST_ID):ctx.request_id, (OK):true, (RUN_ID):id}),
                Some(state), &[], false,
            ),
            Self::Resumed(next) => Ok(reply(200, json!({
                (OK):true, (RUN_ID):id, (DELIVERED):false, (RESUMED):true, (NEXT_RUN_ID):next
            }), false)),
            Self::Refused(failure) => Ok(failure.respond(ctx, id)),
        }
    }
}

impl RunsService {
    pub(super) fn post_approve(
        &self,
        ctx: &AgentContext,
        id: &str,
        body: &Value,
    ) -> AgentResult<Option<AgentResponse>> {
        let Some(request) = ApproveRequest::read(body) else {
            return ApproveResponse::Refused(ApprovalFailure::InvalidInput).respond(ctx, id).map(Some);
        };
        match self.runtime.api_action(ctx, id, &request.action()) {
            Ok(state) => ApproveResponse::Recorded(&state).respond(ctx, id).map(Some),
            Err(mut error) => {
                if error.code.starts_with(TERMINAL_PREFIX) && self.asked_natively(id, request.approval_id) {
                    error = AgentError::new(409, NATIVE_APPROVAL_EXPIRED, NATIVE_APPROVAL_EXPIRED_MESSAGE);
                }
                if matches!(error.code.as_str(), NATIVE_APPROVAL_EXPIRED | NATIVE_APPROVAL_NOT_DELIVERED) {
                    let denied = request.grant == ApprovalGrant::Deny;
                    let recorded = error.code == NATIVE_APPROVAL_NOT_DELIVERED;
                    if let Some(next) = self.resume_after_unwaited_approval(ctx, id, body, denied, recorded) {
                        return ApproveResponse::Resumed(next).respond(ctx, id).map(Some);
                    }
                }
                ApproveResponse::Refused(ApprovalFailure::from_owner(error)).respond(ctx, id).map(Some)
            }
        }
    }
}

fn response_schema() -> Value {
    let fields = json!({
        (OK):{"type":"boolean"}, (REQUEST_ID):{"type":"string"},
        (RUN_ID):{"type":"string","minLength":1},
        "state":{"type":"object","properties":{
            (RUN_ID):{"type":"string"}, "status":{"type":"string","minLength":1}
        },"required":["status"],"additionalProperties":{}},
        (ERROR):{"type":"string"}, (CODE):{"type":"string"},
        "decided":{"type":"boolean"}, (DELIVERED):{"type":"boolean"},
        (RESUMED):{"type":"boolean"}, (NEXT_RUN_ID):{"type":"string","minLength":1}
    });
    let branch = |ok: bool, required: &[&str], optional: &[&str]| {
        let mut properties = json!({(OK):{"const":ok}});
        for &name in required.iter().chain(optional) {
            properties[name] = fields[name].clone();
        }
        let mut names = vec![OK];
        names.extend_from_slice(required);
        json!({"type":"object","properties":properties,"required":names,"additionalProperties":false})
    };
    let recorded = branch(true, &["state"], &[REQUEST_ID, RUN_ID]);
    let mut resumed = branch(true, &[RUN_ID, DELIVERED, RESUMED, NEXT_RUN_ID], &[REQUEST_ID]);
    resumed["properties"][DELIVERED] = json!({"const":false});
    resumed["properties"][RESUMED] = json!({"const":true});
    let refused = branch(false, &[ERROR], &[REQUEST_ID, RUN_ID]);
    let mut expired = branch(false, &[ERROR, CODE], &[REQUEST_ID, RUN_ID]);
    expired["properties"][CODE] = json!({"const":NATIVE_APPROVAL_EXPIRED});
    let mut lost = branch(false, &[ERROR, CODE, "decided", DELIVERED], &[REQUEST_ID, RUN_ID]);
    lost["properties"][CODE] = json!({"const":NATIVE_APPROVAL_NOT_DELIVERED});
    lost["properties"]["decided"] = json!({"const":true});
    lost["properties"][DELIVERED] = json!({"const":false});
    json!({
        "type":"object","properties":fields,"required":[OK],
        "oneOf":[recorded, resumed, refused, expired, lost]
    })
}

pub(super) fn operation_contract() -> Value {
    use super::{command_receipts, query, recover, recovery_attempts, service, unwaited_approval};
    let scopes: Vec<_> = ApprovalScope::ALL.iter().map(|scope| scope.wire()).collect();
    let grants: Vec<_> = ApprovalGrant::ALL.iter().map(|grant| grant.wire()).collect();
    let decisions: Vec<_> = ApprovalGrant::ALL.iter().map(|grant| grant.decision()).collect();
    let wire_request = json!({
        "type":"object",
        "properties":{
            (ID):{"type":"string"}, (SCOPE):{"type":"string"}, (GRANT):{"enum":grants},
            (BATCHED):{"type":"boolean"}, (REASON):{"type":"string"},
            (PROMPT):{"type":"string"}, (REFERENCE):{"type":"string"},
            (REVISION):{"type":"integer"}
        },
        "additionalProperties":{}
    });
    let mut request = wire_request.clone();
    request["required"] = json!(REQUIRED);
    request["additionalProperties"] = json!(false);
    request["properties"][ID] = json!({
        "type":"string","minLength":1,"maxLength":ID_MAX_UNITS,"unit":"utf16",
        "pattern":APPROVAL_PATTERN.as_str()
    });
    request["properties"][SCOPE] = json!({"enum":scopes});
    request["properties"][REVISION]["minimum"] = json!(1);
    let response = response_schema();
    let wire_response = json!({
        "type":"object","properties":{
            (DELIVERED):response["properties"][DELIVERED],
            (RESUMED):response["properties"][RESUMED],
            (NEXT_RUN_ID):{"type":"string"}
        },"base":{"$type":"CodevalancheAgentApiResponse"}
    });
    let limits = json!({
        (ID):{"value":ID_MAX_UNITS,"unit":"utf16"},
        "denyReason":{"value":REASON_MAX_SCALARS,"unit":"unicodeScalars"},
        (PROMPT):{"value":unwaited_approval::PROMPT_MAX_UNITS,"unit":"utf16"},
        "resumeAction":{"value":unwaited_approval::ACTION_MAX_UNITS,"unit":"utf16"},
        (RUN_ID):{"value":query::READ_ID_MAX_SCALARS,"unit":"unicodeScalars"},
        "receiptCapacity":{"value":RECEIPT_LIMIT,"unit":"items"},
        "commandId":{"value":command_receipts::COMMAND_ID_MAX_BYTES,"unit":"bytes"},
        "commandScope":{"value":command_receipts::COMMAND_SCOPE_MAX_BYTES,"unit":"bytes"}
    });
    let deadlines = json!({
        "engine":{"value":null,"unit":"ms"},
        "clientAttempt":{"value":super::action_routes::DECISION_CLIENT_ATTEMPT_MS,"unit":"ms"},
        "nativeReply":{"value":NATIVE_REPLY_WAIT.as_millis(),"unit":"ms"},
        "recoveryStart":{"value":recover::START_BOUND.as_millis(),"unit":"ms"},
        "recoveryLock":{"value":recovery_attempts::LOCK_TIMEOUT.as_millis(),"unit":"ms"},
        "commandWait":{"value":IN_FLIGHT_WAIT.as_millis(),"unit":"ms"},
        "receiptRetention":{"value":RECEIPT_TTL.as_millis(),"unit":"ms"}
    });
    json!({
        "method":APPROVE.method, "path":APPROVE.path, "action":APPROVE.action,
        "request":wire_request, "studio":{"required":REQUIRED}, "response":wire_response,
        "policy":{
            "schemas":{"request":request,"response":response},
            "errors":[INVALID, APPROVAL_NOT_PENDING, APPROVAL_SCOPE_MISMATCH,
                NATIVE_APPROVAL_EXPIRED, NATIVE_APPROVAL_NOT_DELIVERED,
                service::RUN_ID_INVALID, service::WORKSPACE_NOT_AUTHORIZED,
                command_receipts::COMMAND_ID_INVALID, command_receipts::COMMAND_ID_CONFLICT,
                command_receipts::COMMAND_IN_PROGRESS],
            "limits":limits, "deadlines":deadlines,
            "values":{"approvalScopes":scopes, "approvalGrants":grants,
                "invalidInputErrors":[INVALID],
                "closedRequestErrors":CLOSED_REQUEST_ERRORS,
                "approvalDecisions":decisions, "terminalErrorPrefix":[TERMINAL_PREFIX]}
        }
    })
}

#[cfg(test)]
#[path = "approve_tests.rs"]
mod tests;
