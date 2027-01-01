//! JSON emitted here is also the source of the workspace artifact readers.
//! Page catalog entries are owned and validated by the separate pages reader.
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::Value;
#[cfg(test)]
use serde_json::json;

pub(crate) trait Field: Serialize {
    #[cfg(test)]
    fn shape() -> Value;
    fn present(&self) -> bool { true }
}

macro_rules! scalar {
    ($($ty:ty => $name:literal),+) => {$(
        impl Field for $ty { #[cfg(test)] fn shape() -> Value { json!($name) } }
    )+};
}
scalar!(String => "string", bool => "boolean", u64 => "unsigned", i64 => "integer");

pub(crate) struct Flag<const B: bool>;
impl<const B: bool> Serialize for Flag<B> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(B)
    }
}
impl<const B: bool> Field for Flag<B> {
    #[cfg(test)]
    fn shape() -> Value { json!(if B { "true" } else { "false" }) }
}
type Yes = Flag<true>;
type No = Flag<false>;

impl<T: Field> Field for Option<T> {
    #[cfg(test)]
    fn shape() -> Value { json!(["nullable", T::shape()]) }
}
impl Field for Vec<ArtifactRow> {
    #[cfg(test)]
    fn shape() -> Value { json!(["array", ArtifactRow::shape()]) }
}
impl Field for Vec<FileRevision> {
    #[cfg(test)]
    fn shape() -> Value { json!(["array", FileRevision::shape()]) }
}
impl Field for Vec<Value> {
    #[cfg(test)]
    fn shape() -> Value { json!(["array", "opaque"]) }
}

#[derive(Serialize)]
#[serde(transparent)]
pub(crate) struct Omit<T>(pub Option<T>);
impl<T: Field> Field for Omit<T> {
    #[cfg(test)]
    fn shape() -> Value { json!(["optional", T::shape()]) }
    fn present(&self) -> bool { self.0.is_some() }
}

// Only pre-existing values supplied by the page owner or conversation history
// can reach this adapter. Preserve a legacy representation exactly.
#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum Echo<T> {
    Current(T),
    Legacy(Value),
}
impl<T: Field + serde::de::DeserializeOwned> Echo<T> {
    pub fn from_owner(raw: &Value) -> Self {
        match serde::Deserialize::deserialize(raw) {
            Ok(value) => Self::Current(value),
            Err(_) => Self::Legacy(raw.clone()),
        }
    }
}
impl<T: Field> Field for Echo<T> {
    #[cfg(test)]
    fn shape() -> Value { T::shape() }
}

fn member<M: SerializeMap, T: Field>(
    map: &mut M, key: &'static str, field: &T,
) -> Result<(), M::Error> {
    if !field.present() { return Ok(()); }
    #[cfg(test)]
    match tests::writing(key) {
        Some(0) => return map.serialize_entry("_unexpected", field),
        Some(1) => return Ok(()),
        Some(2) => return map.serialize_entry(key, &json!({"wrong":true})),
        _ => {}
    }
    map.serialize_entry(key, field)
}

macro_rules! models {
    ($($name:ident { $($field:ident: $ty:ty => $key:literal,)+ })+) => {
        $(
            pub(crate) struct $name { $(pub $field: $ty,)+ }
            impl Serialize for $name {
                fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                    let mut map = serializer.serialize_map(None)?;
                    $(member(&mut map, $key, &self.$field)?;)+
                    map.end()
                }
            }
            impl Field for $name {
                #[cfg(test)]
                fn shape() -> Value { json!(stringify!($name)) }
            }
        )+
        #[cfg(test)]
        pub(crate) fn projection() -> Value {
            let mut types = serde_json::Map::new();
            $(
                let mut fields = serde_json::Map::new();
                $(fields.insert($key.to_owned(), <$ty as Field>::shape());)+
                types.insert(stringify!($name).to_owned(), Value::Object(fields));
            )+
            Value::Object(types)
        }
    };
}

