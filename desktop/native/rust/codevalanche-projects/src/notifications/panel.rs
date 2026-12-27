//! Read-only messages for the project panel. The endpoint type fixes the
//! payload accepted at emission. Only tests materialize the JSON schemas.
use crate::http::{listed_path, NativeResponse, ROUTES};
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, Value};

#[cfg(test)]
mod tests;

pub(super) const GET: &str = "GET";
pub(super) const WORKSPACE: &str = "currentWorkspaceId";
pub(super) const CURRENT: &str = "currentConversationId";
pub(super) const LIMIT: &str = "limit";
pub(super) const SCOPE: &str = "scope";
pub const CONVERSATION_SCALARS: usize = 256;
pub const KEEPALIVE_SECONDS: u64 = 15;
pub const CONVERSATION: &str = "conversationId";
const REQUIRED: &str = "projects_attention_conversation_required";
const INVALID: u16 = 400;
const FORBIDDEN: u16 = 403;
pub(super) const ADDRESS_SCALARS: usize = 4096;
pub(super) const ADDRESS_UTF16: usize = 160;
pub(super) const LIMIT_SCALARS: usize = 32;
pub(super) const MAX_INTEGER: u64 = 9_007_199_254_740_991;
pub(super) const DEFAULT_ITEMS: usize = 50;
pub(super) const MIN_ITEMS: usize = 1;
pub(super) const MAX_ITEMS: usize = 50;
pub(super) const OTHER: &str = "other-conversations";
pub(super) const SELECTED: &str = "selected-conversation";
pub(super) const FAILED: u16 = 500;
pub(super) const METHOD_REFUSED: u16 = 405;

trait Field: Serialize {
    #[cfg(test)]
    fn schema() -> Value;
}

macro_rules! scalar {
    ($ty:ty, $shape:tt) => {
        impl Field for $ty {
            #[cfg(test)]
            fn schema() -> Value {
                json!($shape)
            }
        }
    };
}

scalar!(String, {"type":"string"});
scalar!(u64, {"type":"integer","minimum":0});
scalar!(usize, {"type":"integer","minimum":0});
scalar!(bool, {"type":"boolean"});
scalar!(Option<String>, {"type":["string","null"]});

// The nested card already belongs to the approval/question projection.
// Do not redeclare its fields, grant authority or reinterpret a historical card.
#[derive(Serialize)]
#[serde(transparent)]
pub struct RequestCard(pub Value);
scalar!(RequestCard, {"type":"object"});

impl<T: Field> Field for Vec<T> {
    #[cfg(test)]
    fn schema() -> Value {
        json!({"type":"array","items":T::schema()})
    }
}

macro_rules! literal {
    ($ty:ident, $value:expr) => {
        pub struct $ty;
        impl Serialize for $ty {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                $value.serialize(serializer)
            }
        }
        scalar!($ty, {"const":$value});
    };
}
literal!(Success, true);
literal!(Failure, false);
literal!(Required, REQUIRED);
literal!(Unresolved, "unresolved");
literal!(Input, "input");

macro_rules! statuses {
    ($($name:ident => $text:literal),+) => {
        #[derive(Clone, Copy, PartialEq, Eq)]
        pub enum Attentiveness { $($name),+ }
        impl Serialize for Attentiveness {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str(match self { $(Self::$name => $text),+ })
            }
        }
        scalar!(Attentiveness, {"enum":[$($text),+]});
    };
}
statuses!(NeedsAttention => "needs_attention", Working => "working", Error => "error", Done => "done");

fn member<M: SerializeMap, T: Field>(map: &mut M, key: &'static str, value: &T) -> Result<(), M::Error> {
    #[cfg(test)]
    match tests::writing(key) {
        Some(0) => return map.serialize_entry("_unexpected", value),
        Some(1) => return Ok(()),
        Some(2) if T::schema()["type"] == "integer" => return map.serialize_entry(key, &false),
        Some(2) => return map.serialize_entry(key, &-1_i32),
        _ => {}
    }
    map.serialize_entry(key, value)
}

