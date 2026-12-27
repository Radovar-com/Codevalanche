//! Conversation approval decisions over the admitted run service.
#[cfg(test)]
use super::action_reply::mutations::{choose, Source};
use super::{
    action_contract::{ActionContract, ActionPolicy, ACTION_SUCCESS_STATUS},
    action_reply::{receipt, state_schema, writers, Approval, Field, Flag, Writer},
    action_routes::APPROVE,
    service::RunsService,
    shape,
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

            fn wires() -> Vec<&'static str> {
                Self::ALL.iter().map(|entry| entry.wire()).collect()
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
#[derive(Debug, PartialEq)]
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

// A field is only usable when its reader and both projections exist.
trait RequestField<'a>: Sized {
    const REQUIRED: bool;
    fn read_entry(raw: Option<&'a Value>) -> Option<Self>;
    fn wire_schema() -> Value;
    fn policy_schema() -> Value { Self::wire_schema() }
}

struct ApprovalId<'a>(&'a str);
impl ApprovalId<'_> {
    const UNIT: &'static str = "utf16";
    fn limit() -> Value { json!({"value":ID_MAX_UNITS,"unit":Self::UNIT}) }
}
impl<'a> RequestField<'a> for ApprovalId<'a> {
    const REQUIRED: bool = true;
    fn read_entry(raw: Option<&'a Value>) -> Option<Self> {
        let id = raw?.as_str()?;
        (id.encode_utf16().count() <= ID_MAX_UNITS && APPROVAL_ID.as_ref().ok()?.is_match(id)).then_some(Self(id))
    }
    fn wire_schema() -> Value { <&str as Field>::schema() }
    fn policy_schema() -> Value {
        json!({"type":"string","minLength":1,"maxLength":ID_MAX_UNITS,"unit":Self::UNIT,
            "pattern":APPROVAL_PATTERN.as_str()})
    }
}

impl<'a> RequestField<'a> for ApprovalScope {
    const REQUIRED: bool = true;
    fn read_entry(raw: Option<&'a Value>) -> Option<Self> { Self::read(raw?) }
    fn wire_schema() -> Value { <&str as Field>::schema() }
    fn policy_schema() -> Value { json!({"enum":Self::wires()}) }
}
impl<'a> RequestField<'a> for ApprovalGrant {
    const REQUIRED: bool = true;
    fn read_entry(raw: Option<&'a Value>) -> Option<Self> { Self::read(raw?) }
    fn wire_schema() -> Value { json!({"enum":Self::wires()}) }
}

struct DenyReason<'a>(Option<&'a str>);
impl DenyReason<'_> {
    fn limit() -> Value { json!({"value":REASON_MAX_SCALARS,"unit":"unicodeScalars"}) }
    fn truncated(&self) -> Option<String> {
        self.0.map(|reason| reason.chars().take(REASON_MAX_SCALARS).collect())
    }
}
impl<'a> RequestField<'a> for DenyReason<'a> {
    const REQUIRED: bool = false;
    fn read_entry(raw: Option<&'a Value>) -> Option<Self> { Some(Self(raw.and_then(Value::as_str))) }
    fn wire_schema() -> Value { <&str as Field>::schema() }
}

impl<'a> RequestField<'a> for Supplied<'a, &'a str> {
    const REQUIRED: bool = false;
    fn read_entry(raw: Option<&'a Value>) -> Option<Self> { Some(Self::read(raw, Value::as_str)) }
    fn wire_schema() -> Value { <&str as Field>::schema() }
}

#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(transparent)]
struct RequestRevision(u64);
impl RequestRevision { const MIN: u64 = 1; }
impl<'a> RequestField<'a> for Supplied<'a, RequestRevision> {
    const REQUIRED: bool = false;
    fn read_entry(raw: Option<&'a Value>) -> Option<Self> {
        Some(Self::read(raw, |v| v.as_u64().filter(|n| *n >= RequestRevision::MIN).map(RequestRevision)))
    }
    fn wire_schema() -> Value { json!({"type":"integer"}) }
    fn policy_schema() -> Value { json!({"type":"integer","minimum":RequestRevision::MIN}) }
}

const fn check_names(names: &[&str]) {
    let mut i = 0;
    while i < names.len() {
        let a = names[i].as_bytes();
        assert!(!a.is_empty(), "Empty approval field");
        let mut j = 0;
        while j < i {
            let b = names[j].as_bytes();
            if a.len() == b.len() {
                let mut k = 0;
                while k < a.len() && a[k] == b[k] { k += 1; }
                assert!(k < a.len(), "Duplicate approval field");
            }
            j += 1;
        }
        i += 1;
    }
}

