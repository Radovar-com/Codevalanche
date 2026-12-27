//! Renderer-local running work is outside the revision-2 window protocol.
//! The host opens a complete snapshot even when Studio offers a cursor.
use super::super::{
    action_reply::{receipt, Field, Plain, Receipt, Writer},
    reads::LARGEST,
};
use super::RunningWorkFrame;
use crate::{http::routes::{listed_path, ROUTES}, sse::protocol};
use serde::Serialize;
use serde_json::{json, Number, Value};

pub(in crate::http) enum LiveStream {}

const PATH: &str = listed_path(ROUTES, "/agent/live/stream");

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Rows<'a> {
    All(&'a [Value]),
    Changed(&'a [&'a Value]),
}

impl Field for Rows<'_> {
    fn schema() -> Value {
        json!({"type":"array","items":{"$type":"RunningWorkRow"}})
    }
}

#[derive(Serialize)]
pub(super) struct Ids<'a>(&'a [&'a str]);

impl Field for Ids<'_> {
    fn schema() -> Value {
        json!({"type":"array","items":{"type":"string"}})
    }
}

#[derive(Serialize)]
pub(super) struct Hint<'a>(&'a Value);

impl Field for Hint<'_> {
    fn schema() -> Value {
        json!({"$type":"NullableCoordinatorHint"})
    }
}

// Preserve the host's numeric input without rounding or changing its sign.
#[derive(Serialize)]
pub(super) struct Clock<'a>(&'a Number);

impl Field for Clock<'_> {
    fn schema() -> Value {
        u64::schema()
    }
}

// The same tag labels the event line, the JSON discriminant and the export.
macro_rules! live_event {
    ($body:ident, $tag:ident, $event:literal) => {
        pub(super) struct $tag;
        impl $tag {
            const NAME: &'static str = $event;
        }
        impl Serialize for $tag {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str(Self::NAME)
            }
        }
        impl Field for $tag {
            fn schema() -> Value {
                json!({"const":Self::NAME})
            }
        }
        impl Receipt for $body<'_> {
            type Route = LiveStream;
        }
        impl Plain for $body<'_> {}
        impl $body<'_> {
            fn encode(self) -> Vec<u8> {
                let (_, payload) = Writer::<LiveStream>::metadata(RunningWorkFrame::STREAM_STATUS, self);
                protocol::frame($tag::NAME, &payload.to_string())
            }
        }
    };
}

receipt! { Snapshot<'a> {
    kind: SnapshotKind => "kind",
    epoch: &'a str => "epoch",
    seq: u64 => "seq",
    rows: Rows<'a> => "rows",
    now: Clock<'a> => "serverNowMs",
    optional { hint: Hint<'a> => "coordinatorSummaryHint", }
} }
live_event!(Snapshot, SnapshotKind, "snapshot");

receipt! { Delta<'a> {
    kind: DeltaKind => "kind",
    epoch: &'a str => "epoch",
    seq: u64 => "seq",
    changed: Rows<'a> => "changed",
    deleted: Ids<'a> => "deleted",
    optional {
        now: Clock<'a> => "serverNowMs",
        order: Ids<'a> => "runOrder",
        hint: Hint<'a> => "coordinatorSummaryHint",
    }
} }
live_event!(Delta, DeltaKind, "delta");

impl RunningWorkFrame {
    pub const STREAM_STATUS: u16 = 200;

    pub fn snapshot_sse(epoch: &str, seq: u64, now: &Number, rows: &[Value], hint: Option<&Value>) -> Vec<u8> {
        Snapshot {
            kind: SnapshotKind, epoch, seq, rows: Rows::All(rows), now: Clock(now), hint: hint.map(Hint),
        }.encode()
    }

    pub fn delta_sse(
        epoch: &str, seq: u64, now: &Number, changed: &[&Value], deleted: &[&str],
        order: Option<&[&str]>, hint: Option<&Value>,
    ) -> Vec<u8> {
        Delta {
            kind: DeltaKind, epoch, seq, changed: Rows::Changed(changed), deleted: Ids(deleted),
            // Earlier peers may omit the clock on a delta. This writer always supplies it.
            now: Some(Clock(now)), order: order.map(Ids), hint: hint.map(Hint),
        }.encode()
    }
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "GET",
        "path": PATH,
        "action": "agent.run",
        "querySchema": {
            "type":"object","properties":{"afterEpoch":{"type":"string","minLength":1},"afterSeq":{"type":"integer","minimum":0}},
            "additionalProperties":false
        },
        "sse": {
            (SnapshotKind::NAME): Snapshot::schema(),
            (DeltaKind::NAME): Delta::schema()
        },
        "policy":{
            "limits":{"epoch":{"value":128,"unit":"utf16CodeUnits"},"cursor":{"value":LARGEST,"unit":"sequence"}},
            "errors":["feature_disabled","agent_services_unavailable"],
            "values":{"status":RunningWorkFrame::STREAM_STATUS,"retire":[401,403],"keepAlive":"heartbeat"},
            "deadlines":{"engine":{"value":null,"unit":"ms"},"clientAttempt":{"value":null,"unit":"ms"},"reconnect":{"value":5000,"unit":"ms"}}
        }
    })
}
