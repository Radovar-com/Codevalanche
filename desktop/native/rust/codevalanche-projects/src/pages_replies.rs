//! Serialize HTTP results directly from their typed owners. Manifests, journal
//! entries and agent-tool storage still use their original serde implementations.
use super::{
    boards::Board,
    store::{Author, Page, Version},
    threads::{Anchor, AnchoredElement, Comment, Sent, Thread},
};
use serde_json::{json, Map, Value};
use uuid::Uuid;

pub(super) trait Wire {
    fn wire(&self) -> Value;
    #[cfg(test)]
    fn schema() -> Value;
}

macro_rules! scalar {
    ($($ty:ty => $name:literal),+) => {$(
        impl Wire for $ty {
            fn wire(&self) -> Value { json!(self) }
            #[cfg(test)]
            fn schema() -> Value { json!($name) }
        }
    )+};
}
scalar!(String => "string", Uuid => "string", u64 => "unsigned", usize => "unsigned",
    bool => "boolean", f64 => "number", Value => "json");

pub(super) struct Yes;
impl Wire for Yes {
    fn wire(&self) -> Value { Value::Bool(true) }
    #[cfg(test)]
    fn schema() -> Value { json!("true") }
}

impl<T: Wire> Wire for Vec<T> {
    fn wire(&self) -> Value { Value::Array(self.iter().map(Wire::wire).collect()) }
    #[cfg(test)]
    fn schema() -> Value { json!(["array", T::schema()]) }
}
impl<T: Wire> Wire for Option<T> {
    fn wire(&self) -> Value { self.as_ref().map_or(Value::Null, Wire::wire) }
    #[cfg(test)]
    fn schema() -> Value { json!(["nullable", T::schema()]) }
}

pub(super) fn put<T: Wire>(body: &mut Map<String, Value>, key: &'static str, field: &T) {
    #[cfg(test)]
    let fault = tests::writing();
    let value = field.wire();
    #[cfg(test)]
    match fault {
        Some(0) => { body.insert("_renamed".into(), value); return; },
        Some(1) => return,
        Some(2) => { body.insert(key.into(), json!({"_wrong":true})); return; },
        _ => {}
    }
    body.insert(key.into(), value);
}

pub(super) fn omit<T: Wire>(body: &mut Map<String, Value>, key: &'static str, field: &Option<T>) {
    if let Some(value) = field { put(body, key, value); }
}

pub(super) fn omit_empty<T: Wire>(body: &mut Map<String, Value>, key: &'static str, field: &Vec<T>) {
    if !field.is_empty() { put(body, key, field); }
}

#[cfg(test)]
pub(super) mod shape {
    use super::*;
    pub(in crate::pages) fn put<T, F: Wire>(_: fn(&T) -> &F) -> Value { F::schema() }
    pub(in crate::pages) fn omit<T, F: Wire>(_: fn(&T) -> &Option<F>) -> Value {
        json!(["optional", F::schema()])
    }
    pub(in crate::pages) fn omit_empty<T, F: Wire>(_: fn(&T) -> &Vec<F>) -> Value {
        json!(["optional", Vec::<F>::schema()])
    }
}

macro_rules! record {
    ($model:ident { $($mode:ident $field:ident => $key:literal,)+ }) => {
        impl $crate::pages::replies::Wire for $model {
            fn wire(&self) -> serde_json::Value {
                let mut out = serde_json::Map::new();
                $($crate::pages::replies::$mode(&mut out, $key, &self.$field);)+
                serde_json::Value::Object(out)
            }
            #[cfg(test)]
            fn schema() -> serde_json::Value {
                let mut fields = serde_json::Map::new();
                $(fields.insert($key.to_owned(),
                    $crate::pages::replies::shape::$mode(|v: &Self| &v.$field));)+
                serde_json::json!({"model": stringify!($model), "fields": fields})
            }
        }
    };
}
pub(super) use record;

macro_rules! response {
    ($model:ident { $($field:ident: $ty:ty => $key:literal,)+ }) => {
        pub(super) struct $model {
            $(pub(super) $field: $ty,)+
        }
        record!($model { $(put $field => $key,)+ });
        impl $model {
            pub(super) fn body(self) -> Value { self.wire() }
        }
    };
}

record! { Author {
    put conversation_id => "conversationId",
    put agent => "agent",
} }

record! { Version {
    put version => "version",
    put at => "at",
    put by => "by",
    put summary => "summary",
    put bytes => "bytes",
    put sha256 => "sha256",
    put checks => "checks",
} }

record! { Page {
    put page_id => "pageId",
    put kind => "kind",
    put project_id => "projectId",
    put title => "title",
    put created_at => "createdAt",
    put created_by => "createdBy",
    omit created_by_run_id => "createdByRunId",
    put source => "source",
    put latest_version => "latestVersion",
    put versions => "versions",
} }

record! { Anchor {
    put version => "version",
    put anchor_id => "anchorId",
    put selector => "selector",
    put quote => "quote",
    put prefix => "prefix",
    put suffix => "suffix",
    put element_text => "elementText",
    put html_excerpt => "htmlExcerpt",
} }

record! { Comment {
    put id => "id",
    put author => "author",
    omit agent_label => "agentLabel",
    put text => "text",
    put at => "at",
} }

record! { Sent {
    put at => "at",
    put conversation_id => "conversationId",
    put turn_id => "turnId",
} }

record! { AnchoredElement {
    put tag => "tag",
    put anchor => "anchor",
} }

record! { Thread {
    put id => "id",
    put page_id => "pageId",
    put tag => "tag",
    put anchor => "anchor",
    omit_empty additional_anchors => "additionalAnchors",
    put status => "status",
    put resolved_by => "resolvedBy",
    put sent => "sent",
    put comments => "comments",
} }

response! { PageDetail {
    ok: Yes => "ok",
    workspace_id: String => "workspaceId",
    page_id: Uuid => "pageId",
    version: u64 => "version",
    source: String => "source",
    page: Page => "page",
} }

response! { BoardDetail {
    ok: Yes => "ok",
    workspace_id: String => "workspaceId",
    board: Board => "board",
    versions: Vec<u64> => "versions",
} }

response! { BoardSaved {
    ok: Yes => "ok",
    workspace_id: String => "workspaceId",
    board: Board => "board",
} }

response! { ThreadList {
    ok: Yes => "ok",
    page_id: Uuid => "pageId",
    latest_version: u64 => "latestVersion",
    threads: Vec<Thread> => "threads",
} }

response! { ThreadAction {
    ok: Yes => "ok",
    page_id: Uuid => "pageId",
    threads: Vec<Thread> => "threads",
} }

#[cfg(test)]
#[path = "pages_reply_tests.rs"]
mod tests;