macro_rules! approve_request {
    ($name:ident<$lt:lifetime> {
        $($field:ident: $ty:ty => $key:ident = $wire:literal
            $([ignored $alias:ident: $historical:ty = $old:literal])?,)+
    }) => {
        $(const $key: &str = $wire; $(const $alias: &str = $old;)?)+
        const REQUEST_FIELDS: &[&str] = &[$($key, $($alias,)?)+];
        const _: () = check_names(REQUEST_FIELDS);
        struct $name<$lt> { $($field: $ty,)+ }

        impl<$lt> $name<$lt> {
            fn read(body: &$lt Value) -> Option<Self> {
                let object = body.as_object()?;
                Some(Self { $($field: <$ty as RequestField<$lt>>::read_entry(object.get($key))?,)+ })
            }
            fn required() -> Vec<&'static str> {
                let mut keys = Vec::new();
                $(if <$ty as RequestField<$lt>>::REQUIRED { keys.push($key); })+
                keys
            }
            fn wire_schema() -> Value {
                json!({"type":"object","properties":{
                    $(($key): <$ty as RequestField<$lt>>::wire_schema(),
                      $(($alias): <$historical as Field>::schema(),)?)+
                },"additionalProperties":{}})
            }
            fn policy_schema() -> Value {
                json!({"type":"object","properties":{
                    $(($key): <$ty as RequestField<$lt>>::policy_schema(),
                      $(($alias): <$historical as Field>::schema(),)?)+
                },"additionalProperties":false,"required":Self::required()})
            }
        }
    };
}

approve_request! {
    ApproveRequest<'a> {
        approval_id: ApprovalId<'a> => ID = "approvalId",
        scope: ApprovalScope => SCOPE = "scope",
        // The legacy flag is advertised, but the client cannot choose this effect.
        grant: ApprovalGrant => GRANT = "grant" [ignored BATCHED: bool = "batched"],
        reason: DenyReason<'a> => REASON = "reason",
        resume_prompt: Supplied<'a, &'a str> => PROMPT = "resumePrompt",
        event_ref: Supplied<'a, &'a str> => REFERENCE = "expectedRequestEventRef",
        revision: Supplied<'a, RequestRevision> => REVISION = "expectedRequestRevision",
    }
}

impl<'a> ApproveRequest<'a> {
    fn decision(&self) -> Value {
        let mut action = json!({
            "ok": true, (ID): self.approval_id.0, (SCOPE): self.scope.wire(),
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
        if let Some(reason) = self.reason.truncated() {
            action[REASON] = json!(reason);
        }
        action[PROMPT] = Value::Null;
        self.resume_prompt.put(&mut action, PROMPT);
        action
    }
}

pub(super) fn decision(body: &Value) -> Value {
    ApproveRequest::read(body).map_or_else(invalid_input, |request| request.decision())
}

#[derive(serde::Serialize)]
#[serde(transparent)]
pub(in crate::http::runs) struct Id<'a>(&'a str);

impl Field for Id<'_> {
    fn schema() -> Value {
        let mut schema = <&str as Field>::schema();
        schema["minLength"] = json!(1);
        schema
    }
}

macro_rules! approval_code {
    ($name:ident, $code:expr) => {
        pub(in crate::http::runs) struct $name;
        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str($code)
            }
        }
        impl Field for $name {
            fn schema() -> Value {
                json!({"const":$code})
            }
        }
    };
}

approval_code!(ExpiredCode, NATIVE_APPROVAL_EXPIRED);
approval_code!(LostCode, NATIVE_APPROVAL_NOT_DELIVERED);

receipt! { Recorded<'a> {
    request_id: &'a str => "requestId",
    ok: Flag<true> => "ok",
    run_id: Id<'a> => "runId",
} }
receipt! { Resumed<'a> {
    ok: Flag<true> => "ok",
    run_id: Id<'a> => "runId",
    delivered: Flag<false> => "delivered",
    resumed: Flag<true> => "resumed",
    next_run_id: Id<'a> => "nextRunId",
} }
receipt! { Rejected<'a> {
    ok: Flag<false> => "ok",
    error: &'a str => "error",
} }
receipt! { OwnerRejected<'a> {
    request_id: &'a str => "requestId",
    ok: Flag<false> => "ok",
    run_id: Id<'a> => "runId",
    error: &'a str => "error",
} }
receipt! { Expired<'a> {
    ok: Flag<false> => "ok",
    code: ExpiredCode => "code",
    error: &'a str => "error",
} }
receipt! { Lost<'a> {
    ok: Flag<false> => "ok",
    code: LostCode => "code",
    error: &'a str => "error",
    decided: Flag<true> => "decided",
    delivered: Flag<false> => "delivered",
} }
receipt! { NativeFailure<'a> {
    ok: Flag<false> => "ok",
    code: &'a str => "code",
    error: &'a str => "error",
} }

