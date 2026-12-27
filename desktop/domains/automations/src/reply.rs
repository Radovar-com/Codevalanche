//! HTTP results only. The domain has no dependency on the agent HTTP crate.
//! Each record lists its wire members once, for both serialization and export.
use crate::{Automation, DomainError, RouteResponse, AUTOMATION_ROUTES};
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, Value};

#[cfg(test)]
mod tests;

trait Field: Serialize {
    fn schema() -> Value;
}

macro_rules! scalar {
    ($ty:ty, $kind:literal) => {
        impl Field for $ty {
            fn schema() -> Value { json!({"type": $kind}) }
        }
    };
}
scalar!(String, "string");
scalar!(bool, "boolean");
scalar!(usize, "integer");
scalar!(u64, "integer");
scalar!(u16, "integer");

impl<T: Field> Field for Option<T> {
    fn schema() -> Value { json!({"anyOf":[T::schema(), {"type":"null"}]}) }
}
impl<T: Field> Field for Vec<T> {
    fn schema() -> Value { json!({"type":"array","items":T::schema()}) }
}

pub(crate) struct Flag<const B: bool>;
impl<const B: bool> Serialize for Flag<B> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(B)
    }
}
impl<const B: bool> Field for Flag<B> {
    fn schema() -> Value { json!({"const":B}) }
}

// Keep the original value of stored fields, even in old or damaged ledgers.
// The schema describes what readers accept, never a request to coerce the data.
#[derive(Serialize)]
#[serde(transparent)]
pub(crate) struct Object(pub(crate) Value);
scalar!(Object, "object");

#[derive(Serialize)]
#[serde(transparent)]
pub(crate) struct StoredText(pub(crate) Value);
scalar!(StoredText, "string");

#[derive(Serialize)]
#[serde(transparent)]
pub(crate) struct Attempt(Value);
scalar!(Attempt, "integer");
impl Attempt {
    pub(crate) fn from_run(run: &Value) -> Self { Self(run["attempt"].clone()) }
}

#[derive(Serialize)]
#[serde(transparent)]
pub(crate) struct PublicView(Value);
scalar!(PublicView, "object");
impl From<&Automation> for PublicView {
    fn from(row: &Automation) -> Self { Self(row.public_view()) }
}

fn member<M: SerializeMap, T: Field>(
    map: &mut M, key: &'static str, value: &T,
) -> Result<(), M::Error> {
    #[cfg(test)]
    match tests::writing(key) {
        Some(tests::Fault::Rename) => return map.serialize_entry("_unexpected", value),
        Some(tests::Fault::Omit) => return Ok(()),
        Some(tests::Fault::WrongType) => {
            if tests::accepts(&T::schema(), &json!(17)) {
                return map.serialize_entry(key, &false);
            }
            return map.serialize_entry(key, &17);
        }
        None => {}
    }
    map.serialize_entry(key, value)
}

macro_rules! record {
    ($name:ident { $($field:ident: $ty:ty => $key:literal,)+ }
        $(optional { $($opt:ident: $extra:ty => $other:literal,)+ })?) => {
        pub(crate) struct $name {
            $(pub(crate) $field: $ty,)+
            $($(pub(crate) $opt: Option<$extra>,)+)?
        }
        impl $name {
            fn write_fields<M: SerializeMap>(&self, map: &mut M) -> Result<(), M::Error> {
                $(member(map, $key, &self.$field)?;)+
                $($(if let Some(value) = &self.$opt { member(map, $other, value)?; })+)?
                Ok(())
            }
        }
        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(None)?;
                self.write_fields(&mut map)?;
                map.end()
            }
        }
        impl Field for $name {
            fn schema() -> Value {
                json!({
                    "title":stringify!($name), "type":"object", "additionalProperties":false,
                    "required":[$($key),+],
                    "properties":{ $($key: <$ty>::schema(),)+ $($($other: <$extra>::schema(),)+)? }
                })
            }
        }
    };
}

macro_rules! variants {
    ($name:ident { $($variant:ident($ty:ident)),+ }) => {
        #[derive(Serialize)]
        #[serde(untagged)]
        pub(crate) enum $name { $($variant($ty)),+ }
        impl Field for $name {
            fn schema() -> Value {
                json!({"title":stringify!($name), "oneOf":[$($ty::schema()),+]})
            }
        }
    };
}

