//! The HTTP envelope is owned here. Each nested document keeps its native
//! serializer (including raw UTF-16 escapes). Do not round-trip through Value.
use super::{CONVERSATION_LIST_REVISION, CONVERSATION_LIST_STORAGE_STAMP};
use crate::{
    activity_context,
    archive::erase::Erased,
    http::Response,
    imports::raw::Json,
    messages::Message,
    projection::{self, slice_witness},
    routes::{self, RouteId},
    Error, Result,
};
use codevalanche_conversation_import::JsString;
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, value::RawValue, Value};

#[cfg(test)]
mod tests;

trait Field: Serialize {
    fn schema() -> Value;
}

struct Flag<const B: bool>;

impl<const B: bool> Serialize for Flag<B> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_bool(B)
    }
}

impl<const B: bool> Field for Flag<B> {
    fn schema() -> Value {
        json!({"const": B})
    }
}

macro_rules! field {
    ($ty:ty, $shape:expr) => {
        impl Field for $ty {
            fn schema() -> Value {
                $shape
            }
        }
    };
}

field!(usize, json!({"type":"integer","minimum":0}));
field!(bool, json!({"type":"boolean"}));
field!(&str, json!({"type":"string"}));
field!(&JsString, <&str>::schema());
field!(Option<&str>, json!({"type":["string","null"]}));
field!(Option<u64>, json!({"type":["integer","null"],"minimum":0}));

// Only the container belongs to this layer. In particular these are open
// objects, not empty object schemas that would strip all fields on parsing.
fn document() -> Value {
    json!({"type":"object","additionalProperties":true})
}
fn documents() -> Value {
    json!({"type":"array","items":document()})
}

#[derive(Serialize)]
struct Row<'a>(&'a RawValue);
#[derive(Serialize)]
struct Rows<'a>(&'a RawValue);

#[derive(Serialize)]
struct Slice<'a>(&'a RawValue);

field!(Row<'_>, document());
field!(Rows<'_>, crate::conversations::listing::list_schema());
field!(Slice<'_>, document());
field!(&Json, document());
field!(&projection::Report, document());
field!(&activity_context::Snapshot, document());
field!(&Erased, document());
field!(&[Message], documents());
field!(&[Value], documents());

fn member<M: SerializeMap, T: Field>(
    map: &mut M,
    key: &'static str,
    field: &T,
) -> std::result::Result<(), M::Error> {
    #[cfg(test)]
    match tests::writing(key) {
        Some(tests::Fault::Rename) => return map.serialize_entry("_unexpected", field),
        Some(tests::Fault::Omit) => return Ok(()),
        Some(tests::Fault::Type) => {
            return map.serialize_entry(key, &0.5_f64);
        }
        None => {}
    }
    map.serialize_entry(key, field)
}

macro_rules! receipt {
    ($name:ident $(<$lt:lifetime>)?, $ok:literal, { $($id:ident: $ty:ty => $key:literal),+ $(,)? }) => {
        struct $name $(<$lt>)? { $($id: $ty,)+ }

        impl $(<$lt>)? Serialize for $name $(<$lt>)? {
            fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(None)?;
                member(&mut map, "ok", &Flag::<$ok>)?;
                $(member(&mut map, $key, &self.$id)?;)+
                map.end()
            }
        }

        impl $(<$lt>)? Field for $name $(<$lt>)? {
            fn schema() -> Value {
                json!({
                    "type":"object", "required":["ok", $($key),+],
                    "properties":{"ok":Flag::<$ok>::schema(), $($key: <$ty as Field>::schema()),+},
                    "additionalProperties":false
                })
            }
        }
    };
}

receipt!(Conversation<'a>, true, { conversation: Row<'a> => "conversation" });
receipt!(Full<'a>, true, { conversations: Rows<'a> => "conversations" });
receipt!(Page<'a>, true, {
    conversations: Rows<'a> => "conversations",
    next: Option<&'a str> => "nextCursor",
    total: usize => "totalCount",
    paged: bool => "paged",
});
receipt!(Removed<'a>, true, { erased: &'a Erased => "erased" });
receipt!(Appended<'a>, true, { messages: &'a [Message] => "messages" });
receipt!(RemovedMessages, true, { count: usize => "removedCount" });
pub(super) mod goals;