macro_rules! record {
    ($ty:ident { $($field:ident: $kind:ty => $key:literal,)+ }
        $(optional { $($extra:ident: $inner:ty => $name:literal,)+ })?) => {
        pub struct $ty {
            $(pub $field: $kind,)+
            $($(pub $extra: Option<$inner>,)+)?
        }
        impl Serialize for $ty {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(None)?;
                $(member(&mut map, $key, &self.$field)?;)+
                $($(if let Some(value) = self.$extra.as_ref() {
                    member(&mut map, $name, value)?;
                })+)?
                map.end()
            }
        }
        impl Field for $ty {
            #[cfg(test)]
            fn schema() -> Value {
                json!({"type":"object","additionalProperties":false,
                    "required":[$($key),+],
                    "properties":{ $($key: <$kind as Field>::schema(),)+
                        $($($name: <$inner as Field>::schema(),)+)? }
                })
            }
        }
    };
}

record!(UnreadRow {
    workspace_id: String => "workspaceId",
    conversation_id: String => "conversationId",
    workspace_name: String => "workspaceName",
    title: String => "title",
    updated_at: String => "updatedAt",
    last_activity_id: String => "lastActivityId",
    last_activity_order: Option<String> => "lastActivityOrder",
    href: String => "href",
});
record!(Unread {
    ok: Success => "ok",
    unread_count: usize => "unreadCount",
    items: Vec<UnreadRow> => "items",
});
record!(InboxRow {
    id: String => "id",
    href: String => "href",
    workspace_id: String => "workspaceId",
    workspace_name: String => "workspaceName",
    conversation_id: String => "conversationId",
    conversation_title: String => "conversationTitle",
    run_id: Option<String> => "runId",
    driver_run_id: Option<String> => "driverRunId",
    status: Attentiveness => "status",
    title: String => "title",
    detail: String => "detail",
    occurred_at: String => "occurredAt",
    last_activity_id: Option<String> => "lastActivityId",
    unread: bool => "unread",
} optional { waiting_for: Input => "waitingFor", });
record!(Inbox {
    ok: Success => "ok",
    unread_count: usize => "unreadCount",
    truncated: bool => "truncated",
    items: Vec<InboxRow> => "items",
    generated_at: String => "generatedAt",
});
record!(AttentionItem {
    item_id: String => "itemId",
    request_revision: u64 => "requestRevision",
    request_receipt_ref: String => "requestReceiptRef",
    item_revision: u64 => "itemRevision",
    status: Unresolved => "status",
    label: String => "label",
    thread_id: String => "threadId",
    conversation_id: String => "conversationId",
    created_at: String => "createdAt",
} optional {
    request_event_ref: String => "requestEventRef",
    request: RequestCard => "request",
});
record!(Block {
    block_ref: String => "blockRef",
    message_id: String => "messageId",
    conversation_id: String => "conversationId",
    publication_receipt_ref: String => "publicationReceiptRef",
    items: Vec<AttentionItem> => "items",
});
record!(Attention {
    registry_revision: u64 => "registryRevision",
    materialization_revision: u64 => "materializationRevision",
    blocks: Vec<Block> => "blocks",
    ok: Success => "ok",
});
record!(MissingConversation {
    ok: Failure => "ok",
    error: Required => "error",
    message: Required => "message",
});
record!(Forbidden { ok: Failure => "ok", });
record!(Hint {
    registry_revision: u64 => "registryRevision",
    materialization_revision: u64 => "materializationRevision",
});

pub struct PanelRead<T> {
    pub method: &'static str,
    pub path: &'static str,
    pub action: &'static str,
    pub status: u16,
    pub media: &'static str,
    payload: std::marker::PhantomData<T>,
    #[cfg(test)]
    export: fn(&Self) -> Value,
}

impl<T> PanelRead<T> {
    pub(super) fn tail(&self) -> &'static str {
        self.path.rsplit('/').next().unwrap_or_default()
    }

    pub fn status(&self) -> u16 {
        emitted_status(self.status)
    }
}