record! { Refused { ok: Flag<false> => "ok", error: String => "error", } }
record! { Saved { ok: Flag<true> => "ok", automation: PublicView => "automation", } }
record! { Deleted { ok: Flag<true> => "ok", } }
record! { Cancelled { ok: Flag<true> => "ok", run_id: String => "runId", }
    optional { already_requested: bool => "alreadyRequested", } }
record! { Declined { ok: Flag<true> => "ok", run_id: String => "runId", } }
record! { Launched {
    ok: Flag<true> => "ok", run_id: String => "runId", conversation: Option<StoredText> => "conversationId",
} }
record! { Checked {
    ok: Flag<true> => "ok", run_id: String => "runId", check: String => "changeCheck",
} }
record! { Accepted {
    ok: Flag<true> => "ok", run_id: String => "runId", conversation: Option<StoredText> => "conversationId",
    attempt: Attempt => "attempt",
} }
record! { CheckedAttempt {
    ok: Flag<true> => "ok", run_id: String => "runId", check: String => "changeCheck", attempt: u16 => "attempt",
} }
variants! { Manual { Agent(Accepted), Local(CheckedAttempt) } }
variants! { Started { Agent(Launched), Local(Checked), Approved(Accepted), Refused(Declined) } }

impl Manual {
    pub(crate) fn run_id(&self) -> &str {
        match self { Self::Agent(row) => &row.run_id, Self::Local(row) => &row.run_id }
    }

    // Only the ordinary run endpoint historically omits the attempt.
    pub(crate) fn without_attempt(self) -> Started {
        match self {
            Self::Agent(row) => Started::Agent(Launched {
                ok: row.ok, run_id: row.run_id, conversation: row.conversation,
            }),
            Self::Local(row) => Started::Local(Checked {
                ok: row.ok, run_id: row.run_id, check: row.check,
            }),
        }
    }
}

record! { Pending {
    run_id: StoredText => "runId", attempt: u64 => "attempt", at: StoredText => "at",
} }
record! { Evidence {
    workspace_root: String => "workspaceRoot", automation_id: String => "automationId",
    operation: String => "operation", code: String => "code", run_id: Option<String> => "runId", at: String => "at",
} }
record! { Item {
    automation: PublicView => "automation", schedule_label: String => "scheduleLabel",
    next_run_at: Option<String> => "nextRunAt", running: bool => "running",
    running_run_id: Option<String> => "runningRunId", cancel_requested: bool => "cancelRequested",
    last_run: Option<Object> => "lastRun", current_attempt: u64 => "currentAttempt",
    pending_retry: Option<Pending> => "pendingRetry", exhausted: bool => "retryAttemptsExhausted",
    cooldown_until: Option<String> => "cooldownUntil", scheduler_error: Option<Object> => "schedulerError",
    evidence_errors: Vec<Evidence> => "evidenceErrors",
} optional { recovery: Flag<true> => "recoveryUnconfirmed", admission: Flag<true> => "admissionPending", } }
record! { Page {
    ok: Flag<true> => "ok", root: String => "workspaceRoot", zone: String => "timeZone",
    items: Vec<Item> => "items", health: Object => "health",
} }
record! { History {
    ok: Flag<true> => "ok", runs: Vec<Object> => "runs", occurrences: Vec<Object> => "occurrences",
} optional { error: String => "occurrencesError", } }
record! { Entry { automation: StoredText => "automationId", }
    optional { conversation: StoredText => "conversationId", kind: StoredText => "kind", } }
record! { Owner { root: String => "workspaceRoot", ok: Flag<true> => "ok", runs: Vec<Entry> => "runs", }
    optional { id: String => "workspaceId", } }
record! { Unreadable { root: String => "workspaceRoot", ok: Flag<false> => "ok", error: String => "error", }
    optional { id: String => "workspaceId", } }
variants! { WorkspaceRow { Read(Owner), Failed(Unreadable) } }
record! { Ownership { ok: Flag<true> => "ok", workspaces: Vec<WorkspaceRow> => "workspaces", } }
variants! { Runs { History(History), Ownership(Ownership) } }