field!((), json!({"type":"null"}));
receipt!(GoalList<'a>, true, {
    goals: Vec<goals::Goal<'a>> => "goals",
    active: Option<goals::Goal<'a>> => "activeGoal",
});
receipt!(GoalReadFailure<'a>, false, {
    error: &'a str => "error",
    goals: Vec<goals::Goal<'a>> => "goals",
    active: () => "activeGoal",
});

receipt!(GoalSet<'a>, true, {
    goals: Vec<goals::Goal<'a>> => "goals",
    active: Option<goals::Goal<'a>> => "activeGoal",
    goal: goals::Goal<'a> => "goal",
});
receipt!(GoalRefusal<'a>, false, { error: &'a str => "error" });
receipt!(GoalIssues<'a>, false, {
    error: &'a str => "error",
    issues: Vec<goals::Issue<'a>> => "issues",
});

receipt!(Context<'a>, true, { context: &'a activity_context::Snapshot => "context" });
receipt!(Transcript<'a>, true, { report: &'a projection::Report => "report" });
receipt!(Window<'a>, true, {
    slice: Slice<'a> => "slice",
    revision: &'a JsString => "revision",
    page: &'a Json => "page",
});
receipt!(Unchanged, true, { unchanged: Flag<true> => "unchanged" });
receipt!(Matches<'a>, true, {
    results: &'a [Value] => "results",
    next: Option<&'a str> => "nextCursor",
    total: usize => "totalMatches",
});
receipt!(Conflict<'a>, false, {
    error: &'a str => "error",
    current: Option<u64> => "currentRevision",
});
receipt!(Gone<'a>, false, { code: &'a str => "code", error: &'a str => "error" });

// A case fixes the exact receipt accepted by its writer, the status on the
// wire and the lazy schema exported for that same method and route.
macro_rules! declare {
    ($($case:ident: $route:ident $method:literal $status:literal => $body:ty,)+) => {
        $(
            fn $case(body: $body) -> Result<Response> {
                let status = $status;
                #[cfg(test)]
                let status = tests::begin(stringify!($case), status);
                Response::json(status, &body)
            }
        )+

        pub fn conversation_reply_contracts() -> Vec<Value> {
            let mut cases = Vec::new();
            for route in routes::DEFINITIONS {
                $(
                    if route.id == RouteId::$route && route.methods.contains(&$method) {
                        cases.push(json!({
                            "case": stringify!($case), "path":route.path, "method":$method,
                            "status": $status, "response": <$body as Field>::schema()
                        }));
                    }
                )+
            }
            cases
        }
    };
}

declare! {
    read_report: Conversation "GET" 200 => Transcript<'_>,
    read_slice: Conversation "GET" 200 => Window<'_>,
    read_unchanged: Conversation "GET" 200 => Unchanged,
    read_gone: Conversation "GET" 410 => Gone<'_>,
    list_full: Conversations "GET" 200 => Full<'_>,
    list_page: Conversations "GET" 200 => Page<'_>,
    create: Conversations "POST" 201 => Conversation<'_>,
    update: ConversationById "PATCH" 200 => Conversation<'_>,
    erase: ConversationById "DELETE" 200 => Removed<'_>,
    fork: Fork "POST" 201 => Conversation<'_>,
    append_empty: Messages "POST" 200 => Appended<'_>,
    append_rows: Messages "POST" 201 => Appended<'_>,
    remove_runs: Messages "DELETE" 200 => RemovedMessages,
    read_goals: Goals "GET" 200 => GoalList<'_>,
    goals_not_found: Goals "GET" 404 => GoalReadFailure<'_>,
    goals_unavailable: Goals "GET" 409 => GoalReadFailure<'_>,
    goals_failed: Goals "GET" 500 => GoalReadFailure<'_>,
    write_goals: Goals "POST" 200 => GoalList<'_>,
    set_goal: Goals "POST" 201 => GoalSet<'_>,
    goal_invalid: Goals "POST" 400 => GoalIssues<'_>,
    goal_rejected: Goals "POST" 400 => GoalRefusal<'_>,
    goal_not_found: Goals "POST" 404 => GoalRefusal<'_>,
    goal_conflict: Goals "POST" 409 => GoalRefusal<'_>,
    goal_failed: Goals "POST" 500 => GoalRefusal<'_>,
    read_context: ActivityContext "GET" 200 => Context<'_>,
    save_context: ActivityContext "PATCH" 200 => Context<'_>,
    context_conflict: ActivityContext "PATCH" 409 => Conflict<'_>,
    find: Search "GET" 200 => Matches<'_>,
}

pub(super) fn created(row: &str) -> Result<Response> {
    create(Conversation {
        conversation: Row(serde_json::from_str(row)?),
    })
}

pub(super) fn forked(row: &str) -> Result<Response> {
    fork(Conversation {
        conversation: Row(serde_json::from_str(row)?),
    })
}

pub(super) fn updated(row: &str, confirmation: Option<(String, String)>) -> Result<Response> {
    let mut response = update(Conversation {
        conversation: Row(serde_json::from_str(row)?),
    })?;
    if let Some((revision, stamp)) = confirmation {
        response
            .headers
            .insert(CONVERSATION_LIST_REVISION.into(), revision);
        response
            .headers
            .insert(CONVERSATION_LIST_STORAGE_STAMP.into(), stamp);
    }
    Ok(response)
}

pub(super) fn listed(raw: &str, revision: Option<String>) -> Result<Response> {
    let mut response = list_full(Full {
        conversations: Rows(serde_json::from_str(raw)?),
    })?;
    if let Some(revision) = revision {
        response
            .headers
            .insert(CONVERSATION_LIST_REVISION.into(), revision);
    }
    Ok(response)
}

pub(super) fn paged(raw: &str, next: Option<&str>, total: usize, paged: bool) -> Result<Response> {
    list_page(Page {
        conversations: Rows(serde_json::from_str(raw)?),
        next,
        total,
        paged,
    })
}

pub(super) fn erased(erased: &Erased) -> Result<Response> {
    erase(Removed { erased })
}

pub(super) fn appended(messages: &[Message]) -> Result<Response> {
    if messages.is_empty() {
        append_empty(Appended { messages })
    } else {
        append_rows(Appended { messages })
    }
}

pub(super) fn removed(count: usize) -> Result<Response> {
    remove_runs(RemovedMessages { count })
}

pub(super) fn loaded(context: &activity_context::Snapshot) -> Result<Response> {
    read_context(Context { context })
}

pub(super) fn saved(context: &activity_context::Snapshot) -> Result<Response> {
    save_context(Context { context })
}

pub(super) fn conflict(current: Option<u64>) -> Result<Response> {
    context_conflict(Conflict {
        error: activity_context::CHANGED_ELSEWHERE,
        current,
    })
}

pub(super) fn report(report: &projection::Report) -> Result<Response> {
    read_report(Transcript { report })
}

pub(super) fn gone(code: &str, error: &str) -> Result<Response> {
    read_gone(Gone { code, error })
}

pub(super) fn unchanged(probes: usize) -> Result<Response> {
    let mut response = read_unchanged(Unchanged { unchanged: Flag })?.no_store();
    response
        .headers
        .insert(slice_witness::PROBES_HEADER.into(), probes.to_string());
    Ok(response)
}

pub(super) fn slice(
    raw: &RawValue,
    revision: &JsString,
    page: &Json,
    witness: Option<String>,
) -> Result<Response> {
    let mut response = read_slice(Window {
        slice: Slice(raw),
        revision,
        page,
    })?
    .no_store();
    if let Some(revision) = witness {
        response.headers.insert(slice_witness::HEADER.into(), revision);
    }
    Ok(response)
}

pub(super) fn search(value: &Value) -> Result<Response> {
    let invalid = || Error::new(500, "conversation_search_failed", "conversation_search_failed");
    let results = value["results"].as_array().ok_or_else(invalid)?;
    let next = match value.get("nextCursor") {
        Some(Value::Null) => None,
        Some(Value::String(cursor)) => Some(cursor.as_str()),
        _ => return Err(invalid()),
    };
    let total = value["totalMatches"]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(invalid)?;
    find(Matches { results, next, total })
}