models! {
    ArtifactRow {
        path: String => "path",
        conversation_id: String => "conversationId",
        agent: String => "agent",
        created_at: String => "createdAt",
        from_agent_copy: Omit<bool> => "fromAgentCopy",
        missing: bool => "missing",
        modified_at: Option<String> => "modifiedAt",
        size: u64 => "size",
    }
    ArtifactFile {
        path: String => "path",
        kind: String => "kind",
        title: String => "title",
        missing: bool => "missing",
        modified_at: Option<String> => "modifiedAt",
        size: u64 => "size",
        content: Option<String> => "content",
        html: Omit<String> => "html",
    }
    ArtifactList {
        ok: Yes => "ok",
        workspace_id: String => "workspaceId",
        documents: Vec<ArtifactRow> => "documents",
        can_open_externally: bool => "canOpenExternally",
        pages_at_limit: Omit<bool> => "pagesAtLimit",
        pages: Omit<Vec<Value>> => "pages",
        boards: Omit<Vec<Value>> => "boards",
    }
    // The board's images and PDFs. `unchanged` stands for the list the caller already holds.
    RecordedMedia {
        ok: Yes => "ok",
        workspace_id: String => "workspaceId",
        media_revision: Omit<String> => "mediaRevision",
        unchanged: Omit<Yes> => "unchanged",
        documents: Omit<Vec<ArtifactRow>> => "documents",
    }
    ArtifactDocument {
        ok: Yes => "ok",
        workspace_id: String => "workspaceId",
        document: ArtifactFile => "document",
        can_open_externally: bool => "canOpenExternally",
    }
    PageCapture {
        ok: Yes => "ok",
        workspace_id: String => "workspaceId",
        page_id: String => "pageId",
        version: u64 => "version",
        width: u64 => "width",
        height: u64 => "height",
        png: String => "png",
    }
    PageSource {
        ok: Yes => "ok",
        workspace_id: String => "workspaceId",
        path: String => "path",
        source: String => "source",
    }
    ArtifactOpened {
        ok: Yes => "ok",
    }
    ArtifactFailure {
        ok: No => "ok",
        code: String => "code",
    }
    PageAction {
        ok: Yes => "ok",
        workspace_id: String => "workspaceId",
        page_id: String => "pageId",
    }
    PageSaved {
        ok: Yes => "ok",
        workspace_id: String => "workspaceId",
        page_id: Echo<String> => "pageId",
        version: Echo<u64> => "version",
    }
    FileRevision {
        digest: String => "digest",
        at_ms: i64 => "atMs",
        turn: Option<String> => "turn",
    }
    FileQuestion {
        text: Option<String> => "text",
        message_id: Echo<Option<String>> => "messageId",
    }
    FileHistory {
        ok: Yes => "ok",
        workspace_id: String => "workspaceId",
        path: String => "path",
        conversation_id: Option<String> => "conversationId",
        from_agent_copy: bool => "fromAgentCopy",
        missing: bool => "missing",
        size: Option<u64> => "size",
        modified_at_ms: Option<u64> => "modifiedAtMs",
        current: Option<String> => "current",
        versions: Vec<FileRevision> => "versions",
        history_unread: bool => "historyUnread",
        asked: Option<FileQuestion> => "asked",
    }
    FileRestored {
        ok: Yes => "ok",
        current: String => "current",
    }
}

impl Clone for ArtifactRow {
    fn clone(&self) -> Self {
        Self {
            path: self.path.clone(), conversation_id: self.conversation_id.clone(), agent: self.agent.clone(),
            created_at: self.created_at.clone(), from_agent_copy: Omit(self.from_agent_copy.0),
            missing: self.missing, modified_at: self.modified_at.clone(), size: self.size,
        }
    }
}

// Keep the successful artifact families separate from each other and from failures.
pub(crate) trait Read: Field {}
pub(crate) trait Write: Field {}
impl Read for ArtifactList {}
impl Read for ArtifactDocument {}
impl Read for RecordedMedia {}
impl Read for PageSource {}
impl Write for ArtifactOpened {}
impl Write for PageAction {}
impl Write for PageSaved {}

pub(crate) trait VersionReply: Field {}
impl VersionReply for FileHistory {}
impl VersionReply for FileRestored {}

#[cfg(test)]
#[path = "artifact_reply_tests.rs"]
pub(crate) mod tests;