record! { Heartbeat {
    ok: Flag<true> => "ok", health: Object => "health", background: Object => "backgroundScheduler",
} }
record! { Fired {
    automation: String => "automationId", root: String => "workspaceRoot",
    run_id: String => "runId", scheduled: String => "scheduledFor",
} }
record! { Skipped {
    automation: String => "automationId", root: String => "workspaceRoot",
    scheduled: String => "scheduledFor", reason: String => "skipReason",
} }
record! { Retried {
    automation: String => "automationId", root: String => "workspaceRoot",
    run_id: String => "runId", source: String => "retryOfRunId", attempt: u16 => "attempt",
} }
record! { TickError {
    automation: String => "automationId", root: String => "workspaceRoot",
    code: String => "code", at: String => "at",
} }
record! { Tick {
    ok: Flag<true> => "ok", tick_at: String => "tickAt", scanned: usize => "workspacesScanned",
    considered: usize => "automationsConsidered", fired: Vec<Fired> => "fired",
    skipped: Vec<Skipped> => "skipped", retried: Vec<Retried> => "retried",
    interrupted: usize => "interruptedReconciled", running: usize => "runningCount",
} optional { busy: Flag<true> => "alreadyTicking", errors: Vec<TickError> => "automationErrors", } }

// A raw tick stays private to the scheduler. Only a beat with its archive
// receipt can be returned from POST /tick. Keep archive last, as before.
pub(crate) struct EncodedTick(Value);
impl Tick {
    // Serialization must finish before the tick guard is dropped.
    pub(crate) fn encode(self) -> EncodedTick { EncodedTick(json!(self)) }
}
impl EncodedTick {
    pub(crate) fn into_value(self) -> Value { self.0 }
}

const ARCHIVE: &str = "archive";
pub(crate) struct Beat { pub(crate) tick: EncodedTick, pub(crate) archive: Object }
impl Serialize for Beat {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        for (key, value) in self.tick.0.as_object().into_iter().flatten() {
            map.serialize_entry(key, value)?;
        }
        member(&mut map, ARCHIVE, &self.archive)?;
        map.end()
    }
}
impl Field for Beat {
    fn schema() -> Value {
        let mut shape = Tick::schema();
        shape["title"] = json!("Beat");
        shape["properties"][ARCHIVE] = Object::schema();
        if let Some(required) = shape["required"].as_array_mut() {
            required.push(json!(ARCHIVE));
        }
        shape
    }
}

const SUCCESS: u16 = 200;

macro_rules! operations {
    ($($name:ident($ty:ident) => $index:literal, $method:literal;)+) => {
        pub(crate) enum Reply { $($name($ty)),+ }
        impl Reply {
            fn body(self) -> Value {
                match self { $(Self::$name(row) => json!(row)),+ }
            }
        }
        pub fn automation_response_contract() -> Value {
            json!({
                "status":SUCCESS, "error":Refused::schema(),
                "fields": crate::request::schema(), "ownership":crate::request::OWNERSHIP,
                "operations":[$({
                    "name":stringify!($name), "method":$method, "path":AUTOMATION_ROUTES[$index].0,
                    "request":crate::request::Input::$name.contract(), "response":$ty::schema()
                }),+]
            })
        }
    };
}

operations! {
    List(Page) => 0, "GET";
    Create(Saved) => 0, "POST";
    Edit(Saved) => 1, "PATCH";
    Delete(Deleted) => 1, "DELETE";
    Run(Started) => 2, "POST";
    Retry(Manual) => 3, "POST";
    Cancel(Cancelled) => 4, "POST";
    Runs(Runs) => 5, "GET";
    Health(Heartbeat) => 6, "GET";
    Tick(Beat) => 6, "POST";
}

pub(crate) fn send(path: &str, result: Result<Reply, DomainError>) -> RouteResponse {
    let (status, body, allow) = match result {
        Ok(reply) => (SUCCESS, reply.body(), None),
        Err(error) => {
            let allow = if error.status == 405 {
                crate::routes::route_allow(path).map(str::to_owned)
            } else { None };
            (error.status, json!(Refused { ok: Flag, error: error.wire_error() }), allow)
        }
    };
    #[cfg(test)]
    let status = tests::status(status);
    RouteResponse { status, body, allow }
}
