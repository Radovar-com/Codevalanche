//! Only the fragments owned by the events reader. HTTP framing belongs to service.
use super::{encoded, MAX_PAGE_SIZE, PAGE_VERSION, READ_SUCCESS};
use crate::http::runs::action_reply::{receipt, Field, Flag, Plain, Receipt, Writer};
use serde::Serialize;
use serde_json::{json, Value};

pub(in crate::http) enum Events {}

pub(super) fn fragment<T: Plain<Route = Events>>(body: T) -> Value {
    Writer::<Events>::metadata(READ_SUCCESS, body).1
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Reference<'a> {
    Bound(Bound<'a>),
    Bare(Bare<'a>),
}

// The optional journal is the *first* member on the historical wire.
receipt! {
    Bound<'a> {
        journal: &'a str => "journalLogId",
        run: &'a str => "runId",
        seq: u64 => "seq",
    }
}
receipt! {
    Bare<'a> {
        run: &'a str => "runId",
        seq: u64 => "seq",
    }
}
impl Field for Reference<'_> {
    fn schema() -> Value {
        json!({"oneOf":[Bound::schema(), Bare::schema()]})
    }
}

pub(super) struct Version<const V: u8>;
impl<const V: u8> Serialize for Version<V> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        V.serialize(serializer)
    }
}
impl<const V: u8> Field for Version<V> {
    fn schema() -> Value {
        json!({"const":V})
    }
}

pub(super) const DETAIL_REQUIRED: &str = "detail_required";

pub(super) struct DetailRequired;
impl Serialize for DetailRequired {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(DETAIL_REQUIRED)
    }
}
impl Field for DetailRequired {
    fn schema() -> Value {
        json!({"const":DETAIL_REQUIRED})
    }
}

receipt! {
    Gap<'a> {
        reason: DetailRequired => "reason",
        reference: Reference<'a> => "ref",
        bytes: usize => "bytes",
    }
}
impl<'a> Gap<'a> {
    pub(super) fn new(run: &'a str, seq: u64, journal: Option<&'a str>, bytes: usize) -> Self {
        let reference = match journal {
            Some(journal) => Reference::Bound(Bound { journal, run, seq }),
            None => Reference::Bare(Bare { run, seq }),
        };
        Self {
            reason: DetailRequired,
            reference,
            bytes,
        }
    }
}

#[derive(Serialize)]
pub(super) struct Rows(Vec<Value>);
impl Field for Rows {
    fn schema() -> Value {
        json!({"type":"array","maxItems":MAX_PAGE_SIZE,"items":{"$type":"CodevalancheAgentEvent"}})
    }
}

receipt! {
    Page<'a> {
        version: Version<PAGE_VERSION> => "v",
        after: u64 => "afterSeq",
        next: u64 => "nextAfterSeq",
        head: u64 => "headSeq",
        complete: bool => "complete",
        events: Rows => "events",
        optional {
            gap: Gap<'a> => "gap",
        }
    }
}
receipt! {
    Ready<'a> {
        ok: Flag<true> => "ok",
        page: Page<'a> => "page",
    }
}
receipt! {
    Refused<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
    }
}

impl Receipt for Ready<'_> {
    type Route = Events;
}
impl Plain for Ready<'_> {}
impl Receipt for Refused<'_> {
    type Route = Events;
}
impl Plain for Refused<'_> {}

pub(super) fn refuse(error: &str) -> Value {
    fragment(Refused { ok: Flag, error })
}

pub(super) fn ready(
    after: u64,
    next: u64,
    head: u64,
    events: Vec<Value>,
    gap: Option<Gap<'_>>,
) -> Value {
    fragment(Ready {
        ok: Flag,
        page: Page {
            version: Version,
            after,
            next,
            head,
            complete: next == head,
            events: Rows(events),
            gap,
        },
    })
}

// The one array slot receives already-redacted bytes, including legacy UTF-16.
// No event is decoded as a serde_json::Value on this path.
pub(super) fn wire(
    after: u64,
    next: u64,
    head: u64,
    events: &[String],
    gap: Option<Gap<'_>>,
) -> String {
    encoded(&ready(after, next, head, Vec::new(), gap)).replacen(
        "\"events\":[]",
        &format!("\"events\":[{}]", events.join(",")),
        1,
    )
}

pub(super) fn page_schema() -> Value {
    json!({"oneOf":[Ready::schema(), Refused::schema()]})
}