// Preserve the native owner's additional fields without advertising an
// unrecognized refusal as a known receipt to the Studio client.
#[derive(serde::Serialize)]
struct NativeExtension<'a> {
    #[serde(flatten)]
    base: NativeFailure<'a>,
    #[serde(flatten)]
    details: Option<&'a serde_json::Map<String, Value>>,
}

type Reply = Writer<Approval>;
writers! { Approval {
    Recorded: Projected,
    Resumed: Plain,
    Rejected: Plain,
    OwnerRejected: Plain,
    Expired: Plain,
    Lost: Plain,
    NativeExtension: Plain,
} }

impl Field for NativeExtension<'_> {
    fn schema() -> Value {
        let mut schema = NativeFailure::schema();
        schema["additionalProperties"] = json!({});
        schema
    }
}

fn rejected() -> Rejected<'static> {
    Rejected { ok: Flag::<false>, error: INVALID }
}

fn invalid_input() -> Value {
    json!(rejected())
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
            Self::InvalidInput => Reply::send(400, rejected()),
            Self::Owner { status, error } => Reply::send(status, OwnerRejected {
                request_id: &ctx.request_id, ok: Flag::<false>, run_id: Id(id), error: &error.message,
            }),
            Self::Native { status, error } => {
                let details = error.details.as_ref().and_then(Value::as_object);
                match (error.code.as_str(), details) {
                    (NATIVE_APPROVAL_EXPIRED, None) => Reply::send(status, Expired {
                        ok: Flag::<false>, code: ExpiredCode, error: &error.message,
                    }),
                    (NATIVE_APPROVAL_NOT_DELIVERED, Some(fields))
                        if fields.len() == 2 && fields.get("decided").and_then(Value::as_bool) == Some(true)
                            && fields.get(DELIVERED).and_then(Value::as_bool) == Some(false) =>
                    {
                        Reply::send(status, Lost {
                            ok: Flag::<false>, code: LostCode, error: &error.message,
                            decided: Flag::<true>, delivered: Flag::<false>,
                        })
                    }
                    _ => Reply::send(status, NativeExtension {
                        base: NativeFailure { ok: Flag::<false>, code: &error.code, error: &error.message },
                        details,
                    }),
                }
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
            Self::Recorded(state) => Reply::send_state(ACTION_SUCCESS_STATUS, Recorded {
                request_id: &ctx.request_id, ok: Flag::<true>, run_id: Id(id),
            }, Some(state)),
            Self::Resumed(next) => {
                let target = next.as_str();
                #[cfg(test)]
                let target = choose(Source::CurrentAsNext, target, id);
                Ok(Reply::send(ACTION_SUCCESS_STATUS, Resumed {
                    ok: Flag::<true>, run_id: Id(id), delivered: Flag::<false>,
                    resumed: Flag::<true>, next_run_id: Id(target),
                }))
            }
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
                if error.code.starts_with(TERMINAL_PREFIX) && self.asked_natively(id, request.approval_id.0) {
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

// Older responses omit requestId and, except on resume, runId. Keep the
// accepted envelope separate from the mandatory fields of today's writer.
fn compatible_branch(mut shape: Value, ids: &Value, optional_run: bool) -> Value {
    let mut names = shape::required(&shape);
    names.retain(|key| key != REQUEST_ID && !(optional_run && key == RUN_ID));
    // The existing schema lists error before code, while the HTTP body puts code first.
    if let (Some(error), Some(code)) = (
        names.iter().position(|key| key == ERROR),
        names.iter().position(|key| key == CODE),
    ) {
        if error > code {
            names.swap(error, code);
        }
    }
    let mut properties = serde_json::Map::new();
    shape["required"] = Value::Array(names);
    for name in shape::names(&shape) {
        properties.insert(name.to_owned(), shape["properties"][name].clone());
    }
    properties.insert(REQUEST_ID.into(), ids["properties"][REQUEST_ID].clone());
    if optional_run {
        properties.insert(RUN_ID.into(), ids["properties"][RUN_ID].clone());
    }
    shape["properties"] = Value::Object(properties);
    shape
}

fn response_schema() -> Value {
    let ids = Recorded::schema();
    let mut recorded = ids.clone();
    let state = state_schema();
    recorded["properties"]["state"] = json!({
        "type":state["type"], "properties":state["properties"],
        "required":state["required"], "additionalProperties":{}
    });
    shape::require(&mut recorded, "state");
    let recorded = compatible_branch(recorded, &ids, true);
    let resumed = compatible_branch(Resumed::schema(), &ids, false);
    let refused = compatible_branch(Rejected::schema(), &OwnerRejected::schema(), true);
    let expired = compatible_branch(Expired::schema(), &ids, true);
    let lost = compatible_branch(Lost::schema(), &ids, true);

    // Keep literal discriminants on each variant, generalize only their union.
    let mut fields = serde_json::Map::new();
    fields.insert(OK.into(), bool::schema());
    for shape in [&ids, &recorded, &refused, &expired, &lost, &resumed] {
        for (name, field) in shape::fields(shape) {
            fields.entry(name.clone()).or_insert_with(|| match field.get("const") {
                Some(Value::Bool(_)) => bool::schema(),
                Some(Value::String(_)) => <&str as Field>::schema(),
                _ => field.clone(),
            });
        }
    }
    json!({
        "type":"object","properties":fields,"required":[OK],
        "oneOf":[recorded, resumed, refused, expired, lost]
    })
}

pub(super) fn operation_contract() -> ActionContract {
    use super::{command_receipts, query, recover, recovery_attempts, service, unwaited_approval};
    use crate::{actors::controls as mailbox, runtime};
    let scopes = ApprovalScope::wires();
    let grants = ApprovalGrant::wires();
    let decisions: Vec<_> = ApprovalGrant::ALL.iter().map(|grant| grant.decision()).collect();
    let wire_request = ApproveRequest::wire_schema();
    let request = ApproveRequest::policy_schema();
    let required = json!(ApproveRequest::required());
    let response = response_schema();
    let wire_response = json!({
        "type":"object","properties":{
            (DELIVERED):response["properties"][DELIVERED],
            (RESUMED):response["properties"][RESUMED],
            (NEXT_RUN_ID):<&str as Field>::schema()
        },"base":{"$type":"CodevalancheAgentApiResponse"}
    });
    let limits = json!({
        (ID):ApprovalId::limit(),
        "denyReason":DenyReason::limit(),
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
    ActionContract {
        route: APPROVE,
        native_schema: None,
        wire_request,
        required,
        wire_response,
        browser: None,
        policy: ActionPolicy {
            request,
            response,
            errors: [
                INVALID, APPROVAL_NOT_PENDING, APPROVAL_SCOPE_MISMATCH,
                NATIVE_APPROVAL_EXPIRED, NATIVE_APPROVAL_NOT_DELIVERED,
                service::RUN_ID_INVALID, service::WORKSPACE_NOT_AUTHORIZED,
                command_receipts::COMMAND_ID_INVALID, command_receipts::COMMAND_ID_CONFLICT,
                command_receipts::COMMAND_IN_PROGRESS,
                runtime::RUN_TERMINAL, runtime::RUN_NOT_FOUND, runtime::RUN_OWNER_POISONED,
                runtime::controls::RUN_NOT_LIVE, mailbox::ACTOR_HANDED_OVER,
                mailbox::ACTOR_STOPPING, mailbox::ACTOR_CLOSED, mailbox::ACTOR_MAILBOX_FULL,
            ].into_iter().map(str::to_owned).collect(),
            limits,
            deadlines,
            values: json!({"approvalScopes":scopes, "approvalGrants":grants,
                "invalidInputErrors":[INVALID],
                "closedRequestErrors":CLOSED_REQUEST_ERRORS,
                "approvalDecisions":decisions, "terminalErrorPrefix":[TERMINAL_PREFIX]}),
        },
    }
}

#[cfg(test)]
pub(in crate::http::runs) fn emission_samples() -> Vec<AgentResponse> {
    let ctx = tests::context();
    let mut state = WireProjection::empty();
    std::sync::Arc::make_mut(&mut state.state)["runId"] = json!("run_1");
    let refusal = |error| ApproveResponse::Refused(ApprovalFailure::from_owner(error));
    let mut lost = AgentError::new(409, NATIVE_APPROVAL_NOT_DELIVERED, "lost");
    lost.details = Some(json!({"decided":true,"delivered":false}));
    [
        ApproveResponse::Recorded(&state),
        ApproveResponse::Resumed("run_2".into()),
        ApproveResponse::Refused(ApprovalFailure::InvalidInput),
        refusal(AgentError::new(409, "approval_not_pending", "closed")),
        refusal(AgentError::new(409, NATIVE_APPROVAL_EXPIRED, "expired")),
        refusal(lost),
    ].into_iter().map(|response| response.respond(&ctx, "run_1").unwrap()).collect()
}

#[cfg(test)]
#[path = "approve_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "approve_request_tests.rs"]
mod request_tests;