fn emitted_status(status: u16) -> u16 {
    #[cfg(test)]
    if tests::change_status() {
        return 202;
    }
    status
}

// Both the list and the subscription use these two historical refusals.
// A missing conversation has a code and a message. A forbidden one has neither.
pub fn missing_conversation() -> (u16, Value) {
    (
        emitted_status(INVALID),
        json!(MissingConversation {
            ok: Failure,
            error: Required,
            message: Required
        }),
    )
}

pub fn forbidden() -> (u16, Value) {
    (emitted_status(FORBIDDEN), json!(Forbidden { ok: Failure }))
}

#[cfg(test)]
fn refusals() -> Value {
    json!({
        "missing": {"status": INVALID, "response": MissingConversation::schema()},
        "forbidden": {"status": FORBIDDEN, "response": Forbidden::schema()}
    })
}

impl PanelRead<Hint> {
    pub fn frame(&self, revision: u64) -> Vec<u8> {
        let frame = json!(Hint {
            registry_revision: revision,
            materialization_revision: revision
        });
        format!("data: {frame}\n\n").into_bytes()
    }
}

impl PanelRead<Attention> {
    pub fn send(&self, body: Attention) -> (u16, Value) {
        (self.status(), json!(body))
    }
}

macro_rules! notification {
    ($ty:ty) => {
        impl PanelRead<$ty> {
            pub(super) fn send(&self, body: $ty) -> NativeResponse {
                NativeResponse::json(self.status(), json!(body))
            }
        }
    };
}
notification!(Inbox);
notification!(Unread);

macro_rules! declare {
    ($id:ident: $ty:ident, $path:expr, $media:literal,
        request: $request:tt, errors: [$($error:tt),+],
        limits: { $($limit:tt)+ }, deadlines: { $($deadline:tt)+ }) => {
        pub const $id: PanelRead<$ty> = PanelRead {
            method: GET, action: "workspace.read", path: $path, media: $media, status: 200,
            payload: std::marker::PhantomData,
            #[cfg(test)]
            export: |read| json!({
                "method":read.method, "path":read.path, "action":read.action,
                "status":read.status, "media":read.media, "request":$request,
                "response":<$ty as Field>::schema(), "errors":[$($error),+],
                "limits":{ $($limit)+ }, "deadlines":{ $($deadline)+ }
            }),
        };
    };
}

declare!(UNREAD: Unread, listed_path(ROUTES, "/unread-notifications"), "application/json",
    request: {"query":[]}, errors: [401,403,METHOD_REFUSED,500],
    limits: {"items":null}, deadlines: {"readMs":60000});
declare!(INBOX: Inbox, listed_path(ROUTES, "/activity-inbox"), "application/json",
    request: {"query":[WORKSPACE,CURRENT,LIMIT,SCOPE],"scopes":[OTHER,SELECTED]},
    errors: [401,403,METHOD_REFUSED,FAILED],
    limits: {"addressCodePoints":ADDRESS_SCALARS,"trimmedAddressUtf16":ADDRESS_UTF16,
        "limitCodePoints":LIMIT_SCALARS,"queryInteger":MAX_INTEGER,
        "defaultItems":DEFAULT_ITEMS,"minItems":MIN_ITEMS,"maxItems":MAX_ITEMS},
    deadlines: {"readMs":60000});

macro_rules! attention_read {
    ($id:ident: $ty:ident, $path:literal, $media:literal, $deadlines:tt) => {
        declare!($id: $ty, $path, $media,
            request: {"query":[CONVERSATION],"requiredError":REQUIRED},
            errors: [INVALID,401,FORBIDDEN,409],
            limits: {"conversationScalars":CONVERSATION_SCALARS}, deadlines: $deadlines);
    };
}
attention_read!(ATTENTION: Attention, "projects/attention", "application/json", {"readMs":60000});
attention_read!(STREAM: Hint, "projects/attention/stream", "text/event-stream",
    {"handshakeMs":35000,"keepaliveSeconds":KEEPALIVE_SECONDS,"streamMs":null});
